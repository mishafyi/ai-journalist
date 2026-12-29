/**
 * presets/news-desk.ts — the news-desk path. Part 1: the author-version
 * contract (checkAuthorVersionContract) and its retry-until-contract composer.
 * Part 2 (createNewsDesk) orchestrates: trending → resolution → floors →
 * verified parallel → ONE columnist's fused column → publish.
 */
import { mentionsName, namesEvent, NO_PARALLEL_PHRASE } from "../gates.ts";
import { createHeadlineMatcher } from "../matching.ts";
import { withoutLinks } from "../text.ts";
import { cleanPage } from "./clean.ts";
import type { CleanedPage } from "./clean.ts";
import { pickLeadImage } from "../sources/lead-image.ts";
import type { ImageSearchConfig } from "../sources/lead-image.ts";
import type { LeadImage } from "../sources/lead-image.ts";
import { proposeParallels, verifyParallel } from "../parallels.ts";
import type { ParallelCandidate, VerifiedParallel } from "../parallels.ts";
import type { GeneratedArticle } from "../pipeline.ts";
import type {
  BrandProfile,
  CoveredTopic,
  Embedder,
  GeneratedPost,
  LlmClient,
  PersonaProfile,
  SearchClient,
  Sink,
} from "../ports.ts";
import {
  createResearchStack,
  extractEvidence,
  hostOf,
  isBlockedHost,
  isTeaserContent,
  DEFAULT_BLOCKED_HOSTS,
} from "../research.ts";
import { z } from "zod";
import type { DatagodClient } from "../clients/datagod.ts";
import { DOSSIER_MODEL, RESEARCH_BUDGET_MS, budgetSpent, loadCatalogue, researchOne, researchText } from "./dossier-research.ts";
import type { OpenedDoc, PrincipalResearch } from "./dossier-research.ts";
import { fetchCoverage, fetchTrendingStories, resolveCoverageUrl, GN_US } from "../sources/google-news.ts";
import type { Coverage } from "../sources/google-news.ts";
import type { TrendingStory } from "../sources/google-news.ts";
import { createNewswire } from "../sources/newswire.ts";
import { provenanceOf } from "../sources/provenance.ts";
import type { OutletFeed, OutletItem } from "../sources/newswire.ts";
import { createDefaultInternals } from "./default.ts";
import { stripPreambleAndFence } from "./text-defaults.ts";
import { judgeCovered, recentCovered, withinCooldown } from "./covered.ts";
import { readRules } from "../rules.ts";

export { COVERED_WINDOW_MS, FOLLOWUP_COOLDOWN_MS } from "./covered.ts";


/** The section taxonomy — modeled on the NYT / WSJ / Washington Post mastheads,
 *  narrowed to the beats this desk actually covers. The tagging call picks
 *  EXACTLY ONE per story, so every article files under a real section. */
export const SECTIONS = [
  "World",
  "Politics",
  "National Security",
  "Business",
  "Economy",
  "Technology",
  "Science & Health",
  "Climate",
  "Culture",
] as const;
export type Section = (typeof SECTIONS)[number];

/** The neutral example persona (spec) — method over ideology. Realist and
 *  Systems Thinker were cut 2026-07-24: nothing referenced them. */
export const PERSONAS: { historian: PersonaProfile } = {
  historian: {
    name: "The Historian",
    method:
      "Read today's event against the long record. Anchor every judgment in the verified historical parallel and in dated, sourced facts.",
    priors:
      "Structural forces outlast personalities; most 'unprecedented' events have precedents; institutions adapt slower than markets.",
    voice: "Measured, concrete, professorial without jargon. Short sentences when the point lands.",
  },
};
/** Chapter titles that say nothing: newspaper section labels, essay furniture,
 *  or the word we are explicitly retiring ("Analysis — <Name>"). */
const GENERIC_HEADING_RE =
  /^(the\s+)?(analysis|analyses|introduction|intro|conclusion|conclusions|background|context|overview|summary|commentary|opinion|takeaway|takeaways|discussion|body|what\s+happened|the\s+numbers|the\s+facts|reactions?|sources?|final\s+thoughts?)\b/i;

/** The fallback dek, used only when the Headline Desk wrote no valid one: the
 *  column's first PROSE paragraph, whole — chapter headings stripped (a raw
 *  slice once put "## Chapter Title…" into cards and og tags, 2026-07-24),
 *  markdown flattened, never cut (operator, 2026-09-19). */
