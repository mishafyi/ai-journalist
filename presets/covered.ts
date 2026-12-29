/**
 * Covered-check: is this trending headline a story the paper already ran?
 *
 * The host hands over the ledger; `recentCovered` keeps the last 72 hours
 * (undated entries stay — we cannot prove they are old). `judgeCovered` shows
 * the model that list, newest first, each column with its age, and asks for facts:
 * which columns are on its story, what they and it report, whether it has
 * happened. The verdict is code's, and so is the thread's LATEST column, the one
 * `withinCooldown` then measures: asked for it, the model names an older one. Asked for SAME / FOLLOWUP / NEW itself, the
 * model filed "US military strikes on Cuba" as a followup of "Donald Trump weighs
 * potential military options against Cuba", and the paper's day had no word of
 * the strike (2026-12-28). Embeddings never see this path: their cosine
 * floor treated different stories as already covered, and the trigram
 * fallback after quota exhaustion published the same story twice.
 */
import { z } from "zod";
import { readRules } from "../rules.ts";
import type { CoveredTopic, LlmClient } from "../ports.ts";

export const COVERED_WINDOW_MS = 72 * 60 * 60 * 1000;
/** A FOLLOWUP of a column younger than this files as developing, not as a new
 *  column: 37 of 61 FOLLOWUP columns (2026-09-20..24) followed one under a day
 *  old, and each became another Short on the same story. */
export const FOLLOWUP_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const COVERED_RULES = readRules("covered");

const HOUR_MS = 60 * 60 * 1000;

/** Ms since `topic` ran; null when it carries no parseable date. */
function ageMs(topic: CoveredTopic, now: number): number | null {
  if (topic.date === undefined || topic.date === "") return null;
  const ms = Date.parse(topic.date);
  return Number.isNaN(ms) ? null : now - ms;
}

/** Pure. Whether `topic` ran less than `cooldownMs` before `now`. An undated
 *  column is never inside it: nothing proves it is recent. */
export function withinCooldown(topic: CoveredTopic, now: number, cooldownMs: number): boolean {
  const age = ageMs(topic, now);
  return age !== null && age < cooldownMs;
}

export type CoveredVerdict =
  | { kind: "new" }
  | { kind: "same" | "followup"; topic: CoveredTopic }
  | { kind: "blocked" };

export function recentCovered(
  topics: readonly CoveredTopic[],
  now: number,
  windowMs: number,
): CoveredTopic[] {
  return topics.filter((t) => {
    if (t.date === undefined || t.date === "") return true;
    const ms = Date.parse(t.date);
    if (Number.isNaN(ms)) return true;
    return now - ms <= windowMs;
  });
}

const CoveredSchema = z.object({
  // What TRENDING says comes first: the model reads it before it looks for its column.
  trending: z.string(),
  happened: z.boolean(),
  columns: z.array(z.number().int()),
  column: z.string(),
  column_happened: z.boolean(),
  reported: z.boolean(),
});

/** Outlets' own headlines the model reads beside Google's name for the story: "US military action in Cuba" does not
 *  say whether there was any. */
const REPORTS_SHOWN = 4;

export async function judgeCovered(args: {
  llm: LlmClient;
  headline: string;
  /** The outlets' own headlines for the story. */
  reports: readonly string[];
  recent: readonly CoveredTopic[];
  now: number;
  log?: (line: string) => void;
}): Promise<CoveredVerdict> {
  if (args.recent.length === 0) return { kind: "new" };
  // Newest first; undated last, in ledger order (NaN compares as equal).
  const shown = [...args.recent].sort((a, b) => (ageMs(a, args.now) ?? Infinity) - (ageMs(b, args.now) ?? Infinity));
  const list = shown
    .map((t, i) => {
      const age = ageMs(t, args.now);
      return `${i + 1}. [${age === null ? "age unknown" : `${Math.floor(age / HOUR_MS)}h ago`}] ${t.title}`;
    })
    .join("\n");
  const reports = args.reports.slice(0, REPORTS_SHOWN).join(" | ");
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const out = await args.llm.completeStructured({
        messages: [
          {
            role: "system",
            content: `You are a wire editor comparing a trending headline with the columns the paper already published.\n\nRULES:\n${COVERED_RULES}`,
          },
          { role: "user", content: `TRENDING: ${args.headline}\n${reports === "" ? "" : `as its outlets put it: ${reports}\n`}\nRECENT COLUMNS:\n${list}` },
        ],
        schema: CoveredSchema,
        schemaName: "covered_check",
        temperature: 0,
      });
      const topic = shown.find((_, i) => out.columns.includes(i + 1));
      if (topic === undefined) return { kind: "new" };
      // What a column only expected is a story of its own once it happens, and so is what has happened since.
      if (out.happened && !(out.column_happened && out.reported)) return { kind: "new" };
      return { kind: out.reported ? "same" : "followup", topic };
    } catch (err: unknown) {
      args.log?.(`news-desk: covered-check attempt ${attempt}/2 failed: ${String(err)}`);
    }
  }
  args.log?.(`news-desk: "${args.headline}" covered-check failed after 2 attempts — skipping`);
  return { kind: "blocked" };
}