export function dekFrom(markdown: string): string {
  const para = markdown
    .split(/\n\s*\n/)
    .map((p) => p.replace(/^#+\s+.*$/gm, "").trim())
    .find((p) => p !== "");
  if (para === undefined) return "";
  const prose = para
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return prose;
}

/** Mechanical contract for a fused author version (operator, 2026-07-23:
 *  "whole retelling AND analysis from author perspective, shorter, capped").
 *  The piece retells the reporting (so outlet attribution is REQUIRED here,
 *  unlike the columns contract where the neutral retell carried sourcing)
 *  and argues the author's take (bottom line + verified-parallel rules). */
export function checkAuthorVersionContract(
  version: string,
  args: { outletNames: readonly string[]; parallelEvent: string | null; echoEvents: readonly string[]; wordCap: number; writerName: string },
): { ok: boolean; failures: string[] } {
  const failures: string[] = [];
  const words = version.trim().split(/\s+/).length;
  if (words < 300) failures.push(`too short: ${words} words (floor 300)`);
  if (words > args.wordCap) failures.push(`over the cap: ${words} words (cap ${args.wordCap})`);
  // Case-insensitive (2026-07-23 live failure: "found BBC" while the column
  // credited "the Guardian" — lowercase articles must count as attribution).
  const mentioned = args.outletNames.filter((o) => mentionsName(version, o));
  if (mentioned.length < 2)
    failures.push(
      `must attribute the reporting to at least 2 outlets by name (found ${mentioned.length === 0 ? "none" : mentioned.join(", ")})`,
    );
  // No labeled-verdict requirement: the committed close is enforced by the
  // prompt ("argue one decided position"), not a "**The bottom line:**" tag that
  // read as formulaic across every column (operator, 2026-07-28). The label is
  // stripped in post-processing if the model reaches for it anyway.
  if (args.parallelEvent !== null) {
    // namesEvent: typography-, case-, and leading-article-insensitive — the
    // exact-includes() false-negative class rejected correct columns twice
    // live on 2026-07-23 ("Smoot–Hawley" en dash; "the Dust Bowl" case).
    if (!namesEvent(version, args.parallelEvent))
      failures.push(`must name the verified parallel ("${args.parallelEvent}")`);
  } else if (!version.includes(NO_PARALLEL_PHRASE)) {
    failures.push(`no verified parallel: must include "${NO_PARALLEL_PHRASE}" verbatim`);
  }
  // Recent echoes are seasoning, not the spine — but when the desk verified
  // two or more, a column that names none of them wasted the research
  // (operator, 2026-08-30). One named echo satisfies it; with a single
  // survivor the prompt alone decides, so "leave out what doesn't serve"
  // stays winnable.
  if (args.echoEvents.length >= 2 && !args.echoEvents.some((e) => namesEvent(version, e))) {
    failures.push(`must weave in at least one verified recent echo (any of: ${args.echoEvents.join("; ")})`);
  }
  if (/wikipedia|encyclopedia/i.test(version)) failures.push("must not mention Wikipedia/encyclopedias (verification is internal)");
  // Chapters are required, and each title must be ORIGINAL — written from what
  // that chapter actually argues. A generic label ("Analysis", "Context") or the
  // columnist's own name is exactly what we're replacing.
  const headings = [...version.matchAll(/^##+\s+(.+)$/gm)].map((m) => m[1].trim());
  if (headings.length < 2) {
    failures.push(`needs at least 2 chapter headings ("## ..."), found ${headings.length}`);
  }
  if (headings.length > 5) failures.push(`too many chapters: ${headings.length} (max 5)`);
  for (const h of headings) {
    if (GENERIC_HEADING_RE.test(h)) {
      failures.push(`heading "${h}" is a generic label — title it from what the chapter argues`);
    }
    if (args.writerName !== "" && h.toLowerCase().includes(args.writerName.toLowerCase())) {
      failures.push(`heading "${h}" names the columnist — title it from the chapter's content`);
    }
    if (h.split(/\s+/).length < 3) failures.push(`heading "${h}" is too thin to be a real chapter title`);
  }
  return { ok: failures.length === 0, failures };
}

/** Compose one COMPLETE author version: the story retold through the
 *  persona's lens (facts + attribution from the evidence) fused with their
 *  decided take. Same retry-until-contract shape as composeAnalysis. */

// ── The people dossier (operator, 2026-08-31) ────────────────────────────────
// "Exporting key players (people / organisations / countries), doing a
// background search on them, finding a list of connections, then asking what
// the future holds — and incorporating both in the story." No gates of its
// own: the stage is best-effort and the column runs without it when it fails.

// A NOTE ON THE BOUNDS BELOW, because getting this wrong cost the archive a
// lot. zod rejects the WHOLE object when any one element misses, so a cosmetic
// length cap inside an array schema is a whole-response discard: measured over
// the run logs, 5 dossiers were thrown away for a `restsOn` a few characters
// over 200, 7 more for a short `basis`, and 18 articles lost their tags AND
// their section over one long tag. In every case the rest of the answer was
// perfectly good.
//
// So the schemas keep only what is STRUCTURAL — the shape, the enum, the pair
// — and `shapeDossier` below drops only empty entries and extra ones past the
// counts the prompts ask for. No length is enforced at all: the column reads
// every word the model wrote.
export const PrincipalsSchema = z.object({
  principals: z
    .array(
      z.object({
        name: z.string().min(1),
        kind: z.enum(["person", "organization", "country"]),
        role: z.string().min(1),
      }),
    )
    .min(1),
});
export type Principal = z.infer<typeof PrincipalsSchema>["principals"][number];

export const ConnectionsSchema = z.object({
  connections: z.array(
    z.object({
      between: z.array(z.string().min(1)).min(2),
      connection: z.string().min(1),
      why_it_matters: z.string().min(1),
      /** True when the source articles already say it — such a connection is dropped. */
      in_story: z.boolean(),
      rests_on: z.string().min(1),
    }),
  ),
});
export type Connection = z.infer<typeof ConnectionsSchema>["connections"][number];

// No minimum: an empty list is an answer, and it must not throw away the
// principals and connections already researched (it did, 2026-09-19).
export const HypothesesSchema = z.object({
  hypotheses: z.array(
    z.object({
      hypothesis: z.string().min(1),
      timeframe: z.string(),
      precedent: z.string(),
      precedent_outcome: z.string(),
      why_it_applies: z.string(),
      how_it_differs: z.string(),
      would_be_wrong_if: z.string(),
      rests_on: z.string(),
    }),
  ),
});
export type Hypothesis = z.infer<typeof HypothesesSchema>["hypotheses"][number];

/** Shape a dossier: drop empty entries and keep the counts the prompts ask for
 *  (6 principals, 5 hypotheses). No field is cut short — the column reads every
 *  word the model wrote (operator, 2026-09-19). */
export function shapeDossier<T extends { principals?: Principal[]; connections?: Connection[]; hypotheses?: Hypothesis[] }>(
  d: T,
): T {
  if (d.principals) {
    d.principals = d.principals
      .filter((p) => p.name.trim() !== "" && p.role.trim() !== "")
      .slice(0, 6);
  }
  if (d.connections) {
    d.connections = d.connections.filter((c) => c.connection.trim() !== "" && c.between.every((b) => b.trim() !== ""));
  }
  if (d.hypotheses) {
    d.hypotheses = d.hypotheses
      .filter((h) => h.hypothesis.trim() !== "")
      .slice(0, 5);
  }
  return d;
}

export interface DossierEntry extends Principal {
  /** What the documents read in full say about this principal (`researchText`);
   *  "" when nothing was found. */
  research: string;
  /** The research as it went — scores, searches, documents — for the trace;
   *  null when it could not run. */
  detail: PrincipalResearch | null;
}

/** Pure. The source articles as every dossier prompt reads them: each page's
 *  outlet, title and URL, then its whole scraped text. */
export function sourceArticles(pages: readonly { outlet: string; title: string; url: string; content: string }[]): string {
  return pages.map((p) => `SOURCE: ${p.outlet} — ${p.title} — ${p.url}\n\n${p.content}`).join("\n\n———\n\n");
}

/** The story's principals — the actors it actually turns on, most central first. */
export async function namePrincipals(args: {
  llm: LlmClient;
  headline: string;
  storyText: string;
  model?: string;
}): Promise<Principal[]> {
  const out = await args.llm.completeStructured({
    messages: [
      {
        role: "system",
        content: `You identify the principals of a news story.\n\nRULES:\n${PRINCIPAL_RULES}`,
      },
      { role: "user", content: `STORY: ${args.headline}\n\nTHE SOURCE ARTICLES:\n\n${args.storyText}` },
    ],
    schema: PrincipalsSchema,
    schemaName: "story_principals",
    temperature: 0,
    ...(args.model === undefined ? {} : { model: args.model }),
  });
  return shapeDossier(out).principals ?? [];
}

/** Research per principal, from documents read in full (./dossier-research):
 *  every DataGod source scored, the best searched, the documents worth reading
 *  opened whole, notes with verified quotes. A principal whose research fails
 *  keeps an empty entry and the rest go on. Without DataGod, nothing is on file. */
export async function researchPrincipals(args: {
  llm: LlmClient;
  principals: readonly Principal[];
  headline: string;
  storyText: string;
  datagod?: DatagodClient;
  fetchImpl?: typeof fetch;
  /** The dossier's whole wall-clock budget; RESEARCH_BUDGET_MS by default. */
  budgetMs?: number;
  log?: (line: string) => void;
}): Promise<DossierEntry[]> {
  if (args.datagod === undefined) return args.principals.map((p) => ({ ...p, research: "", detail: null }));
  const datagod = args.datagod;
  let catalogue: Awaited<ReturnType<typeof loadCatalogue>>;
  try {
    catalogue = await loadCatalogue({ datagod, ...(args.fetchImpl === undefined ? {} : { fetchImpl: args.fetchImpl }), ...(args.log === undefined ? {} : { log: args.log }) });
  } catch (err: unknown) {
    // No catalogue, no research — but the principals stand, and the
    // connections and hypotheses still run on the source articles.
    args.log?.(`dossier: DataGod's catalogue could not be read (no research this run): ${String(err)}`);
    return args.principals.map((p) => ({ ...p, research: "", detail: null }));
  }
  const opened = new Map<string, { id: string; doc: OpenedDoc }>();
  let docNo = 0;
  const entries: DossierEntry[] = [];
  // ONE budget for the whole dossier, not one per principal: the desk's own
  // wrapper kills a run at 90 minutes, and an unbounded dossier took the
  // article down with it (see RESEARCH_BUDGET_MS). A principal reached after
  // the budget is spent keeps an empty entry, exactly as a failed one does.
  const budgetMs = args.budgetMs ?? RESEARCH_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  for (const principal of args.principals) {
    const spent = budgetSpent(deadline, Date.now());
    if (spent !== "") {
      args.log?.(`dossier: ${spent} (${Math.round(budgetMs / 60_000)} min) — "${principal.name}" is not researched`);
      entries.push({ ...principal, research: "", detail: null });
      continue;
    }
    try {
      const detail = await researchOne({
        llm: args.llm,
        datagod,
        catalogue,
        principal,
        headline: args.headline,
        storyText: args.storyText,
        opened,
        nextDocId: () => `D${(docNo += 1)}`,
        deadline,
        ...(args.log === undefined ? {} : { log: args.log }),
      });
      entries.push({ ...principal, research: researchText(detail), detail });
    } catch (err: unknown) {
      args.log?.(`dossier: research on "${principal.name}" failed (the entry stays empty): ${String(err)}`);
      entries.push({ ...principal, research: "", detail: null });
    }
  }
  return entries;
}

/** Pure. The research on every principal, as the connections, hypotheses and
 *  column prompts read it. */
export function principalsText(entries: readonly DossierEntry[]): string {
  return entries
    .map((e) => `## ${e.name} (${e.kind}; in the story: ${e.role})\n${e.research === "" ? "(nothing found in the documents)" : e.research}`)
    .join("\n\n");
}

const dossierContext = (storyText: string, dossier: readonly DossierEntry[]): string =>
  `TODAY'S STORY — the source articles:\n\n${storyText}\n\nRESEARCH ON THE PRINCIPALS — from documents read in full:\n\n${principalsText(dossier)}`;

/** The connections the source articles do not tell — the non-obvious ones
 *  above all. One the model marks as already in the articles is dropped. */
export async function findConnections(args: {
  llm: LlmClient;
  storyText: string;
  dossier: readonly DossierEntry[];
  model?: string;
}): Promise<Connection[]> {
  const out = await args.llm.completeStructured({
    messages: [
      { role: "system", content: `You find the connections behind a news story.\n\nRULES:\n${CONNECTION_RULES}` },
      {
        role: "user",
        content: `${dossierContext(args.storyText, args.dossier)}\n\nReturn JSON: {"connections": [{"between", "connection", "why_it_matters", "in_story", "rests_on"}]}`,
      },
    ],
    schema: ConnectionsSchema,
    schemaName: "story_connections",
    temperature: 0.5,
    ...(args.model === undefined ? {} : { model: args.model }),
  });
  return (shapeDossier(out).connections ?? []).filter((c) => !c.in_story);
}

/** What happens next: 3–5 falsifiable developments, each grounded in a named,
 *  dated historical precedent. */
export async function projectHypotheses(args: {
  llm: LlmClient;
  storyText: string;
  dossier: readonly DossierEntry[];
  connections: readonly Connection[];
  model?: string;
}): Promise<Hypothesis[]> {
  const out = await args.llm.completeStructured({
    messages: [
      { role: "system", content: `You project what happens next in a news story.\n\nRULES:\n${HYPOTHESIS_RULES}` },
      {
        role: "user",
        content:
          `${dossierContext(args.storyText, args.dossier)}\n\nTHE CONNECTIONS:\n${args.connections.length === 0 ? "none" : args.connections.map((c) => `- ${c.between.join(" / ")}: ${c.connection} (matters because ${c.why_it_matters}; rests on ${c.rests_on})`).join("\n")}\n\n` +
          `Return JSON: {"hypotheses": [{"hypothesis", "timeframe", "precedent", "precedent_outcome", "why_it_applies", "how_it_differs", "would_be_wrong_if", "rests_on"}]}`,
      },
    ],
    schema: HypothesesSchema,
    schemaName: "story_hypotheses",
    temperature: 0.5,
    ...(args.model === undefined ? {} : { model: args.model }),
  });
  return shapeDossier(out).hypotheses ?? [];
}

/** The dossier as a record: the principals, the connections and the
 *  hypotheses, with no instruction attached — what the Audit checks the
 *  column's connections against. Empty when there is nothing on file. */
export function dossierRecord(args: {
  dossier: readonly DossierEntry[];
  connections: readonly Connection[];
  hypotheses: readonly Hypothesis[];
}): string {
  if (args.dossier.length === 0) return "";
  const connections =
    args.connections.length === 0
      ? ""
      : `\n\nCONNECTIONS THE SOURCE ARTICLES DO NOT TELL:\n${args.connections.map((c) => `- ${c.between.join(" / ")}: ${c.connection} — why it matters: ${c.why_it_matters} (rests on: ${c.rests_on})`).join("\n")}`;
  const hypotheses =
    args.hypotheses.length === 0
      ? ""
      : `\n\nWHERE THIS GOES NEXT — the desk's hypotheses:\n${args.hypotheses
          .map(
            (h) =>
              `- ${h.hypothesis} (${h.timeframe}). Precedent: ${h.precedent} — ${h.precedent_outcome}. Why it applies: ${h.why_it_applies}. How it differs: ${h.how_it_differs}. Wrong if: ${h.would_be_wrong_if}. (Rests on: ${h.rests_on})`,
          )
          .join("\n")}`;
  return `THE DESK'S DOSSIER — the people behind the story, researched from documents read in full:\n\n${principalsText(args.dossier)}${connections}${hypotheses}`;
}

/** The paper's universal rules, for every voice: readability (operator,
 *  2026-09-19: "this rule should be universal — readability!"). Words and
 *  sentences: Robert Gunning, The Technique of Clear Writing (1952) — the
 *  consultant who took the Wall Street Journal from a 14th- to an 11th-grade
 *  reading level — and the American Press Institute's comprehension study (8
 *  words a sentence: all of it understood, 14: 90%, 43: under 10%). Figures:
 *  Blundell, The Art and Craft of Feature Writing (the WSJ guide), pp. 141–142
 *  — his worked example cuts a four-figure sentence to two, and his one
 *  absolute is never to butt two figure-heavy paragraphs together; the
 *  three-a-paragraph cap is the desk's. The column is written to them; the
 *  Audit holds the column to them. */
export const READABILITY_RULES = readRules("readability");
const VOICE_PICK_RULES = readRules("voice-pick");
const VOICE_RULES = readRules("voice");
const AUDIT_RULES = readRules("audit");
const STANDING_TESTS = readRules("standing-tests");
const COLUMN_RULES = readRules("column");
const HEADLINE_RULES = readRules("headline");
const DEK_RULES = readRules("dek");
const TRANSLATION_RULES = readRules("translation");
const DATA_PLAY_RULES = readRules("data-plays");
const PRECEDENT_RULING_RULES = readRules("precedent-ruling");
const TAG_RULES = readRules("tags");
const PRINCIPAL_RULES = readRules("dossier-principals");
const CONNECTION_RULES = readRules("dossier-connections");
const HYPOTHESIS_RULES = readRules("dossier-hypotheses");

/** Pure. The "HEADLINE:" and "DEK:" lines a column or the Audit opens its
 *  reply with, and the column after them. A missing line is null. */
export function splitHeadlineLines(text: string): { headline: string | null; dek: string | null; column: string } {
  let headline: string | null = null;
  let dek: string | null = null;
  // A headline on the line under its label belongs to it.
  const lines = text.replace(/^(\**\s*(?:HEADLINE|DEK)\s*\**\s*:\s*\**)\s*\n\s*(?=\S)/gim, "$1 ").split("\n");
  const labelled = /^\**\s*(HEADLINE|DEK)\s*\**\s*:/i;
  // A hand-off line ("Here is the audited column:") before the labels goes with them.
  const first = lines.findIndex((l) => labelled.test(l.trim()));
  let i = first !== -1 && lines.slice(0, first).filter((l) => l.trim() !== "").length <= 2 ? first : 0;
  for (; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line === "") continue;
    const m = line.match(/^\**\s*(HEADLINE|DEK)\s*\**\s*:\s*\**\s*(.+?)\s*\**$/i);
    if (m === null) break;
    const value = m[2].replace(/^["“]|["”]$/g, "").trim();
    if (m[1].toUpperCase() === "HEADLINE") headline = value;
    else dek = value;
  }
  return { headline, dek, column: lines.slice(i).join("\n").trim() };
}

export async function composeAuthorVersion(args: {
  llm: LlmClient;
  persona: PersonaProfile;
  storyHeadline: string;
  evidenceBlock: string;
  outletNames: readonly string[];
  parallel: VerifiedParallel | null;
  /** Verified recent echoes (≤20y) threaded through as color — see the
   *  echo round in createNewsDesk. Empty = the column runs without them. */
  echoes: readonly VerifiedParallel[];
  /** The desk's dossier (dossierRecord) — the people behind the story, their
   *  connections and where it goes next. Empty = none. */
  dossier?: string;
  /** Every headline the story's coverage printed: the working headline may
   *  not reuse one. */
  wires: readonly string[];
  maxChars: number;
  wordCap: number;
  maxAttempts: number;
  model?: string;
  log?: (line: string) => void;
}): Promise<{ column: string; headline: string | null; dek: string | null }> {
  const { persona } = args;
  const parallel = args.parallel !== null && args.parallel.event.trim() !== "" ? args.parallel : null;
  // The desk's standing tests and the column's rules live in the SYSTEM
  // prompt, with who the columnist is — they are how this paper writes; the
  // story's material is the user turn.
  const system = `You are ${persona.name}, an opinion columnist writing your complete column on today's story.\n\nPERSONA: ${persona.name}${persona.bio === undefined ? "" : `\nBiography: ${persona.bio}`}\nMethod: ${persona.method}\nPriors: ${persona.priors}\nVoice: ${persona.voice}\n\nTHE DESK'S STANDING TESTS:\n${STANDING_TESTS}\n\nRULES:\n${COLUMN_RULES}\n\nREADABILITY:\n${READABILITY_RULES}\n\nHEADLINE RULES:\n${HEADLINE_RULES}\n\nDEK RULES:\n${DEK_RULES}`;
  const parallelData =
    parallel === null
      ? `none. Required sentence: "${NO_PARALLEL_PHRASE}"`
      : `${parallel.event}\nRecord: ${parallel.extract}\nShared mechanism: ${parallel.claimedSimilarity}`;
  const echoData =
    args.echoes.length === 0
      ? "none"
      : args.echoes.map((e, i) => `${i + 1}. ${e.event} (${e.era}) — ${e.claimedSimilarity}\n   Record: ${e.extract}`).join("\n");
  const target = `${Math.round(args.wordCap * 0.7)}-${Math.round(args.wordCap * 0.85)}`;
  const base = `TODAY'S STORY: ${args.storyHeadline}\n\nTHE EVIDENCE:\n${args.evidenceBlock}\n\nOUTLETS: ${args.outletNames.join(", ")}\n\nTHE PARALLEL:\n${parallelData}\n\nRECENT ECHOES:\n${echoData}\n\nTHE DOSSIER:\n${args.dossier === undefined || args.dossier === "" ? "none" : args.dossier}\n\nLENGTH: ${target} words, hard cap ${args.wordCap}\n\nMAX CHARACTERS: ${args.maxChars}\n\nTHE WIRES:\n${args.wires.map((w, i) => `${i + 1}. ${w}`).join("\n")}\n\nWrite your complete column now.`;

  // Retry = REVISE the previous draft, never regenerate: full rewrites under
  // failure feedback oscillate (live 2026-07-23 — each attempt satisfied the
  // previous failure and broke a different constraint; three attempts, three
  // disjoint failures). Revision keeps what already passed.
  let lastFailures: string[] = [];
  let lastDraft = "";
  for (let attempt = 1; attempt <= args.maxAttempts; attempt += 1) {
    const prompt =
      attempt === 1
        ? base
        : `${base}\n\nYOUR PREVIOUS DRAFT:\n${lastDraft}\n\nIT FAILED ON:\n${lastFailures.map((f) => `- ${f}`).join("\n")}\n\nRevise the draft: fix only these points and keep everything else. Output the full column.`;
    const version = await args.llm.complete({
      system,
      prompt,
      temperature: 0.4,
      ...(args.model === undefined ? {} : { model: args.model }),
    });
    const parts = splitHeadlineLines(version);
    const verdict = checkAuthorVersionContract(parts.column, {
      outletNames: args.outletNames,
      parallelEvent: parallel === null ? null : parallel.event,
      echoEvents: args.echoes.map((e) => e.event),
      wordCap: args.wordCap,
      writerName: persona.name,
    });
    if (verdict.ok) return parts;
    lastFailures = verdict.failures;
    lastDraft = version;
    args.log?.(`author version (${persona.name}) attempt ${attempt}/${args.maxAttempts} failed contract: ${verdict.failures.join(" | ")}`);
  }
  throw new Error(`author version (${persona.name}) failed the contract after ${args.maxAttempts} attempts: ${lastFailures.join(" | ")}`);
}

/** The Audit is the last read before print and always runs on the premium
 *  models, the strongest free tier (20 requests a day per key each): Gemini 4
 *  Hydrogen, then the Flash models, in this order on every key and never on
 *  Flash-Lite or Gemma (operator, 2026-09-19: "final pass with expensive LLM";
 *  Hydrogen first, 2026-12-08). With every one spent the call throws and the
 *  column prints as written. */
export const AUDIT_MODEL = "gemini-4-hydrogen,gemini-3.8-flash,gemini-3.6-flash,gemini-3-flash-preview";
/** Cool: the Audit fixes what fails and invents nothing. */
export const AUDIT_TEMPERATURE = 0.3;

/** Pure. The original news story for the Audit: the lead outlet's own article
 *  when the desk scraped it, else the first page that fed the evidence —
 *  `outlet — title (url)` and the page's whole text. "" with no page. */
export function originalStoryOf(
  pages: readonly { outlet: string; title: string; url: string; content: string }[],
  leadOutlet: string,
): string {
  const key = (s: string): string =>
    s.toLowerCase().replace(/^the\s+/, "").replace(/^www\./, "").replace(/\.(com|co\.uk|org|net)$/, "").replace(/[^a-z0-9]/g, "");
  const page = pages.find((p) => key(p.outlet) === key(leadOutlet)) ?? pages[0];
  return page === undefined ? "" : `${page.outlet} — ${page.title} (${page.url})\n\n${page.content}`;
}

/** Pure. The names the contract checks that THIS draft carries — its outlets,
 *  the parallel, the echoes — in the form the draft writes them: what the
 *  Audit is told to keep. An event may be named without its leading
 *  "The", as namesEvent allows. */
export function protectedNames(
  body: string,
  contract: { outletNames: readonly string[]; parallelEvent: string | null; echoEvents: readonly string[] },
): string[] {
  const asWritten = (event: string): string | null =>
    !namesEvent(body, event) ? null : mentionsName(body, event) ? event : event.replace(/^the\s+/i, "");
  return [
    ...contract.outletNames.filter((n) => mentionsName(body, n)),
    ...[contract.parallelEvent, ...contract.echoEvents].flatMap((e) => (e === null || asWritten(e) === null ? [] : [asWritten(e) as string])),
  ];
}

/** Pure. Who writes the story and how: the columnist's method, voice and rules,
 *  for every call after the Voice Pick. The biography and priors stay with the
 *  column itself (composeAuthorVersion). */
export function voiceBlock(voice: PersonaProfile): string {
  const rules = voice.rules === undefined || voice.rules === "" ? "" : `\n${voice.name}'s rules:\n${voice.rules}`;
  return `THE VOICE — ${voice.name}\nMethod: ${voice.method}\nVoice: ${voice.voice}${rules}\n\nRULES FOR EVERY STEP:\n${VOICE_RULES}`;
}

/** Every model call after the Voice Pick carries the voice (operator,
 *  2026-09-19: "stick with this style/rules inside context for every llm call
 *  until story is published"). The block joins the end of each call's own
 *  standing instructions, so every call still opens on its own words. */
export function withVoice(llm: LlmClient, voice: PersonaProfile): LlmClient {
  const block = voiceBlock(voice);
  return {
    complete(args) {
      return llm.complete({ ...args, system: args.system === undefined ? block : `${args.system}\n\n${block}` });
    },
    completeStructured(args) {
      const first = args.messages.findIndex((m) => m.role === "system");
      const messages =
        first === -1
          ? [{ role: "system" as const, content: block }, ...args.messages]
          : args.messages.map((m, i) => (i === first ? { ...m, content: `${m.content}\n\n${block}` } : m));
      return llm.completeStructured({ ...args, messages });
    },
  };
}

/** The Section and Tags step: one schema-constrained call for the story's
 *  tags and its section, on whatever client the caller passes (the desk's is
 *  voiced). Shared by the desk and the Shorts worker, which tags a story it
 *  never writes a column for.
 *
 *  The schema is PERMISSIVE ON PURPOSE, then shaped in code. The bounds used
 *  to live in it (max(28) per tag, max(10) tags), and zod rejects the WHOLE
 *  object when one element misses, so a single over-long tag discarded the
 *  section too: 18% of the archive ended up with no tags AND no section.
 *  Length and count are preferences, enforced by trimming what came back; no
 *  length cap (operator, 2026-09-13: "remove limits"), since the consumers
 *  with their own limits (YouTube's 30 per tag) filter at their own boundary. */
export async function tagStory(args: { llm: LlmClient; headline: string; evidence: string }): Promise<{ tags: string[]; section: Section }> {
  const tagged = await args.llm.completeStructured({
    messages: [
      { role: "system", content: `You tag news stories for a newspaper's tag pages, search and video desk.\n\nRULES:\n${TAG_RULES}` },
      { role: "user", content: `Story: ${args.headline}\n\nEvidence:\n${args.evidence}\n\nSECTIONS: ${SECTIONS.join(", ")}` },
    ],
    schema: z.object({ tags: z.array(z.string().min(2)).min(1).max(30), section: z.enum(SECTIONS) }),
    schemaName: "story_tags",
    temperature: 0,
  });
  return {
    tags: [...new Set(tagged.tags.map((t) => t.toLowerCase().trim()).filter((t) => t !== ""))].slice(0, 10),
    section: tagged.section,
  };
}

/** The Voice Pick (operator, 2026-09-19): once a story is certain to be
 *  written, one cheap call on the desk's own model list reads every headline
 *  its coverage printed and each columnist's method, priors, voice and rules —
 *  never the long biography — and names who writes it. Fit alone decides:
 *  there is no lean quota (operator: "pure fit"). A roster of one is its own
 *  answer. A reply naming nobody on the roster is asked once more, then
 *  throws. */
export async function pickVoice(args: {
  llm: LlmClient;
  roster: readonly PersonaProfile[];
  headlines: readonly string[];
  log?: (line: string) => void;
}): Promise<PersonaProfile> {
  const [only] = args.roster;
  if (only === undefined) throw new Error("news-desk: the roster is empty — no columnist to write the story");
  if (args.roster.length === 1) return only;
  const names = args.roster.map((p) => p.name) as [string, ...string[]];
  const schema = z.object({ columnist: z.enum(names), why: z.string().min(8) });
  const columnists = args.roster
    .map((p) => `${p.name}\nMethod: ${p.method}\nPriors: ${p.priors}\nVoice: ${p.voice}${p.rules === undefined || p.rules === "" ? "" : `\nRules:\n${p.rules}`}`)
    .join("\n\n");
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const pick = await args.llm.completeStructured({
        messages: [
          {
            role: "system",
            content: `You are the desk editor assigning today's story.\n\nRULES:\n${VOICE_PICK_RULES}`,
          },
          {
            role: "user",
            content: `THE STORY — every headline its coverage printed:\n${args.headlines.map((h, i) => `${i + 1}. ${h}`).join("\n")}\n\nTHE COLUMNISTS:\n\n${columnists}`,
          },
        ],
        schema,
        schemaName: "voice_pick",
        temperature: 0.2,
      });
      const voice = args.roster.find((p) => p.name === pick.columnist) as PersonaProfile;
      args.log?.(`news-desk: Voice Pick — ${voice.name}: ${pick.why}`);
      return voice;
    } catch (err: unknown) {
      lastError = err;
      args.log?.(`news-desk: Voice Pick attempt ${attempt}/2 failed: ${String(err)}`);
    }
  }
  throw lastError;
}

/** The Audit Pass (operator, 2026-09-19), the last read before the Headline
 *  Desk, on the Flash models. It holds the column to its own voice (the Voice
 *  Pick's columnist, which the voiced client carries), makes the parallel, the
 *  echoes and the dossier's connections hang together, applies the paper's
 *  universal rules (READABILITY_RULES), and polishes the column's working
 *  headline and dek (operator, 2026-09-19: "specific voice editor step would
 *  just polish it"). It adds nothing: every fact must already be in the draft,
 *  and the original news story is shown only to check the draft against. The
 *  column it returns prints, with no contract check and no length band; only a
 *  thrown call keeps the draft, so the desk's hot path grows no new failure
 *  mode. The headline and dek are checked by the caller. */
export async function auditColumn(args: {
  /** The voiced client (withVoice): the Audit reads who wrote the column. */
  llm: LlmClient;
  body: string;
  /** The names the contract checks that the draft carries (protectedNames). */
  keep: readonly string[];
  parallel: VerifiedParallel | null;
  echoes: readonly VerifiedParallel[];
  /** The dossier as a record (dossierRecord). "" = none. */
  dossier: string;
  /** The original news story (originalStoryOf). "" = none. */
  originalStory: string;
  /** The column's working headline and dek; null = the Audit writes one. */
  headline: string | null;
  dek: string | null;
  /** Every headline the story's coverage printed, never to be reused. */
  wires: readonly string[];
  maxChars: number;
  log?: (line: string) => void;
}): Promise<{ column: string; headline: string | null; dek: string | null }> {
  const words = args.body.trim().split(/\s+/).length;
  const parallel =
    args.parallel === null
      ? "none"
      : `${args.parallel.event} (${args.parallel.era}) — ${args.parallel.claimedSimilarity}\nRecord: ${args.parallel.extract}`;
  const echoes =
    args.echoes.length === 0
      ? "none"
      : args.echoes.map((e, i) => `${i + 1}. ${e.event} (${e.era}) — ${e.claimedSimilarity}\n   Record: ${e.extract}`).join("\n");
  const prompt = `Audit this column for publication.

RULES:
${AUDIT_RULES}

READABILITY:
${READABILITY_RULES}

HEADLINE RULES:
${HEADLINE_RULES}

DEK RULES:
${DEK_RULES}

WORKING HEADLINE: ${args.headline ?? "none"}

WORKING DEK: ${args.dek ?? "none"}

MAX CHARACTERS: ${args.maxChars}

THE WIRES:
${args.wires.map((w, i) => `${i + 1}. ${w}`).join("\n")}

NAMES TO KEEP: ${args.keep.length === 0 ? "none" : args.keep.map((k) => `"${k}"`).join(", ")}

THE PARALLEL:
${parallel}

THE RECENT ECHOES:
${echoes}

THE DOSSIER:
${args.dossier === "" ? "none" : args.dossier}

THE ORIGINAL NEWS STORY:
${args.originalStory === "" ? "none" : args.originalStory}

DRAFT:
${args.body}`;
  try {
    const raw = await args.llm.complete({ prompt, model: AUDIT_MODEL, temperature: AUDIT_TEMPERATURE });
    const audited = splitHeadlineLines(stripPreambleAndFence(raw).trim());
    args.log?.(`news-desk: Audit kept (${words} → ${audited.column.split(/\s+/).length} words)`);
    return audited;
  } catch (err: unknown) {
    args.log?.(`news-desk: Audit failed (best-effort, the column prints as written): ${String(err)}`);
    return { column: args.body, headline: null, dek: null };
  }
}

// ───────────────────────────────────────────────────────────────────────────
// Part 2: createNewsDesk — the orchestration. Trending (Google News) →
// resolution against ALL outlet indexes (newswire + matching, ≥minSources
// scrapable floor, next-story fallback) → full-scrape per-outlet extraction →
// the FIXED retell plan through EngineInternals.generate → verified parallel →
// contract-gated Analysis → assembled markdown + ## Sources → sink.publish.
// Ranking, source matching and counting stay mechanical. The covered-check
// is the one early judgement: SAME / FOLLOWUP / NEW against the recent ledger.
// ───────────────────────────────────────────────────────────────────────────

/** The news desk's tunable knobs — all explicit, no defaults (spec values in
 *  comments; matchThreshold semantics depend on the matcher backend). */
export interface NewsDeskKnobs {
  trendingLimit: number; // 20
  minSources: number; // 3 — never write thin
  pagesMax: number; // 6
  chunkChars: number; // 24000
  maxChunksPerPage: number; // 4
  minContentChars: number; // 400
  matchThreshold: number; // 0.62 with embedder, pass 0.35 when trigram-only
  coveredWindowMs: number; // 72h — covered-check only scores the recent ledger
  followupCooldownMs: number; // 24h — a FOLLOWUP of a column younger than this files as developing
  parallelCount: number; // 4
  parallelMinScore: number; // 0.3
  echoCount: number; // 4 — recent-echo (≤20y) candidates per column; 0 disables the round
  analysisAttempts: number; // 3
}

/**
 * Wire the news-desk run. `search` is the RAW client WITH `scrape()` — the
 * hardened research facade (memoized + gap-gated scrapes) is built internally.
 * `trendingImpl`/`indexImpl`/`internalsFactory`/`parallelFetchImpl` are test
 * seams whose defaults are the real implementations, so offline checks drive
 * the REAL orchestration through fakes at exactly those seams.
 */
// ───────────────────────────────────────────────────────────────────────────
// Primary-data plays (DataGod) — WHICH API for WHICH story, as data.
// Descriptions come from datagod's own docs/endpoints.csv "Use for" text;
// the selection LLM call picks 0-2 plays from THIS menu with tightly
// constrained params — it never invents endpoints (gemma-narrowing rule).
// ───────────────────────────────────────────────────────────────────────────

export interface DataPlay {
  id: string;
  /** When to use it — shown verbatim to the selection LLM. */
  useFor: string;
  /** Evidence-block framing override. Default presents the payload as
   *  authoritative primary data; reference-class plays (encyclopedic
   *  background) override it so the column never cites an encyclopedia —
   *  the contract rejects that. */
  evidenceLabel?: string;
  /** Build the request from validated params. */
  request(params: { seriesId?: string; query?: string; ticker?: string; country?: string }): {
    path: string;
    params?: Record<string, string | number>;
  } | null;
}

export const FRED_SERIES_WHITELIST = [
  "GDP", "CPIAUCSL", "UNRATE", "FEDFUNDS", "DGS10", "SP500", "DCOILWTICO",
] as const;

export const WORLDBANK_INDICATOR_WHITELIST = [
  "NY.GDP.MKTP.CD", "NY.GDP.MKTP.KD.ZG", "FP.CPI.TOTL.ZG", "SL.UEM.TOTL.ZS", "SP.POP.TOTL",
] as const;

export const IMF_WEO_SERIES_WHITELIST = ["NGDP_RPCH", "PCPIPCH", "LUR", "GGXWDG_NGDP", "BCA_NGDPD"] as const;

const ISO_COUNTRY_RE = /^[A-Za-z]{2,3}(;[A-Za-z]{2,3}){0,3}$/;
const EONET_CATEGORIES = ["wildfires", "severeStorms", "volcanoes", "floods"] as const;

export const DATA_PLAYS: readonly DataPlay[] = [
  {
    id: "fred_series",
    useFor:
      "US macroeconomic indicators the story turns on: GDP growth, inflation/CPI (CPIAUCSL), unemployment (UNRATE), Fed interest rates (FEDFUNDS), 10-year Treasury yield (DGS10), S&P 500 (SP500), WTI crude oil price (DCOILWTICO). seriesId MUST be one of the whitelist.",
    request: (p) =>
      p.seriesId !== undefined && (FRED_SERIES_WHITELIST as readonly string[]).includes(p.seriesId)
        ? { path: `/fred/${p.seriesId}`, params: { limit: 36, sort_order: "desc" } }
        : null,
  },
  {
    id: "usaspending_search",
    useFor:
      "Who received US federal money: contracts, grants, award amounts, defense or agency spending. query = 1-3 plain keywords (a contractor, program, or agency named in the story).",
    request: (p) =>
      p.query !== undefined && p.query.trim().length >= 3 && p.query.length <= 60
        ? { path: "/usaspending/search", params: { q: p.query.trim(), limit: 5 } }
        : null,
  },
  {
    id: "nasdaq_price",
    useFor:
      "Current share price and day move for a US-listed company central to the story. ticker = its exchange symbol (e.g. AAPL, GM, LMT).",
    request: (p) =>
      p.ticker !== undefined && /^[A-Z.\-]{1,8}$/.test(p.ticker)
        ? { path: `/nasdaq/price/${p.ticker}`, params: {} }
        : null,
  },
  {
    id: "treasury_debt",
    useFor:
      "US national debt totals (debt to the penny) when the story is about federal debt, deficits, or fiscal capacity.",
    request: () => ({ path: "/treasury/debt", params: { limit: 5 } }),
  },
  {
    id: "worldbank_indicator",
    useFor:
      "A named country's headline macro figure in an INTERNATIONAL story: GDP (NY.GDP.MKTP.CD), GDP growth % (NY.GDP.MKTP.KD.ZG), inflation % (FP.CPI.TOTL.ZG), unemployment % (SL.UEM.TOTL.ZS), population (SP.POP.TOTL). seriesId MUST be one of those World Bank codes; country = ISO country code(s), semicolon-separated (e.g. \"fr\" or \"us;cn\").",
    request: (p) =>
      p.seriesId !== undefined &&
      (WORLDBANK_INDICATOR_WHITELIST as readonly string[]).includes(p.seriesId) &&
      p.country !== undefined && ISO_COUNTRY_RE.test(p.country)
        ? { path: `/worldbank/${p.seriesId}`, params: { countries: p.country.toLowerCase(), per_page: 60, date_range: "2015:2026" } }
        : null,
  },
  {
    id: "imf_weo",
    useFor:
      "IMF World Economic Outlook figures for a country, INCLUDING IMF FORECAST years: real GDP growth (NGDP_RPCH), inflation (PCPIPCH), unemployment (LUR), government debt %GDP (GGXWDG_NGDP), current account %GDP (BCA_NGDPD). seriesId MUST be one of those WEO codes; country = ONE ISO3 code (e.g. FRA).",
    request: (p) =>
      p.seriesId !== undefined &&
      (IMF_WEO_SERIES_WHITELIST as readonly string[]).includes(p.seriesId) &&
      p.country !== undefined && /^[A-Za-z]{3}$/.test(p.country)
        ? { path: `/imf/WEO/${p.country.toUpperCase()}.${p.seriesId}`, params: { limit: 60 } }
        : null,
  },
  {
    id: "usgs_quakes",
    useFor:
      "An earthquake story: authoritative magnitudes, locations and times straight from USGS.",
    request: () => ({ path: "/usgs/earthquakes", params: { minmagnitude: 5, limit: 10, orderby: "time" } }),
  },
  {
    id: "eonet_events",
    useFor:
      "A wildfire, severe-storm, volcano or flood story: NASA's tracker of active named natural events. query MUST be one of: wildfires, severeStorms, volcanoes, floods.",
    request: (p) =>
      p.query !== undefined && (EONET_CATEGORIES as readonly string[]).includes(p.query)
        ? { path: "/eonet/events", params: { category: p.query, status: "open", limit: 10 } }
        : null,
  },
  {
    id: "wikipedia_summary",
    useFor:
      "Stable background on ONE central entity the coverage assumes the reader knows (a person, organization, place or treaty): grounds names, dates and roles. query = the entity's name.",
    evidenceLabel: "REFERENCE BACKGROUND (for grounding names, dates and roles; never cited)",
    request: (p) =>
      p.query !== undefined && p.query.trim().length >= 2 && p.query.length <= 80
        ? { path: `/wikipedia/summary/${encodeURIComponent(p.query.trim())}`, params: {} }
        : null,
  },
  {
    id: "edgar_filings",
    useFor:
      "The story centers on a specific US-listed company's finances, results, guidance, risks, or an SEC matter: pull the company's own profile and filing history from the regulator (SEC EDGAR) so figures come from official filings, not a re-tell. ticker = its exchange symbol (e.g. TSLA, AAPL).",
    request: (p) =>
      p.ticker !== undefined && /^[A-Z.\-]{1,8}$/.test(p.ticker)
        ? { path: `/edgar/company/${p.ticker}`, params: {} }
        : null,
  },
];

/** Reader-facing titles for the whitelisted FRED series (chart captions). */
export const FRED_TITLES: Record<string, string> = {
  GDP: "US gross domestic product",
  CPIAUCSL: "US consumer price index",
  UNRATE: "US unemployment rate",
  FEDFUNDS: "Federal funds rate",
  DGS10: "10-year Treasury yield",
  SP500: "S&P 500",
  DCOILWTICO: "WTI crude oil price",
};

/** Chart.js line-chart URL for a FRED series, rendered by QuickChart —
 *  a maintained chart service, not hand-rolled SVG (operator, 2026-07-25).
 *  Pure: takes the observations the play already fetched, newest-first as
 *  FRED returns them, and charts them oldest→newest. Null when the series
 *  is too thin to plot honestly. */
export function fredChartUrl(seriesId: string, observations: readonly { date: string; value: string }[]): string | null {
  const points = observations
    .filter((o) => o.value !== "." && Number.isFinite(Number(o.value)))
    .slice(0, 36)
    .reverse();
  if (points.length < 6) return null;
  const config = {
    type: "line",
    data: {
      labels: points.map((o) => o.date),
      datasets: [
        {
          label: FRED_TITLES[seriesId] ?? seriesId,
          data: points.map((o) => Number(o.value)),
          borderColor: "#e4572e",
          backgroundColor: "rgba(228,87,46,0.08)",
          fill: true,
          pointRadius: 0,
          borderWidth: 2,
          tension: 0.2,
        },
      ],
    },
    options: {
      plugins: { legend: { display: false }, title: { display: true, text: FRED_TITLES[seriesId] ?? seriesId } },
      scales: { x: { ticks: { maxTicksLimit: 6 } } },
    },
  };
  return `https://quickchart.io/chart?w=760&h=380&bkg=%23f7f6f2&c=${encodeURIComponent(JSON.stringify(config))}`;
}

const DataPlayPick = z.object({
  plays: z
    .array(
      z.object({
        id: z.string(),
        seriesId: z.string().optional(),
        query: z.string().optional(),
        ticker: z.string().optional(),
        country: z.string().optional(),
      }),
    )
    .max(2),
});

/** Select 0-2 primary-data plays for a story (one narrow schema-constrained
 *  call), fetch them best-effort, and compact each payload into evidence
 *  bullets via the proven chunked extractor. Also renders the FIRST fetched
 *  FRED series as a chart (QuickChart) for the article body. Empty results
 *  when nothing applies — data plays must never block an article. */
export async function gatherPrimaryData(args: {
  llm: LlmClient;
  datagod: DatagodClient;
  plays: readonly DataPlay[];
  storyHeadline: string;
  evidence: string;
  model?: string;
  log?: (line: string) => void;
  recordArtifact?: (label: string, content: string) => void;
}): Promise<{ block: string; chartMarkdown: string }> {
  const menu = args.plays
    .map((p) => `- id "${p.id}": ${p.useFor}`)
    .join("\n");
  let picks: z.infer<typeof DataPlayPick>;
  try {
    picks = await args.llm.completeStructured({
      messages: [
        { role: "system", content: `You decide which primary-data plays would strengthen a news article.\n\nRULES:\n${DATA_PLAY_RULES}` },
        {
          role: "user",
          content: `STORY: ${args.storyHeadline}\n\nWHAT THE COVERAGE SAYS:\n${args.evidence}\n\nMENU:\n${menu}`,
        },
      ],
      schema: DataPlayPick,
      schemaName: "data_play_pick",
      ...(args.model === undefined ? {} : { model: args.model }),
      temperature: 0.2,
    });
  } catch (err: unknown) {
    args.log?.(`datagod: play selection failed (skipping primary data): ${String(err)}`);
    return { block: "", chartMarkdown: "" };
  }
  const blocks: string[] = [];
  let chartMarkdown = "";
  for (const pick of picks.plays) {
    const play = args.plays.find((p) => p.id === pick.id);
    if (play === undefined) {
      args.log?.(`datagod: unknown play "${pick.id}" — skipped`);
      continue;
    }
    const req = play.request(pick);
    if (req === null) {
      args.log?.(`datagod: play "${pick.id}" rejected params ${JSON.stringify(pick)} — skipped`);
      continue;
    }
    try {
      const data = await args.datagod.get(req.path, req.params);
      const raw = JSON.stringify(data);
      const parts = await extractEvidence({
        llm: args.llm,
        topic: args.storyHeadline,
        page: { url: req.path, title: `PRIMARY DATA ${play.id}`, content: raw },
        // The whole payload, split into million-character parts, never cut.
        chunkChars: 1_000_000,
        maxChunksPerPage: Number.POSITIVE_INFINITY,
        ...(args.log === undefined ? {} : { log: args.log }),
      });
      if (parts.length === 0) {
        args.log?.(`datagod: play "${pick.id}" returned nothing relevant — dropped`);
        continue;
      }
      // THE CHART SHIPS ONLY IF THE EVIDENCE DID. It used to be built above,
      // before this gate, so a series the desk had just judged irrelevant was
      // still stamped on the page — and `content` appends it after the line
      // edit and the lens, so nothing downstream ever saw it. Audit
      // 2026-09-09: 48 of 50 charts in out/runs were orphans, and four live
      // articles carry a figure whose subject the prose never mentions (a CPI
      // chart on a Michigan primary; a federal-funds chart on car loans).
      if (chartMarkdown === "" && pick.id === "fred_series" && pick.seriesId !== undefined) {
        const obs = (data as { observations?: { date: string; value: string }[] }).observations;
        const url = Array.isArray(obs) ? fredChartUrl(pick.seriesId, obs) : null;
        if (url !== null) {
          const title = FRED_TITLES[pick.seriesId] ?? pick.seriesId;
          chartMarkdown = `\n\n![${title}](${url})\n\n*${title}. Source: Federal Reserve Economic Data (FRED).*`;
          args.recordArtifact?.("datagod:chart", `${pick.seriesId}\n${url}`);
        }
      }
      blocks.push(
        // A labelled play prints no id: "[wikipedia_summary]" put the
        // encyclopedia's name in front of the column (rules/column.md 10).
        play.evidenceLabel !== undefined
          ? `${play.evidenceLabel}:\n${parts.join("\n")}`
          : `PRIMARY DATA (${play.id} — authoritative source; PREFER these figures over any outlet re-tell):\n${parts.join("\n")}`,
      );
      args.recordArtifact?.(`datagod:${play.id}`, `${req.path} ${JSON.stringify(req.params)}\n${parts.join("\n")}`);
    } catch (err: unknown) {
      args.log?.(`datagod: play "${pick.id}" fetch failed (non-blocking): ${String(err)}`);
    }
  }
  return { block: blocks.join("\n\n"), chartMarkdown };
}

/** Article length should track how much was actually reported, not a flat cap
 *  (operator, 2026-07-28). Base target 1000 words for a floored story (the
 *  3-source minimum); +100 per surviving source beyond that; a bonus for a
 *  genuinely large evidence corpus. Clamped to `maxCap` so a padding model
 *  can't run away. This is the ONE governor on length — the 300-word floor in
 *  the contract stays.
 *
 *  The base has been raised twice against measured archive length: 500 → 700
 *  on 2026-08-27 (median ran 533 words, thin against what ad reviewers and the
 *  2026 spam updates reward), then 700 → 1000 on 2026-09-10. The prompt asks
 *  for 70–85% of the cap (see `target`), so a base of 1000 puts a floored
 *  story at 700–850 words ≈ 4,200–5,100 characters — between Guardian news and
 *  AP, and past the ~3,000-character band the archive was landing in. */
export function evidenceWordCap(sourceCount: number, evidenceChars: number, maxCap: number): number {
  const bySources = 1000 + 100 * Math.max(0, sourceCount - 3);
  const byEvidence = Math.min(350, Math.max(0, Math.round((evidenceChars - 7000) / 45)));
  return Math.max(1000, Math.min(maxCap, bySources + byEvidence));
}

/** Google truncates a result title around here; a headline past it is cut
 *  mid-phrase in the one place most readers meet this paper. */
export const SERP_TITLE_CHARS = 70;

/** Title case capitalises these, but they name nothing — so a capitalised
 *  token here is not a claim about the world. Every OTHER capitalised word in
 *  a proposed headline has to already be in the column. */
const HEADLINE_STOPWORDS = new Set(
  ("a an the and but or nor for yet so of in on at to from with without by as is are was were be been " +
    "has have had do does did will would can could should may might must not no now new still just even " +
    "this that these those it its his her their our your my what why how when where who whom which whose " +
    "after before over under against about into out up down off between during through than then there here " +
    "more most less least all any some each every both few many much other another same such only own too very " +
    "if because while although though unless until since despite amid across beyond within toward towards")
    .split(" "),
);

const norm = (s: string): string =>
  s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[^a-z0-9]+/g, " ").trim();

/** The column's people, places and institutions — every capitalised word that
 *  isn't a stopword.
 *
 *  Deliberately permissive about sentence-initial words: skipping them looks
 *  tidier but loses a name the column only ever opens a sentence with
 *  ("Brussels blinked."), and the two failure modes are not symmetrical. A
 *  false positive here waves through a slightly weaker headline; a false
 *  negative rejects a good one and reinstates another paper's headline, which
 *  is the thing this whole mechanism exists to stop. */
function properNounsOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const t of String(text).split(/[^A-Za-z0-9'’-]+/)) {
    const bare = t.replace(/[^A-Za-z]/g, "");
    if (bare.length >= 3 && /^[A-Z]/.test(bare) && !HEADLINE_STOPWORDS.has(bare.toLowerCase())) {
      out.add(bare.toLowerCase());
    }
  }
  return out;
}

/** Everything a headline must satisfy before it may replace the verbatim one.
 *
 *  The old guarantee was structural: copy an outlet's headline and it cannot
 *  assert anything the reporting didn't. The guarantee here is the same, made
 *  by inspection instead — a headline may only use names, numbers and
 *  quotations that are already in the column (whose own facts the evidence
 *  contract governs). Judgement, verbs and framing
 *  are the columnist's and are deliberately unconstrained; that is the part
 *  that makes the headline ours.
 *
 *  `sourceHeadline` is one wire headline or the cluster's whole list: a name
 *  or number ANY qualified wire printed is admissible, and echoing any of
 *  them fails.
 *
 *  Returns the list of failures — empty means the headline is publishable. */
/** Pure. Every number, capitalised name and quotation in `text` that the column
 *  and the wires (`hay`, normalised; `hayDigits`; `hayNames` with apostrophes
 *  and hyphens removed) do not carry — what a headline or a dek would assert
 *  on its own. */
const QUOTATION = /["“]([^"”]{4,})["”]|(?<![A-Za-z])['‘]([^'’]{4,}?)['’](?![A-Za-z])/g;

/** Every number in a text by its digits alone, as a headline's is checked:
 *  "150,000" was refused on a story whose reports print it (2026-12-20). */
const digitsOf = (text: string): string => (text.match(/\d[\d,.]*/g) ?? []).map((number) => number.replace(/[^0-9]/g, "")).join(" ");

function unsupportedClaims(text: string, hay: string, hayDigits: string, hayNames: string): string[] {
  const failures: string[] = [];
  // A number is always a claim.
  for (const m of text.match(/\d[\d,.]*/g) ?? []) {
    const digits = m.replace(/[^0-9]/g, "");
    if (digits !== "" && !hayDigits.includes(digits)) failures.push(`number not in the column: ${m}`);
  }
  // A capitalised word that is not a stopword is a name, place or institution.
  const words = text.split(/[^A-Za-z0-9'’.-]+/).filter((w) => w !== "");
  words.slice(1).forEach((w) => {
    // A possessive is its name: "Salman's" checks as "Salman".
    const bare = w.replace(/['’]s?$/, "").replace(/[^A-Za-z]/g, "");
    if (bare.length < 3 || !/^[A-Z]/.test(bare)) return;
    if (HEADLINE_STOPWORDS.has(bare.toLowerCase())) return;
    if (!hayNames.includes(norm(bare))) failures.push(`name not in the column: ${bare}`);
  });
  // A quotation is the one thing a reader takes as verbatim. A single quote
  // opens one only where no letter precedes it and closes one only where no
  // letter follows it, so two possessives ("Riyadh's … Arabia's") are not a quote.
  for (const m of text.matchAll(QUOTATION)) {
    const quoted = m[1] ?? m[2] ?? "";
    if (!hay.includes(norm(quoted))) failures.push(`quotation not in the column: "${quoted}"`);
  }
  return failures;
}

/** Pure. A headline in the paper's sentence case: the first word, acronyms,
 *  words with an inner capital, and every word the column itself capitalises
 *  mid-sentence (its names) keep their capitals; every other word goes lower
 *  case, hyphenated parts one by one. A headline already in sentence case (a
 *  capital on under half the words after the first) comes back unchanged.
 *  Title Case headlines were refused wholesale — validateHeadline reads each
 *  capitalised word as a name the column must carry (production, 2026-09-19:
 *  "Exposes", "Empty", "Shell"). */
export function sentenceCase(headline: string, column: string): string {
  const words = headline.split(" ");
  const rest = words.slice(1).filter((w) => /[A-Za-z]/.test(w));
  if (rest.filter((w) => /^["“‘(]?[A-Z]/.test(w)).length * 2 < rest.length) return headline;
  // A name is a word the column capitalises mid-sentence, or one it
  // capitalises only at a sentence start and never writes in lower case.
  const names = new Set<string>();
  const openers = new Set<string>();
  const lower = new Set<string>();
  const bare = (w: string): string => w.replace(/['’]s$/, "").replace(/[^A-Za-z]/g, "").toLowerCase();
  for (const line of column.split("\n")) {
    if (/^\s*#/.test(line)) continue;
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      sentence.split(/\s+/).forEach((w, i) => {
        for (const part of w.split("-")) {
          if (!/^["“‘(]?[A-Z]/.test(part)) lower.add(bare(part));
          else (i === 0 ? openers : names).add(bare(part));
        }
      });
    }
  }
  for (const w of openers) if (!lower.has(w)) names.add(w);
  const keep = (part: string): boolean =>
    !/^["“‘(]?[A-Z]/.test(part) || /^[^a-z]*[A-Z]{2,}[^a-z]*$/.test(part) || /[a-z][A-Z]/.test(part) || names.has(bare(part));
  return [
    words[0],
    ...words.slice(1).map((w) =>
      w
        .split("-")
        .map((part) => (keep(part) ? part : part.replace(/[A-Z]/, (c) => c.toLowerCase())))
        .join("-"),
    ),
  ].join(" ");
}

/** The first candidate that passes its check, logging each refusal; null
 *  when none holds. */
export function firstValid(
  candidates: readonly (string | null)[],
  check: (candidate: string) => string[],
  label: string,
  log: ((line: string) => void) | undefined,
): string | null {
  for (const candidate of candidates) {
    if (candidate === null || candidate.trim() === "") continue;
    const failures = check(candidate);
    if (failures.length === 0) return candidate;
    log?.(`news-desk: ${label} "${candidate}" refused — ${failures.join("; ")}`);
  }
  return null;
}

/** The dek's contract: one sentence under the headline, asserting nothing the
 *  column lacks and never naming the columnist. No length cap — the prompt
 *  asks for 20–35 words and nothing is cut (operator, 2026-09-19). */
export function validateDek(candidate: string, args: { body: string; sourceHeadline: readonly string[]; personaName: string }): string[] {
  const d = candidate.trim();
  const failures: string[] = [];
  const text = `${args.body} ${args.sourceHeadline.join(" ")}`;
  const hay = norm(text);
  if (d.split(/\s+/).length < 12) failures.push(`too short for a dek: ${d.split(/\s+/).length} words (floor 12)`);
  if (/\n/.test(d)) failures.push("more than one paragraph");
  if (stripFurniture(d) !== d) failures.push("opens with a label");
  if (args.personaName !== "" && norm(d).includes(norm(args.personaName))) failures.push("names the columnist");
  failures.push(...unsupportedClaims(d, hay, digitsOf(text), norm(text.replace(/['’-]/g, ""))));
  return failures;
}

/** The headline's contract (above). `personaName` is "" where no columnist signs the story. */
export function validateHeadline(
  candidate: string,
  args: { body: string; sourceHeadline: string | readonly string[]; personaName: string; maxChars: number },
): string[] {
  const failures: string[] = [];
  const h = candidate.trim();
  const sources = typeof args.sourceHeadline === "string" ? [args.sourceHeadline] : args.sourceHeadline;
  const sourceText = sources.join(" ");
  const hay = norm(`${args.body} ${sourceText}`);
  const hayDigits = digitsOf(`${args.body} ${sourceText}`);
  // Names are matched with apostrophes and hyphens removed on BOTH sides,
  // because a name token is compared letters-only. Without it "the
  // Commission's climbdown" normalises to "commission s" and "Mette-Marit"
  // to "mette marit", while the headline tokens reduce to "Commissions" and
  // "MetteMarits" — good headlines rejected for punctuation, each costing a
  // fallback to the wire headline. (The live desk did exactly this to
  // Mette-Marit on 2026-08-28.)
  const hayNames = norm(`${args.body} ${sourceText}`.replace(/['’-]/g, ""));

  if (h.length < 25) failures.push(`too short: ${h.length} chars (floor 25)`);
  if (h.length > args.maxChars) failures.push(`too long: ${h.length} chars (cap ${args.maxChars})`);
  // No English gate here on purpose. isEnglishHeadline exists to keep a
  // Spanish or Portuguese FEED headline off an English front page, and it
  // decides by counting function words — so it reads a punchy headline with
  // none ("Brussels blinked, Beijing collected winnings") as foreign. This
  // headline was written from an English column by an English-language
  // columnist, so the risk it guards cannot arise, and applying it here would
  // reject exactly the terse headlines worth having.
  if (stripFurniture(h) !== h) failures.push("opens with editorial furniture we have not earned");
  if (args.personaName !== "" && norm(h).includes(norm(args.personaName))) failures.push("names the columnist");
  failures.push(...unsupportedClaims(h, hay, hayDigits, hayNames));

  // If it merely echoes ANY wire headline, nothing was gained by writing it.
  const nh = norm(h);
  for (const s of sources) {
    const ns = norm(s);
    if (ns !== "" && (nh === ns || nh.includes(ns) || ns.includes(nh))) {
      failures.push("echoes the wire headline");
      break;
    }
  }

  // A headline has to say WHAT HAPPENED, not only what the columnist thinks of
  // it. Asked for "the column's argument", the model returns floating verdicts
  // — "Private power needs the state to manage systemic digital risk" — that
  // name nobody and could sit on any story (first live sample, 2026-08-28).
  // Requiring one of the column's own proper nouns is the mechanical form of
  // "a reader must be able to tell which story this is".
  const named = properNounsOf(args.body);
  const carries = h
    .split(/[^A-Za-z0-9'’-]+/)
    .some((w) => named.has(w.replace(/[^A-Za-z]/g, "").toLowerCase()));
  if (named.size > 0 && !carries) failures.push("names nobody and nothing from the column");

  if (/\.$/.test(h)) failures.push("ends in a full stop");

  return failures;
}

// English function words that appear in essentially every English headline vs
// markers of the languages the site: feeds actually supply (es/pt/fr/de/it/tr).
// "a"/"en"/"no" are deliberately in NEITHER set — they are words in both camps.
const ENGLISH_WORDS =
  /\b(the|of|to|in|on|for|as|at|by|with|from|after|amid|over|under|against|and|or|but|not|is|are|was|were|will|would|has|have|had|says|said|new|its|his|her|their|this|that|who|what|why|how|more|than|out|up|down|off|about|into)\b/gi;
const FOREIGN_WORDS =
  /\b(el|la|los|las|un|una|del|de|que|por|para|con|se|es|son|está|más|y|o|ao|da|do|dos|das|em|um|uma|não|são|le|les|des|du|au|aux|dans|est|et|une|der|die|das|und|ist|für|mit|von|zu|im|il|di|che|per|dei|della|nel|ve|bir|bu|için|ile)\b/gi;

/** Is this headline written in English?
 *
 *  Needed because the per-paper site: feeds supply stories whose every
 *  headline is Spanish or Portuguese, and six of them published verbatim as
 *  titles on an English-language front page (2026-08-14/16). The columnists
 *  write their COLUMNS in English regardless — only the title leaks.
 *
 *  ponytail: stopword counting, not language ID. A headline with no function
 *  words in either set reads as not-English, which can drop a rare
 *  all-proper-noun English headline — acceptable, because the gate sees every
 *  headline in the cluster, and a cluster with no survivor now falls back to
 *  translateHeadline rather than dropping the story. */
export function isEnglishHeadline(headline: string): boolean {
  // Non-Latin scripts are never English headlines.
  if (/[Ѐ-ӿ֐-׿؀-ۿ぀-ヿ一-鿿가-힯]/.test(headline)) {
    return false;
  }
  const english = (headline.match(ENGLISH_WORDS) ?? []).length;
  const foreign = (headline.match(FOREIGN_WORDS) ?? []).length;
  return english >= 1 && english > foreign;
}

/** Longest headline in the SERP limit, chosen from what real outlets printed.
 *
 *  This is the FALLBACK, not the title: the column writes its own headline and
 *  the Audit polishes it, and the desk falls back here when neither can be
 *  verified against the column. The rule below was written for a desk that
 *  retold the news; the desk now files signed op-eds, and printing someone
 *  else's headline over an original argument was both a duplicate-content
 *  signal and a misattribution. The property it protected — the title asserts
 *  nothing the reporting didn't — is now enforced by `validateHeadline`.
 *
 *  The desk never invents a headline — it prints the trending one verbatim, so
 *  the title matches what the sources actually said. But a story arrives with
 *  several real headlines (the lead outlet's plus every outlet in the coverage
 *  cluster), and taking the lead one unexamined put 592 of 1,111 titles past
 *  70 characters, where Google truncates them mid-phrase.
 *
 *  So: still verbatim, just chosen. Among headlines that fit, take the LONGEST
 *  — the most information that will actually be shown. If none fit, take the
 *  shortest of the rest and let it truncate as little as possible. Candidates
 *  that were themselves cut off by the feed ("…") are never titles.
 */
/** Another outlet's editorial furniture, which is a claim about THEIR product
 *  and false about ours: "Exclusive:" says we broke a story we did not,
 *  "Live updates:" and "Watch:"/"Photos:" promise a live page, a video or a
 *  gallery that this column is not (AdSense spam policy calls that misleading
 *  functionality), and a trailing "— Reuters" brands our page as theirs.
 *
 *  Deliberately NOT stripped: attributive qualifiers — "Report:", "Sources:",
 *  "Study:", "Poll:", "Official:". Those describe the CLAIM's provenance, and
 *  dropping one turns "Report: Iran enriched uranium" into an assertion the
 *  reporting never made. Format furniture goes; epistemics stay. */
const LEADING_FURNITURE =
  /^\s*(?:exclusive|breaking(?:\s+news)?|just\s+in|live(?:\s+updates?)?|updated?|developing|watch|video|photos?|in\s+pictures|listen|podcast|analysis|opinion|editorial|explainer|explained|first\s+on\s+\w+)\s*[:|—–-]\s*/i;
const TRAILING_OUTLET = /\s*[|—–-]\s*(?:reuters|ap|the\s+ap|afp|bbc(?:\s+news)?|cnn|cnbc|the\s+guardian|npr|axios|politico|the\s+hill)\s*$/i;

/** Strip borrowed furniture, repeatedly — feeds stack it ("Exclusive: Watch: …"). */
export function stripFurniture(headline: string): string {
  let h = headline.trim();
  for (let i = 0; i < 3 && LEADING_FURNITURE.test(h); i += 1) h = h.replace(LEADING_FURNITURE, "");
  return h.replace(TRAILING_OUTLET, "").trim();
}

export function pickHeadline(story: TrendingStory, maxChars: number): string | null {
  const candidates = [story.headline, ...story.coverage.map((c) => c.headline)]
    .map((h) => stripFurniture(h))
    // No length floor (operator, 2026-08-30) — a short real headline is still
    // a verbatim title; only feed-truncated candidates are never titles.
    .filter((h) => !/[…]|\.\.\.$/.test(h))
    // The paper prints in English, so the VERBATIM title must be an English
    // headline. A story whose entire cluster is non-English returns null and
    // the desk falls back to translateHeadline — a validated translation of
    // the whole cluster — before giving up on the story.
    .filter(isEnglishHeadline);
  if (candidates.length === 0) {
    const fallback = stripFurniture(story.headline);
    return isEnglishHeadline(fallback) ? fallback : null;
  }
  const fits = candidates.filter((h) => h.length <= maxChars);
  const pool = fits.length > 0 ? fits : candidates;
  // Ties broken alphabetically so the choice never depends on feed ordering.
  return [...pool].sort((a, b) =>
    fits.length > 0
      ? b.length - a.length || (a < b ? -1 : 1)
      : a.length - b.length || (a < b ? -1 : 1),
  )[0];
}

/** An English headline translated from a foreign-only cluster — the fallback
 *  `pickHeadline` cannot supply when no outlet wrote one in English.
 *
 *  Foreign-covered news is still news (operator, 2026-08-30): the desk used
 *  to drop a fully composed, audited column at this point — 578 drops in 14
 *  days of run logs. The WHOLE cluster goes into the prompt (every outlet's
 *  headline, every language — cross-language corroboration), and the output
 *  is held to the same standard as a composed headline: `validateHeadline`
 *  against the column, which is the paper's ground truth for names, numbers
 *  and spelling. A translation that asserts anything the column does not
 *  carry is revised once, then abandoned — null, and the caller skips the
 *  story, so nothing unvalidated ever prints. */
export async function translateHeadline(args: {
  llm: LlmClient;
  story: TrendingStory;
  body: string;
  personaName: string;
  maxChars: number;
  maxAttempts: number;
  log?: (line: string) => void;
}): Promise<string | null> {
  const wires = [
    ...new Set(
      [
        `${args.story.leadOutlet}: ${stripFurniture(args.story.headline)}`,
        ...args.story.coverage.map((c) => `${c.outlet}: ${stripFurniture(c.headline)}`),
      ].filter((l) => l.split(": ").slice(1).join(": ").length >= 10),
    ),
  ];
  const system = `You translate news headlines into English.\n\nRULES:\n${TRANSLATION_RULES}`;
  const messages: { role: "system" | "user" | "assistant"; content: string }[] = [
    { role: "system", content: system },
    {
      role: "user",
      content: `MAX CHARACTERS: ${args.maxChars}\n\nTHE WIRES:\n${wires.map((w, i) => `${i + 1}. ${w}`).join("\n")}\n\nTHE COLUMN:\n${args.body}`,
    },
  ];

  for (let attempt = 1; attempt <= args.maxAttempts; attempt += 1) {
    try {
      const out = await args.llm.completeStructured({
        messages,
        schema: z.object({ headline: z.string().min(20).max(160) }),
        schemaName: "wire_headline_translation",
        temperature: 0.3,
      });
      const candidate = sentenceCase(stripFurniture(out.headline), args.body);
      const failures = isEnglishHeadline(candidate)
        ? validateHeadline(candidate, {
            body: args.body,
            sourceHeadline: args.story.headline,
            personaName: args.personaName,
            maxChars: args.maxChars,
          })
        : ["not written in English"];
      if (failures.length === 0) return candidate;
      args.log?.(`news-desk: headline translation attempt ${attempt} rejected — ${failures.join("; ")}`);
      // Revise, don't regenerate — same shape as the column's contract retry.
      messages.push({ role: "assistant", content: out.headline });
      messages.push({
        role: "user",
        content: `That headline fails: ${failures.join("; ")}. Fix every point and write one headline.`,
      });
    } catch (err: unknown) {
      args.log?.(`news-desk: headline translation attempt ${attempt} failed: ${String(err)}`);
    }
  }
  return null;
}

/** The shipped coverage channel: Google News, US edition, last week. */
const defaultCoverage = (headline: string): Promise<Coverage[]> =>
  fetchCoverage({ headline, edition: GN_US, limit: 12 });

/** The shipped URL resolver: decode the coverage item's own Google News stub.
 *  Returns "" when it cannot, and the hunt falls back to a site: search. */
const defaultResolveUrl = (stub: string): Promise<string> =>
  resolveCoverageUrl({ stub, edition: GN_US });

export function createNewsDesk(opts: {
  llm: LlmClient;
  search: SearchClient;
  embedder?: Embedder;
  feeds: readonly OutletFeed[];
  /** The masthead the Voice Pick chooses from, per story (pickVoice). A
   *  roster of one writes every story without a pick. */
  roster: readonly PersonaProfile[];
  /** One take per story (operator, 2026-07-24): the persona's fused column
   *  (retell + take) IS the article, titled with the source-optimized trending
   *  headline verbatim (never model-invented). wordCap is the MAX ceiling; the
   *  actual per-story cap scales with evidence richness (evidenceWordCap). */
  authorVersions?: { wordCap: number };
  brand: BrandProfile;
  sink: Sink;
  /** Keyed SearXNG proxy for the google-images lead-photo fallback. Absent →
   *  source og:image only; a story with no usable source photo runs imageless. */
  imageSearch?: ImageSearchConfig;
  knobs: NewsDeskKnobs;
  /** Who is covering a story, for the source hunt. Defaults to Google News
   *  (sources/google-news.ts fetchCoverage). Injected in checks, and the seam
   *  for swapping in another vetted-publisher index later. */
  coverageImpl?: (headline: string) => Promise<Coverage[]>;
  /** Turn a coverage item's Google News stub into the publisher's URL.
   *  Defaults to `resolveCoverageUrl`. Returning "" is normal and means "fall
   *  back to the site: search" — it must never throw. Injected in checks. */
  resolveUrlImpl?: (stub: string) => Promise<string>;
  coveredTopics?: () => Promise<CoveredTopic[]>;
  /** Called when a trending story matches one the paper has already run.
   *
   *  Nearly a third of all runs used to end here having thrown the whole cycle
   *  away — the desk found a live story, recognised it, and discarded the
   *  work. A story that keeps trending after publication is the definition of
   *  developing, so the host is handed the match (which article, and what the
   *  cluster is saying NOW) and can file an update against it.
   *
   *  Best-effort and non-blocking by contract: the desk logs a failure and
   *  carries on to the next story, exactly as it did when it only skipped. */
  onCovered?: (developing: {
    headline: string;
    slug: string;
    coveredTitle: string;
    score: number;
    coverage: readonly { headline: string; outlet: string }[];
  }) => Promise<void>;
  /** Historical parallels recent columns already ran (a host draws them from
   *  its last N published articles). A proposed candidate whose event names
   *  ANY entry (namesEvent — typography-, case-, and leading-article-
   *  insensitive; never raw includes) is skipped BEFORE encyclopedia
   *  verification, so a just-used parallel is never repeated and never costs
   *  a fetch. Absent/empty → today's behavior, prompts byte-identical. */
  recentParallels?: readonly string[];
  /** URLs of images already used by published articles — the desk skips a
   *  source photo that matches so related stories don't share an image. */
  usedImages?: () => Promise<readonly string[]>;
  blockedHosts?: readonly string[]; // default DEFAULT_BLOCKED_HOSTS
  /** Optional DataGod instance — when present, 0-2 primary-data plays run per
   *  story (see DATA_PLAYS) and their figures join the evidence as
   *  authoritative first-party data. Absent → no behavior change. */
  datagod?: DatagodClient;
  dataPlays?: readonly DataPlay[]; // default DATA_PLAYS
  log?: (line: string) => void;
  recordArtifact?: (label: string, content: string) => void;
  // test seams (defaults are the real implementations):
  trendingImpl?: () => Promise<TrendingStory[]>;
  indexImpl?: () => Promise<OutletItem[]>;
  internalsFactory?: typeof createDefaultInternals;
  parallelFetchImpl?: typeof fetch;
  leadImageFetchImpl?: typeof fetch;
}): { run(): Promise<GeneratedPost> } {
  const { search, feeds, brand, sink, knobs, log, recordArtifact } = opts;
  const blockedHosts = opts.blockedHosts ?? DEFAULT_BLOCKED_HOSTS;

  return {
    async run(): Promise<GeneratedPost> {
      const stack = createResearchStack({ search });
      const facade = stack.asSearchClient();
      const scrape = facade.scrape;
      if (scrape === undefined) {
        throw new Error("news-desk: search client has no scrape() port — full-page evidence scraping is required");
      }
      const matcher = createHeadlineMatcher(opts.embedder === undefined ? {} : { embedder: opts.embedder });
      const fetchTrending =
        opts.trendingImpl ?? ((): Promise<TrendingStory[]> => fetchTrendingStories({ edition: GN_US, limit: knobs.trendingLimit }));
      const buildIndex =
        opts.indexImpl ??
        // concurrency 8: the feed list went from 10 papers to 65 (2026-08-16),
        // and at 4 a cold index build serialised into ~17 rounds of waiting.
        ((): Promise<OutletItem[]> => createNewswire({ feeds, concurrency: 8, timeoutMs: 15_000, log }).buildIndex());

      const stories = await fetchTrending();
      // Google News hands over no article URL: the item <link> is a JS stub and
      // <source url> is the publisher's home page, so real URLs only exist
      // after resolution. Everything the feed DOES carry is recorded here.
      recordArtifact?.(
        "trending",
        [
          "Google News gives no article URLs at this stage (its item links are JS stubs).",
          "The publisher home page below is from <source url>; real article URLs are resolved",
          "against the outlet indexes and recorded in the resolution artifacts.",
          "",
          ...stories.map((s) =>
            [
              `${s.rank}. ${s.headline}`,
              `   lead: ${s.leadOutlet}${s.sourceUrl === undefined || s.sourceUrl === "" ? "" : ` — ${s.sourceUrl}`}`,
              `   covering: ${s.coverage.length}`,
              ...s.coverage.map((c) => `     · ${c.outlet}: ${c.headline}`),
            ].join("\n"),
          ),
        ].join("\n"),
      );
      const index = await buildIndex();
      const indexTitles = index.map((i) => i.title);
      const now = Date.now();
      const recentLedger = recentCovered((await opts.coveredTopics?.()) ?? [], now, knobs.coveredWindowMs);

      for (const story of stories) {
        // Covered-story skip: the model, against the last 72h of titles, not
        // a cosine threshold. SAME → developing queue; FOLLOWUP → write, unless
        // the column it follows is inside the cooldown, then developing too;
        // NEW → write.
        const judgement = await judgeCovered({
          llm: opts.llm,
          headline: story.headline,
          reports: story.coverage.map((c) => c.headline),
          recent: recentLedger,
          now,
          ...(log === undefined ? {} : { log }),
        });
        if (judgement.kind === "blocked") continue;
        if (
          judgement.kind === "same" ||
          (judgement.kind === "followup" && withinCooldown(judgement.topic, now, knobs.followupCooldownMs))
        ) {
          const hitSlug = judgement.topic.slug ?? "";
          log?.(
            judgement.kind === "same"
              ? `news-desk: "${story.headline}" already covered ("${judgement.topic.title}") — still trending, filing as developing`
              : `news-desk: "${story.headline}" follows "${judgement.topic.title}", which ran under ${knobs.followupCooldownMs / 3_600_000}h ago — filing as developing, not a new column`,
          );
          if (opts.onCovered !== undefined && hitSlug !== "") {
            try {
              await opts.onCovered({
                headline: story.headline,
                slug: hitSlug,
                coveredTitle: judgement.topic.title,
                score: 1,
                coverage: story.coverage,
              });
            } catch (err: unknown) {
              // Never fatal: a story the desk cannot follow up is still a
              // story it has already published.
              log?.(`news-desk: onCovered failed (continuing): ${String(err)}`);
            }
          }
          continue;
        }
        if (judgement.kind === "followup") {
          log?.(
            `news-desk: "${story.headline}" follows "${judgement.topic.title}" — writing as a new column`,
          );
        }

        // Resolution: GN headlines never carry real URLs — match every probe
        // (lead + coverage headlines) against ALL outlet indexes, keep the
        // best hit per outlet, drop blocked hosts, rank by score, cap pages.
        const probes = [story.headline, ...story.coverage.map((c) => c.headline)];
        // Google's own cluster first (operator, 2026-09-19): the lead outlet's
        // article and every other outlet Google News shows for the story, their
        // links decoded to the publishers' URLs, lead first, one page per host.
        // A blocked (paywalled) or deny-tier host is skipped: the lead stays the
        // story's lead while the other sources carry the text.
        const clustered: { item: OutletItem; score: number }[] = [];
        for (const c of [{ outlet: story.leadOutlet, headline: story.headline, link: story.link }, ...story.coverage]) {
          if (clustered.length >= knobs.pagesMax) break;
          if (c.link === undefined || c.link === "") continue;
          const url = await (opts.resolveUrlImpl ?? defaultResolveUrl)(c.link);
          if (url === "") continue;
          const host = hostOf(url);
          if (clustered.some(({ item }) => hostOf(item.url) === host)) continue;
          if (isBlockedHost(host, blockedHosts)) {
            log?.(`news-desk: ${c.outlet} (${url}) — blocked host, not scraped; the story's other sources carry it`);
            continue;
          }
          if (provenanceOf(host) === "deny") {
            log?.(`news-desk: dropped ${c.outlet} (${url}) — deny-tier provenance`);
            continue;
          }
          clustered.push({ item: { outlet: c.outlet, region: "", title: c.headline, url }, score: 1 });
        }
        const clusterHosts = new Set(clustered.map(({ item }) => hostOf(item.url)));
        const hits = await matcher.matchAny(probes, indexTitles, knobs.matchThreshold);
        const bestByOutlet = new Map<string, { item: OutletItem; score: number }>();
        for (const hit of hits) {
          const item = index[hit.index];
          const prev = bestByOutlet.get(item.outlet);
          if (prev === undefined || hit.score > prev.score) bestByOutlet.set(item.outlet, { item, score: hit.score });
        }
        const fromIndex = [...bestByOutlet.values()].filter(({ item }) => {
          const host = hostOf(item.url);
          if (clusterHosts.has(host)) return false;
          const blocked = isBlockedHost(host, blockedHosts);
          if (blocked) log?.(`news-desk: dropped ${item.outlet} (${item.url}) — blocked host`);
          // Feeds are curated, but a feed can still link out to a deny-tier
          // host inside its cluster; the tier applies at every door.
          const denied = provenanceOf(host) === "deny";
          if (denied) log?.(`news-desk: dropped ${item.outlet} (${item.url}) — deny-tier provenance`);
          return !blocked && !denied;
        });
        // The cluster's pages lead (score 1 sorts them first); the index adds the rest.
        const unblocked = [...clustered, ...fromIndex];
        // Source hunt (operator, 2026-07-25: "make sure we write news for every
        // trending news"): the outlet index is ten shallow RSS windows, so real
        // stories often match 0-2 of them — 61% of all rejections. When the
        // index comes up short, ask the search backend for the story's other
        // coverage and admit pages from hosts we don't already hold. Hunted
        // pages face the same blocklist here and the same content floors
        // downstream; index sources keep priority in the page cap.
        const hunted: { item: OutletItem; score: number }[] = [];
        if (unblocked.length < knobs.minSources) {
          try {
            // ── Discovery: Google News, not an open web search ──────────────
            // GN only indexes publishers admitted to its news index, so its
            // coverage cluster is a vetted outlet list by construction. The old
            // hunt asked a web search engine and admitted whatever hosts came
            // back — that is how a WordPress site calling itself "Telegraph
            // Online" got cited (operator, 2026-08-16). GN item links are JS
            // stubs, so what we take is the HOST and that outlet's own
            // HEADLINE; the URL is resolved below.
            const coverage = await (opts.coverageImpl ?? defaultCoverage)(story.headline);
            // An empty host is a cluster sibling (no <source url> on the <li>).
            // provenanceOf("") is deny, which would drop the whole cluster;
            // the host is judged after the stub decodes, same door as below.
            const fresh = coverage.filter((c) => {
              if (c.host === "") return c.stub !== "";
              return provenanceOf(c.host) !== "deny" && !isBlockedHost(c.host, blockedHosts);
            });

            // Pass 1 — free: the outlets' own headlines are extra probes into
            // the index we already hold. Most clusters resolve here with no
            // search call at all.
            const held = new Set(unblocked.map(({ item }) => hostOf(item.url)));
            const extraHits = await matcher.matchAny(
              fresh.map((c) => c.headline),
              indexTitles,
              knobs.matchThreshold,
            );
            for (const hit of extraHits) {
              if (unblocked.length + hunted.length >= knobs.pagesMax) break;
              const item = index[hit.index];
              const host = hostOf(item.url);
              if (held.has(host) || isBlockedHost(host, blockedHosts)) continue;
              if (provenanceOf(host) === "deny") continue;
              held.add(host);
              hunted.push({ item, score: hit.score });
            }

            // Pass 2 — ask Google News for the URL it already has. Each
            // coverage item carries a stub link to the very article whose
            // headline we just read; decoding it returns the publisher URL
            // directly, with no third party asked to find a page we have
            // already been told exists. This is the primary resolver: on
            // 2026-09-03 it returned 12/12 back to back while every search
            // query was being met with an anti-bot page.
            //
            // The decode NEVER widens admissibility. When Google News named
            // the host (`<source url>`), a decoded URL that lands anywhere
            // else is discarded. A cluster sibling has no host yet — the
            // decoded URL's host is then judged by the same deny/block doors.
            for (const c of fresh) {
              if (unblocked.length + hunted.length >= knobs.minSources) break;
              if (unblocked.length + hunted.length >= knobs.pagesMax) break;
              if (c.stub === "") continue;
              if (c.host !== "" && held.has(c.host)) continue;
              const url = await (opts.resolveUrlImpl ?? defaultResolveUrl)(c.stub);
              if (url === "") continue;
              const host = hostOf(url);
              if (c.host !== "" && !host.endsWith(c.host)) continue;
              if (held.has(host) || isBlockedHost(host, blockedHosts) || provenanceOf(host) === "deny") continue;
              held.add(host);
              if (c.host !== "") held.add(c.host);
              hunted.push({ item: { outlet: c.outlet === "" ? host : c.outlet, region: "", title: c.headline, url }, score: 0 });
            }

            // Pass 3 — FALLBACK for coverage the decode could not resolve.
            // Web search is a URL-LOCATOR inside one named host here, never a
            // discoverer of hosts: the query is site-restricted and any result
            // off that host is discarded.
            //
            // BUDGETED, because the first version was not: it searched every
            // outlet in the cluster, so a twelve-outlet story cost twelve
            // search calls — and when the backend degraded and each returned
            // nothing, the loop hammered it hardest at exactly the wrong
            // moment and resolved zero (live, 2026-08-17). Now it stops as
            // soon as it has enough, and gives up early when the backend is
            // plainly not answering.
            //
            // The budget is 6, not 4, because the floor is 3 and a miss is
            // ordinary: Google News names 7–11 admissible outlets for a story
            // and not all of them are findable by a `site:` query. 4 left no
            // room for two misses (live, 2026-09-03: 10 outlets named, index
            // gave 2/3, hunt stopped one source short). Pacing, not a small
            // budget, is what keeps this gentle now — the SearchClient spaces
            // consecutive searches (`createPacer`), so a bigger budget costs
            // wall-clock, not goodwill with the backend. Since Pass 2 resolves
            // most clusters without a search at all, the budget is now rarely
            // reached — it bounds the tail, it is not the normal path.
            const SEARCH_BUDGET = 6;
            const EMPTY_STREAK_LIMIT = 3;
            let spent = 0;
            let emptyStreak = 0;
            for (const c of fresh) {
              if (unblocked.length + hunted.length >= knobs.minSources) break;
              if (unblocked.length + hunted.length >= knobs.pagesMax) break;
              if (spent >= SEARCH_BUDGET) {
                log?.(`news-desk: hunt hit its ${SEARCH_BUDGET}-search budget for "${story.headline}"`);
                break;
              }
              if (emptyStreak >= EMPTY_STREAK_LIMIT) {
                log?.(`news-desk: hunt stopping — ${emptyStreak} site searches in a row returned nothing (backend degraded?)`);
                break;
              }
              if (c.host === "" || held.has(c.host)) continue;
              spent += 1;
              const found = await search.search(`site:${c.host} ${c.headline}`, { limit: 10 });
              const onHost = found.find(
                (r) => r.url.startsWith("http") && hostOf(r.url).endsWith(c.host),
              );
              if (onHost === undefined) {
                emptyStreak += 1;
                continue;
              }
              emptyStreak = 0;
              held.add(c.host);
              hunted.push({
                item: { outlet: c.outlet, region: "", title: c.headline, url: onHost.url },
                score: 0,
              });
            }
            // Wide fallback: the backend has been answering `site:` queries with
            // off-host pages (measured 2026-09-02: 1 on-host result in 14
            // searches, all day), so one plain headline search is asked for
            // ten results and any that land on an admissible, still-unheld
            // coverage outlet count — the story is the filter, not the operator.
            if (unblocked.length + hunted.length < knobs.minSources && fresh.length > 0) {
              const wide = await search.search(story.headline, { limit: 10 });
              for (const r of wide) {
                if (unblocked.length + hunted.length >= knobs.pagesMax) break;
                if (!r.url.startsWith("http")) continue;
                const host = hostOf(r.url);
                const outlet = fresh.find((c) => c.host !== "" && !held.has(c.host) && host.endsWith(c.host));
                if (outlet === undefined) continue;
                held.add(outlet.host);
                hunted.push({ item: { outlet: outlet.outlet, region: "", title: r.title || outlet.headline, url: r.url }, score: 0 });
              }
            }
            log?.(
              `news-desk: "${story.headline}" index gave ${unblocked.length}/${knobs.minSources} — GN coverage named ${coverage.length} outlet(s) (${fresh.length} admissible), resolved ${hunted.length}`,
            );
          } catch (err: unknown) {
            log?.(`news-desk: source hunt failed (best-effort, continuing with the index alone): ${String(err)}`);
          }
        }
        const resolved = [...unblocked.sort((a, b) => b.score - a.score), ...hunted].slice(0, knobs.pagesMax);
        recordArtifact?.(
          `resolution: ${story.headline}`,
          resolved.length === 0
            ? "(no outlet index hit survived)"
            : resolved.map(({ item, score }) => `${item.outlet} [${score.toFixed(2)}]: ${item.title} — ${item.url}`).join("\n"),
        );
        if (resolved.length < knobs.minSources) {
          log?.(
            `news-desk: "${story.headline}" resolved only ${resolved.length}/${knobs.minSources} scrapable sources — next story`,
          );
          continue;
        }

        // Full scrape through the hardened facade (memoized + gated); scrape
        // failures and teaser/paywall stubs drop the outlet, floor named.
        const pages: { outlet: string; title: string; url: string; content: string }[] = [];
        for (const { item } of resolved) {
          let content: string;
          try {
            content = withoutLinks(await scrape(item.url));
          } catch (err: unknown) {
            log?.(`news-desk: dropped ${item.outlet} (${item.url}) — scrape failed: ${String(err)}`);
            recordArtifact?.(`scrape: ${item.outlet}`, `${item.url}\nDROPPED — scrape failed: ${String(err)}`);
            continue;
          }
          const underFloor = (text: string): boolean => {
            if (!isTeaserContent(text, knobs.minContentChars)) return false;
            log?.(
              `news-desk: dropped ${item.outlet} (${item.url}) — content-quality floor (teaser/paywall marker or under ${knobs.minContentChars} chars; got ${text.length})`,
            );
            recordArtifact?.(`scrape: ${item.outlet}`, `${item.url}\nDROPPED — content-quality floor (${text.length} chars)`);
            return true;
          };
          if (underFloor(content)) continue;
          let cleaned: CleanedPage;
          try {
            cleaned = await cleanPage({
              llm: opts.llm,
              page: { url: item.url, title: item.title, source: item.outlet, markdown: content },
            });
          } catch (err: unknown) {
            log?.(`news-desk: dropped ${item.outlet} (${item.url}) — clean failed: ${String(err)}`);
            recordArtifact?.(`scrape: ${item.outlet}`, `${item.url}\nDROPPED — clean failed: ${String(err)}`);
            continue;
          }
          if (!cleaned.isArticle) {
            log?.(`news-desk: dropped ${item.outlet} (${item.url}) — no article on the page`);
            recordArtifact?.(`scrape: ${item.outlet}`, `${item.url}\nDROPPED — no article on the page`);
            continue;
          }
          if (underFloor(cleaned.text)) continue;
          // Artifact carries the scraped text itself (capped), not just a
          // length marker — provenance a reader can actually inspect.
          recordArtifact?.(`scrape: ${item.outlet}`, `${item.url}\n${cleaned.text.length} chars\n${cleaned.text.slice(0, 20_000)}`);
          pages.push({ outlet: item.outlet, title: item.title, url: item.url, content: cleaned.text });
        }
        if (pages.length < knobs.minSources) {
          log?.(
            `news-desk: "${story.headline}" kept ${pages.length}/${knobs.minSources} sources after the scrape floors — next story`,
          );
          continue;
        }

        // The Voice Pick (operator, 2026-09-19): the story will be written, so
        // the desk chooses who writes it, and every model call from here to
        // print carries that columnist's voice and rules.
        const voice = await pickVoice({
          llm: opts.llm,
          roster: opts.roster,
          headlines: [story.headline, ...story.coverage.map((c) => c.headline)],
          log,
        });
        recordArtifact?.("voice", voice.name);
        const llm = withVoice(opts.llm, voice);

        // Per-outlet chunked evidence extraction; outlets whose every chunk
        // replied NONE drop (they carried nothing about THIS story).
        const contributing: { outlet: string; title: string; url: string; block: string }[] = [];
        for (const page of pages) {
          const parts = await extractEvidence({
            llm,
            topic: story.headline,
            page: { url: page.url, title: page.title, content: page.content },
            chunkChars: knobs.chunkChars,
            maxChunksPerPage: knobs.maxChunksPerPage,
            log,
          });
          if (parts.length === 0) {
            log?.(`news-desk: dropped ${page.outlet} (${page.url}) — no relevant evidence (every chunk NONE)`);
            continue;
          }
          contributing.push({
            outlet: page.outlet,
            title: page.title,
            url: page.url,
            block: `SOURCE ${page.outlet} — ${page.title} (${page.url}):\n${parts.join("\n")}`,
          });
        }
        if (contributing.length < knobs.minSources) {
          log?.(
            `news-desk: "${story.headline}" kept ${contributing.length}/${knobs.minSources} sources after evidence extraction — next story`,
          );
          continue;
        }
        let evidence = contributing.map((c) => c.block).join("\n\n");
        let chartMarkdown = "";
        // Primary data (DataGod): selected per story from the plays menu,
        // best-effort, appended as authoritative first-party evidence.
        if (opts.datagod !== undefined) {
          const primary = await gatherPrimaryData({
            llm,
            datagod: opts.datagod,
            plays: opts.dataPlays ?? DATA_PLAYS,
            storyHeadline: story.headline,
            evidence,
            ...(opts.log === undefined ? {} : { log: opts.log }),
            ...(recordArtifact === undefined ? {} : { recordArtifact }),
          });
          if (primary.block !== "") evidence = `${evidence}\n\n${primary.block}`;
          chartMarkdown = primary.chartMarkdown;
        }
        recordArtifact?.(
          "evidence",
          `${contributing.map((c) => c.outlet).join(", ")} — ${evidence.length} chars\n${contributing.map((c) => `${c.outlet}: ${c.url}`).join("\n")}`,
        );

        // The retell: EngineInternals over the ONE shared evidence corpus —
        // gatherResearch returns it for every section of the fixed plan.
        const internals = (opts.internalsFactory ?? createDefaultInternals)({
          llm,
          search: facade,
          brand,
          source: {
            async gatherSignal() {
              return { items: [] };
            },
          },
          research: stack,
          gatherResearch: async () => ({ block: evidence }),
          knobs: { sectionSnippets: 0, sectionConcurrency: 1 },
        });

        // Parallels (operator, 2026-07-26: "there are always parallels — every
        // news has a point of view"): a research TOURNAMENT, not a floor.
        // Propose → recent-use filter → research EVERY candidate (the
        // encyclopedia record + live web coverage) → one judge call scores
        // mechanism-level fit on the researched evidence → the best verified
        // candidate runs, and its judged mechanism feeds the column.
        // parallelMinScore no longer gates publication; a weak first field
        // triggers ONE broader re-propose, then the best available wins. The
        // no-parallel phrase survives only as a loudly-logged emergency when
        // not one candidate across both rounds verifies against the record.
        const recent = opts.recentParallels ?? [];
        const dropRecent = (cs: ParallelCandidate[]): ParallelCandidate[] =>
          cs.filter((c) => {
            const used = recent.find((r) => namesEvent(c.event, r));
            if (used === undefined) return true;
            log?.(`parallels: skipped "${c.event}" — just used ("${used}")`);
            return false;
          });
        const researchField = async (
          cs: ParallelCandidate[],
          cap: number,
        ): Promise<{ v: VerifiedParallel; webNotes: string }[]> => {
          const out: { v: VerifiedParallel; webNotes: string }[] = [];
          for (const c of cs.slice(0, cap)) {
            try {
              const v = await verifyParallel({
                candidate: c,
                ...(opts.parallelFetchImpl === undefined ? {} : { fetchImpl: opts.parallelFetchImpl }),
              });
              if (v === null || v.extract.trim() === "") {
                log?.(`parallels: "${c.event}" has no verifiable record — dropped`);
                continue;
              }
              let webNotes = "";
              try {
                const hits = await search.search(`${v.event} history mechanism significance`, { limit: 3 });
                webNotes = hits.map((h) => `${h.title}: ${h.snippet}`).join("\n");
              } catch (err: unknown) {
                log?.(`parallels: web research failed for "${v.event}" (record alone will serve): ${String(err)}`);
              }
              out.push({ v, webNotes });
            } catch (err: unknown) {
              log?.(`parallels: research failed for "${c.event}" — dropped: ${String(err)}`);
            }
          }
          return out;
        };
        const JudgeSchema = z.object({
          scores: z.array(
            z.object({ event: z.string(), score: z.number().min(0).max(100), mechanism: z.string().min(12) }),
          ),
        });
        const judgeField = async (
          field: { v: VerifiedParallel; webNotes: string }[],
        ): Promise<{ v: VerifiedParallel; score: number } | null> => {
          if (field.length === 0) return null;
          if (field.length === 1) return { v: field[0].v, score: 100 * field[0].v.score };
          try {
            const judged = await llm.completeStructured({
              messages: [
                { role: "system", content: `You judge historical precedents for a news story.\n\nRULES:\n${PRECEDENT_RULING_RULES}` },
                {
                  role: "user",
                  content: `STORY:\n${story.headline}\n${evidence}\n\nCANDIDATES:\n${field
                    .map(
                      (f, i) =>
                        `${i + 1}. ${f.v.event} (${f.v.era})\nRECORD: ${f.v.extract}\nWEB: ${f.webNotes || "(none)"}`,
                    )
                    .join("\n\n")}`,
                },
              ],
              schema: JudgeSchema,
              schemaName: "parallel_judge",
              temperature: 0.2,
            });
            let best: { v: VerifiedParallel; score: number; mechanism: string } | null = null;
            for (const sc of judged.scores) {
              const hit = field.find((f) => namesEvent(sc.event, f.v.event) || namesEvent(f.v.event, sc.event));
              if (hit === undefined) continue;
              if (best === null || sc.score > best.score) best = { v: hit.v, score: sc.score, mechanism: sc.mechanism };
            }
            if (best === null) return { v: field[0].v, score: 100 * field[0].v.score };
            // The judged mechanism IS the refined similarity the column argues.
            return { v: { ...best.v, claimedSimilarity: best.mechanism }, score: best.score };
          } catch (err: unknown) {
            log?.(`parallels: judge failed (falling back to record score): ${String(err)}`);
            const byScore = [...field].sort((a, b) => b.v.score - a.v.score);
            return { v: byScore[0].v, score: 100 * byScore[0].v.score };
          }
        };
        const candidates = await proposeParallels({
          llm,
          storySummary: `${story.headline}\n${evidence}`,
          count: knobs.parallelCount,
        });
        let field = await researchField(dropRecent(candidates), knobs.parallelCount);
        let judgedBest = await judgeField(field);
        if (judgedBest === null || judgedBest.score < knobs.parallelMinScore * 100) {
          log?.(
            `parallels: first field ${judgedBest === null ? "empty" : `peaked at ${judgedBest.score.toFixed(0)}`} — one broader re-propose`,
          );
          const retryCandidates = await proposeParallels({
            llm,
            storySummary: `${story.headline}\n${evidence}`,
            count: knobs.parallelCount,
            rejected: candidates.map((c) => c.event),
          });
          const field2 = await researchField(dropRecent(retryCandidates), knobs.parallelCount);
          field = [...field, ...field2];
          const rejudged = await judgeField(field);
          if (rejudged !== null && (judgedBest === null || rejudged.score >= judgedBest.score)) judgedBest = rejudged;
        }
        const parallel: VerifiedParallel | null = judgedBest === null ? null : judgedBest.v;
        if (parallel === null)
          log?.("parallels: EMERGENCY no-parallel — not one candidate verified across two research rounds");
        recordArtifact?.(
          "parallels",
          [
            ...candidates.map((c) => `candidate: ${c.event} (${c.era}) — ${c.claimedSimilarity}`),
            parallel === null
              ? "selected: EMERGENCY — nothing verified across two rounds"
              : `selected: ${parallel.event} → ${parallel.wikipediaUrl} (judged ${judgedBest === null ? "n/a" : judgedBest.score.toFixed(0)}/100) — ${parallel.claimedSimilarity}`,
          ].join("\n"),
        );

        // Recent echoes (operator, 2026-08-30: "pepper 5-10 sentences …
        // comparisons to events, people, relationships or what the person
        // did, up to 20 years in the past — research the news for those
        // connections"): a SECOND field, proposed inside a twenty-year window
        // and verified against the record exactly like the central parallel —
        // the desk never seasons a column with unchecked memory. No judge
        // tournament: echoes don't compete for the spine, every verified
        // survivor rides along and the column threads in the ones that serve.
        // None verifying is normal, never an error.
        let echoes: VerifiedParallel[] = [];
        if (knobs.echoCount > 0) {
          try {
            const echoCandidates = await proposeParallels({
              llm,
              storySummary: `${story.headline}\n${evidence}`,
              count: knobs.echoCount,
              windowYears: 20,
            });
            const echoField = await researchField(
              dropRecent(echoCandidates).filter(
                (c) => parallel === null || !namesEvent(c.event, parallel.event),
              ),
              knobs.echoCount,
            );
            echoes = echoField.map((f) => f.v);
          } catch (err: unknown) {
            log?.(`echoes: research failed (column runs without them): ${String(err)}`);
          }
          recordArtifact?.(
            "echoes",
            echoes.length === 0
              ? "none verified"
              : echoes.map((e) => `${e.event} (${e.era}) → ${e.wikipediaUrl} — ${e.claimedSimilarity}`).join("\n"),
          );
        }

        const outletNames = contributing.map((c) => c.outlet);
        // Structured, not a "## Sources" chapter in the body. The site renders
        // this field for readers, for crawlers that never run JS, and as
        // schema.org `citation`; prose reaches only the first of the three.
        const sources = contributing.map((c) => ({
          title: `${c.outlet}: ${c.title}`,
          url: c.url,
        }));

        // Author-versions format: one complete fused column per columnist,
        // each its own post — same title (the trending headline verbatim),
        // slug suffixed with the author, byline the persona. The audit stays
        // informational and runs per version.
        {
          // Story tags (operator, 2026-07-23): one schema-constrained call per
          // story, shared by all versions. Best-effort like the audit — a tag
          // failure logs loudly and never blocks the run.
          //
          // TAGS ARE TOPIC PHRASES FIRST, THEN NAMES (operator, 2026-09-13:
          // "topic phrases that name the story"; 2026-09-11: "tag should be a
          // concrete googleble story/topic"). A phrase like "iran war midterm
          // elections" names the story for the tag page and is the query the
          // footage search runs; the names carry the channel lookup. The
          // field is read by seven consumers — tag pages, footage search, the
          // press-channel lookup, NASA and Archive search, YouTube tags,
          // TikTok hashtags — and a category satisfies exactly one of them
          // while actively misleading the rest. The old prompt ASKED for "the
          // subject area" and "the country or region", and got what it asked
          // for: a 9/11 health story tagged "new york city" searched footage
          // libraries for generic Manhattan b-roll, and a story about campus
          // polarization tagged "universities" resolved through Wikidata to the
          // Lunar and Planetary Institute and filed it as a footage source.
          //
          // The site side now refuses categories anyway (isConcreteTerm in
          // lorien-times scripts/video/footage.mjs), but refusing downstream
          // only means the story has fewer usable tags. Generating the right
          // thing is the fix; the refusal is the belt.
          let tags: readonly string[] = [];
          let section = "";
          try {
            const tagged = await tagStory({ llm, headline: story.headline, evidence });
            tags = tagged.tags;
            section = tagged.section;
            recordArtifact?.("tags", `${section} — ${tags.join(", ")}`);
          } catch (err: unknown) {
            log?.(`news-desk: story tagging failed (best-effort, continuing untagged): ${String(err)}`);
          }

          // Lead image (operator, 2026-07-23): ONE per story, shared by all
          // versions — the outlet's own og:image, else Google Images through
          // the keyed SearXNG proxy (operator, 2026-07-24: "just use searxng
          // google images - not Openverse").
          // Best-effort like tags: a failure logs and leaves the story imageless.
          let lead: LeadImage | null = null;
          try {
            const usedImages = new Set((await opts.usedImages?.()) ?? []);
            lead = await pickLeadImage({
              sourceUrls: contributing.map((c) => c.url),
              query: `${story.headline} ${tags.slice(0, 3).join(" ")}`.trim(),
              usedImages,
              ...(opts.imageSearch === undefined ? {} : { imageSearch: opts.imageSearch }),
              ...(opts.leadImageFetchImpl === undefined ? {} : { fetchImpl: opts.leadImageFetchImpl }),
            });
            recordArtifact?.("lead-image", lead === null ? "(none found)" : `${lead.source}: ${lead.url}\n${lead.credit}`);
          } catch (err: unknown) {
            log?.(`news-desk: lead-image lookup failed (best-effort, continuing imageless): ${String(err)}`);
          }

          // The people dossier — best-effort, like the lead image: a stage that
          // fails must not cost the article. Every call reads the source
          // articles whole, never the evidence bullets (operator, 2026-09-18),
          // and the research reads documents in full (./dossier-research).
          let dossierText = "";
          try {
            const storyText = sourceArticles(pages.filter((pg) => contributing.some((c) => c.url === pg.url)));
            const principals = await namePrincipals({ llm, headline: story.headline, storyText, model: DOSSIER_MODEL });
            recordArtifact?.("principals", JSON.stringify(principals, null, 2));
            const entries = await researchPrincipals({
              llm,
              principals,
              headline: story.headline,
              storyText,
              ...(opts.datagod === undefined ? {} : { datagod: opts.datagod }),
              log,
            });
            for (const e of entries) recordArtifact?.(`research: ${e.name}`, JSON.stringify(e.detail, null, 2));
            const connections = await findConnections({ llm, storyText, dossier: entries, model: DOSSIER_MODEL });
            const hypotheses = await projectHypotheses({ llm, storyText, dossier: entries, connections, model: DOSSIER_MODEL });
            recordArtifact?.("dossier", JSON.stringify({ principals: entries.map(({ detail, ...e }) => e), connections, hypotheses }, null, 2));
            dossierText = dossierRecord({ dossier: entries, connections, hypotheses });
            const docsRead = entries.reduce((n, e) => n + (e.detail?.documents.length ?? 0), 0);
            log?.(`news-desk: dossier — ${entries.length} principals, ${docsRead} documents read in full, ${connections.length} connections, ${hypotheses.length} hypotheses`);
          } catch (err: unknown) {
            log?.(`news-desk: dossier failed (best-effort, the column runs without it): ${String(err)}`);
          }

          const columnist = voice;
          const authorWordCap = evidenceWordCap(contributing.length, evidence.length, opts.authorVersions?.wordCap ?? 1100);
          // Every headline the cluster printed (operator, 2026-08-30: "feed all
          // headlines from qualified sources"): the column's headline may not
          // reuse one, and the checks refuse an echo of any.
          const wires = [
            ...new Set(
              [story.headline, ...story.coverage.map((c) => c.headline)]
                .map((h) => stripFurniture(h))
                .filter((h) => h.length >= 10),
            ),
          ];
          // The column opens with a working headline and dek (operator,
          // 2026-09-19: "we already should have working headline as we start
          // working on the piece").
          const draft = await composeAuthorVersion({
            llm,
            persona: columnist,
            storyHeadline: story.headline,
            evidenceBlock: evidence,
            outletNames,
            parallel,
            echoes,
            dossier: dossierText,
            wires,
            maxChars: SERP_TITLE_CHARS,
            wordCap: authorWordCap,
            maxAttempts: knobs.analysisAttempts,
            log,
          });
          // The verdict lands without a label. Strip "**The bottom line:**" and
          // its formulaic kin if the model reaches for the tag anyway — the
          // verdict prose after it stays (operator, 2026-07-28: reads canned).
          const stripVerdictLabel = (s: string): string =>
            s.replace(
              /\*\*\s*(?:the\s+)?(?:bottom line|in sum|the upshot|in conclusion|the takeaway)\s*:?\s*\*\*\s*[—–-]?\s*/gi,
              "",
            );
          const body = stripVerdictLabel(draft.column);
          // The Audit LAST, in the columnist's own voice: one read for voice,
          // coherence and readability, and the headline and dek polished in the
          // same read (operator, 2026-09-19: "specific voice editor step would
          // just polish it"). The names it keeps are the outlets and the
          // parallel; an echo that does not hold may go.
          const audited = await auditColumn({
            llm,
            body,
            keep: protectedNames(body, {
              outletNames,
              parallelEvent: parallel === null ? null : parallel.event,
              echoEvents: [],
            }),
            parallel,
            echoes,
            dossier: dossierText,
            originalStory: originalStoryOf(
              pages.filter((p) => contributing.some((c) => c.url === p.url)),
              story.leadOutlet,
            ),
            headline: draft.headline,
            dek: draft.dek,
            wires,
            maxChars: SERP_TITLE_CHARS,
            log,
          });
          // What prints: the headline, the dek and their checks read this, not
          // the pre-Audit draft (operator, 2026-09-19).
          const printed = stripVerdictLabel(audited.column);
          const content = `${printed}${chartMarkdown}`;
          recordArtifact?.(`author version: ${columnist.name}`, content);
          // The Audit's headline and dek, else the column's working ones: the
          // first that asserts nothing the printed column lacks.
          const headline = firstValid(
            [audited.headline, draft.headline].map((h) => (h === null ? null : sentenceCase(stripFurniture(h), printed))),
            (h) => validateHeadline(h, { body: printed, sourceHeadline: wires, personaName: columnist.name, maxChars: SERP_TITLE_CHARS }),
            "headline",
            log,
          );
          const dek = firstValid(
            [audited.dek, draft.dek],
            (d) => validateDek(d, { body: printed, sourceHeadline: wires, personaName: columnist.name }),
            "dek",
            log,
          );
          // Neither headline holds → the verbatim English wire; a foreign-only
          // cluster → a validated translation of the wires (operator,
          // 2026-08-30: "if something happened in a foreign country we must
          // definitely translate"); neither → the story drops.
          const englishWire = headline === null ? pickHeadline(story, SERP_TITLE_CHARS) : null;
          const translated =
            headline === null && englishWire === null
              ? await translateHeadline({
                  llm,
                  story,
                  body: printed,
                  personaName: columnist.name,
                  maxChars: SERP_TITLE_CHARS,
                  maxAttempts: 2,
                  log,
                })
              : null;
          const title = headline ?? englishWire ?? translated;
          if (title === null) {
            log?.(
              `news-desk: "${story.headline}" — no headline held, no English wire, and no translation validated — next story`,
            );
            continue;
          }
          if (englishWire !== null) log?.(`news-desk: headline unverified — printing the wire headline: "${englishWire}"`);
          if (translated !== null) log?.(`news-desk: headline unverified, no English wire headline — using validated translation: "${translated}"`);
          if (dek === null) log?.(`news-desk: dek unverified — the column's first paragraph, whole, stands in`);
          // One take per story → the headline alone is the slug. `title` is
          // what prints; `telemetry.topic` below stays the GN headline, because
          // the covered-story ledger is keyed to what the feed said and must
          // keep matching next run. The whole title, never cut (operator,
          // 2026-09-19: "don't cut anything during publish").
          const slug = internals.slugify(title);
          const article: GeneratedArticle = {
            title,
            description: dek ?? dekFrom(printed),
            category: "news",
            tags: [...tags],
            keywords: [],
            content,
          };
          // Third arg is telemetry.topic and ONLY that (presets/default.ts) —
          // the title comes from `article`. It must stay the FEED headline:
          // the host keys out/covered.json to it, and next run probes that
          // ledger with raw feed headlines. Passing the chosen title here made
          // every future dedup compare two different alphabets.
          const fin = internals.finalizePost(article, slug, story.headline);
          const post: GeneratedPost = {
            ...fin,
            byline: columnist.name,
            tags,
            sources,
            ...(story.breaking === true ? { breaking: true } : {}),
            ...(section === "" ? {} : { section }),
            ...(lead === null ? {} : { imageUrl: lead.url, imageCredit: lead.credit, imageSource: lead.source }),
            // The parallel this column ran on — a host records it per post
            // and feeds it back as recentParallels so later runs skip it.
            ...(parallel === null ? {} : { telemetry: { ...fin.telemetry, parallel: parallel.event } }),
          };
          await sink.publish(post);
          recordArtifact?.("published", `${post.slug}\n${post.title}\n${post.byline ?? ""}`);
          return post;
        }

      }
      throw new Error(`news-desk: no trending story resolved ≥${knobs.minSources} scrapable sources`);
    },
  };
}
