/**
 * `LlmClient` adapter for the Gemini API (https://ai.google.dev) through the
 * official `@google/genai` SDK — Gemini models and the Gemma models Google
 * serves on the same endpoint (`gemma-4-31b-it`: 262K context).
 *
 * Mirrors the Ollama client's contract: free-text `complete`, JSON-schema
 * `completeStructured` validated against the caller's Zod schema, empty
 * completions throw so the caller's retry wrapper can re-ask.
 *
 * Two things the endpoint does that the local runner never did:
 *  - It rate-limits. A 429 carries a `retryDelay`; a 503 is "high demand".
 *    Both are waited out here and the request re-sent verbatim, because they
 *    mean "not yet", not "no" — a content failure still belongs to the
 *    engine's helpers.
 *  - Gemma does not enforce the response schema as a grammar the way Gemini
 *    does: it follows the schema and then sometimes keeps writing. The first
 *    complete JSON value is taken and Zod judges it.
 */
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { GoogleGenAI } from "@google/genai";
import type { HttpRetryOptions } from "@google/genai";
import { z } from "zod";
import type { ZodType } from "zod";
import type { LlmClient } from "../ports";
import { describeError } from "./trace";
import type { Tracer } from "./trace";

export interface GeminiLlmConfig {
  /** Every key available, each from a SEPARATE Google project (limits are per
   *  project, "not per API key"). Used IN ORDER, one at a time (owner,
   *  2026-12-09): a key carries the day until every model of a call has spent
   *  its daily quota there, and only then does the next key open. */
  apiKeys: readonly string[];
  /** Free models in preference order; the first that answers serves the call.
   *  A call naming its own model pins to that one and does not rotate. */
  models: readonly string[];
  trace?: Tracer;
  /** Where a throttle wait announces itself; silent when absent. */
  log?: (line: string) => void;
}

/**
 * The free models this rotates through, best first. Order is measured, not
 * guessed (2026-09-03, one desk-shaped prompt per model):
 *
 *   prompt ~6.3K tokens  3.5-flash-lite 1.7s | gemma-4-26b 4.7s | gemma-4-31b 24.3s
 *   prompt ~14.3K tokens 3.5-flash-lite 0.9s | BOTH gemma models 429, limit=16000
 *
 * GEMMA LEADS BY OPERATOR CHOICE (2026-09-03). Within one project the two Gemma
 * models share a single 16,000 input-tokens-per-minute bucket: a call that
 * finds it full goes to the next model on the same key. Gemma also has the
 * daily headroom — 14,400 requests against Flash-Lite's 500.
 *
 * Flash-Lite still sits behind them, and not only as a spare: a SINGLE request
 * over 16,000 input tokens is refused by Gemma on every key, because no per-
 * minute budget can hold a prompt that large. Those calls fall through to
 * Flash-Lite, which took the same 14.3K-token prompt in 0.9s.
 * `GEMINI_FREE_MODELS` overrides the order without a code change.
 */
export const FREE_MODELS: string[] = (
  process.env.GEMINI_FREE_MODELS ??
  "gemma-4-31b-it,gemma-4-26b-a4b-it,gemini-3.5-flash-lite,gemini-3.1-flash-lite"
)
  .split(",")
  .map((m) => m.trim())
  .filter((m) => m !== "");

/** Rounds through the whole candidate list before giving up. */
const ROTATION_ROUNDS = 8;
/**
 * The longest this will ever sit waiting for a cooldown to expire.
 *
 * Waiting is only worth it for something that clears in a moment. Past this
 * the rotation says plainly that every model on the key is resting, rather
 * than stall silently — the worse failure, because nothing is logged and
 * nothing recovers.
 */
const MAX_COOLDOWN_WAIT_MS = 120_000;
/** A SERVER ERROR IS ASKED AGAIN; A REFUSAL ROTATES. The SDK retries for us —
 *  `HttpRetryOptions`, with its own exponential backoff and jitter — but ONLY
 *  when it is given a retryOptions object: its `apiCall` opens
 *  `if (!retryOptions || …) return`, so the documented defaults never apply to
 *  a client that omits it, as this one did. Every 500 therefore cost a key.
 *
 *  Only Google's own faults are listed. A 429 and a 408 are deliberately left
 *  out: a rate limit is answered by the next model on the same key now, not
 *  this model after a backoff — retrying it in place would sit on the ring's
 *  own remedy. 503 stays out too; "high demand" is the model, and the rotation
 *  already cools it for ten seconds.
 *
 *  Measured 2026-09-19: gemma-4-31b-it answered
 *  {"code":500,"message":"Internal error encountered.","status":"INTERNAL"}
 *  to 9 of 40 probes, every key alike — 211 of them in one day's logs. */
export const SERVER_ERROR_RETRY: HttpRetryOptions = {
  attempts: 3,
  initialDelay: 0.5,
  maxDelay: 4,
  httpStatusCodes: [500, 502, 504],
};

/** Why a failed call is worth trying elsewhere, and how long to shun the pair
 *  that produced it. `null` means the error is a real fault to surface. */
interface Retryable {
  waitMs: number;
  reason:
    | "rate-limited"
    | "daily limit"
    | "server error"
    | "transport failure"
    | "dead key";
}

/**
 * Classify an error as retryable-elsewhere or not.
 *
 * TRANSPORT FAILURES ARE RETRYABLE, and getting that wrong took the desk down
 * for an hour on 2026-09-03: undici raises a bare `TypeError: fetch failed`
 * for a dropped socket, and because it carries no HTTP status and no response
 * body, every status regex below missed it, this returned null, and the
 * rotation treated a dead connection as a malformed request and rethrew. Five
 * consecutive runs died mid-column on it. A dropped socket is neither a rate
 * limit nor a bug in the request — it is the one thing a retry reliably fixes,
 * and the next request is a fresh connection.
 *
 * The cooldown for one is deliberately short: the model and key are not at
 * fault, so shunning them for 30s would be punishing the wrong thing.
 */
/**
 * The error as EVIDENCE — message and cause chain, with the V8 stack frames
 * taken out.
 *
 * The frames are not evidence about the failure, and matching them was a bug
 * with teeth: every awaited SDK rejection carries
 * `at process.processTicksAndRejections (node:internal/process/task_queues)`,
 * which matches /INTERNAL/i, so the 500 branch below swallowed EVERY later
 * case. A revoked key was classified "transport failure" and parked for 5
 * seconds instead of an hour — re-probed a dozen times a minute to be told
 * the same thing, which is precisely what the dead-key branch exists to stop.
 * Confirmed against a live 401 on 2026-09-08.
 */
function evidence(err: unknown): string {
  return describeError(err).replace(/\n\s+at .*/g, "");
}

/** Milliseconds from `nowMs` to the next midnight Pacific, when
 *  requests-per-day quotas reset (https://ai.google.dev/gemini-api/docs/rate-limits).
 *  On the two DST days it is an hour off either way; a pair parked an hour
 *  early answers the same refusal and is parked again. Mirrored in
 *  lorien-times `scripts/gemini.mjs`. */
export function untilPacificMidnight(nowMs: number): number {
  const at = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      hourCycle: "h23",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    })
      .formatToParts(new Date(nowMs))
      .map((p) => [p.type, Number(p.value)]),
  ) as Record<string, number>;
  return (86_400 - (at.hour * 3600 + at.minute * 60 + at.second)) * 1000;
}

function retryableAfter(err: unknown): Retryable | null {
  // The whole chain: the socket codes below live on the CAUSE, never on the
  // `fetch failed` wrapper, so matching the top-level message alone would make
  // every pattern except "fetch failed" unreachable.
  const text = evidence(err);
  // A spent DAY names a different quota from a spent minute, and it still says
  // "retry in 18s" — obeyed, a used-up pair was asked again every few seconds
  // all day. Read on the free tier 2026-09-19: the minute is
  // `GenerateRequestsPerMinutePerProjectPerModel-FreeTier` (limit 5, retry
  // 24s), the day `GenerateRequestsPerDayPerProjectPerModel-FreeTier` (limit
  // 20, retry 18s). The day's pair is skipped until midnight Pacific for the
  // rest of this process; the next run asks again.
  if (/PerDay/.test(text))
    return { waitMs: untilPacificMidnight(Date.now()), reason: "daily limit" };
  const asked = text.match(/"retryDelay":\s*"(\d+)s"/);
  if (asked !== null)
    return { waitMs: Number(asked[1]) * 1000, reason: "rate-limited" };
  if (/"code":\s*429|RESOURCE_EXHAUSTED/.test(text))
    return { waitMs: 30_000, reason: "rate-limited" };
  if (/"code":\s*503|high demand|UNAVAILABLE/.test(text))
    return { waitMs: 10_000, reason: "rate-limited" };
  // A 500 INTERNAL is Google's side falling over, not our request being wrong.
  // It reads like a fault and is not one: on 2026-09-08 it ended 254 runs in a
  // day — the desk published once, at 04:12, and spent the rest of the day
  // dying mid-column on "Internal error encountered". The next model answers
  // it, which is the same remedy as for a dropped socket, so it gets
  // the same short cooldown rather than taking the run down.
  if (
    /"code":\s*50[024]|INTERNAL|Internal error encountered|Bad Gateway|Gateway Time/i.test(
      text,
    )
  ) {
    return { waitMs: 5_000, reason: "server error" };
  }
  if (
    /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|terminated|other side closed|timed? ?out|AbortError|The operation was aborted/i.test(
      text,
    )
  ) {
    return { waitMs: 2_000, reason: "transport failure" };
  }
  // A DEAD KEY IS THE RING'S PROBLEM, NOT THE REQUEST'S. Keys get revoked and
  // projects get disabled independently of anything the caller did (2026-09-05:
  // 4 of 12 keys went 401 "The bound service account is deleted or
  // disabled"). It is named apart from a rate limit, and the rotation stops on
  // it rather than move to another key (owner, 2026-12-09): GeminiKeyDead.
  if (
    /"code":\s*40[13]|API_KEY_INVALID|API key not valid|bound service account is (?:deleted|disabled)|PERMISSION_DENIED|UNAUTHENTICATED/i.test(
      text,
    )
  ) {
    return { waitMs: 60 * 60_000, reason: "dead key" };
  }
  return null;
}

/**
 * Run `send` against the first free model that will take it.
 *
 * A rate-limited model is put on COOLDOWN and skipped, not retired: every
 * Gemini free-tier limit that bites here is per-minute, so the model is usable
 * again shortly and retiring it would throw away the run's best option over a
 * transient. (The OpenRouter client's equivalent marks a model dead for the
 * client's life — right there, because those limits are credit exhaustion.)
 *
 * Waiting only happens when EVERY candidate is cooling; otherwise the next
 * model serves the call immediately, which is the whole point. A non-limit
 * error is a real failure and propagates at once rather than costing the
 * caller a tour of every model.
 */
/**
 * Every model was refused on every key. DISTINCT FROM A REAL ERROR ON PURPOSE:
 * a caller may reasonably answer this by going somewhere else — which is what
 * Ollama is still installed for — while a 400 for a malformed prompt must not
 * be quietly re-run on another engine, because that hides the bug instead of
 * fixing it.
 *
 * The plain-node mirror in the site repo (`scripts/gemini.mjs`) has had this
 * since 2026-09-08 and this side did not, so the desk could only tell "the
 * quota is gone" from "the request is broken" by matching on message text.
 * The embed path did not try, and one exhausted daily quota killed every run.
 */
export class GeminiExhausted extends Error {}

/** Every model of a call has spent its day on every key: no wait helps before
 *  midnight Pacific. Mirrored in the site's `scripts/gemini.mjs`. */
export class GeminiDaySpent extends GeminiExhausted {}

/** A key Google answers as revoked or its project disabled. The ring never
 *  moves to another key on an error, so the call stops for someone to replace it. */
export class GeminiKeyDead extends Error {}

/** Which model has spent its day on which key (a `PerDay` 429): the ring
 *  skips those until the daily reset, and opens the next key once every model
 *  of a call has spent its day on the current one. */
export interface DayLedger {
  spent(model: string, key: number): boolean;
  spend(model: string, key: number): void;
}

/** Pure. The date in Pacific time, when the daily quotas reset. */
export function pacificDate(nowMs: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date(nowMs));
}

const LedgerSchema = z.record(z.string(), z.record(z.string(), z.string()));
type LedgerData = z.infer<typeof LedgerSchema>;

/** The day ledger, shared by every process through the JSON file at `path`
 *  (`GEMINI_DAY_LEDGER`), so a later run does not ask a spent model again;
 *  with no path it lives in this process. It holds the first 12 hex of each
 *  key's SHA-256, never the key. Mirrored in the site's `scripts/gemini.mjs`. */
export function dayLedger(path: string | undefined, keys: readonly string[], now: () => number): DayLedger {
  const prints = keys.map((k) => createHash("sha256").update(k).digest("hex").slice(0, 12));
  let local: LedgerData = {};
  const read = (): LedgerData => {
    if (path === undefined) return local;
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (err: unknown) {
      if (err instanceof Error && "code" in err && err.code === "ENOENT") return {};
      throw err;
    }
    return LedgerSchema.parse(JSON.parse(raw));
  };
  return {
    spent: (model, key) => read()[prints[key]]?.[model] === pacificDate(now()),
    spend: (model, key) => {
      const today = pacificDate(now());
      // Only today's entries are kept: the file stays a day long.
      const kept = Object.fromEntries(
        Object.entries(read())
          .map(([print, models]) => [print, Object.fromEntries(Object.entries(models).filter(([, day]) => day === today))])
          .filter(([, models]) => Object.keys(models).length > 0),
      );
      const next: LedgerData = { ...kept, [prints[key]]: { ...kept[prints[key]], [model]: today } };
      if (path === undefined) {
        local = next;
        return;
      }
      writeFileSync(`${path}.partial`, `${JSON.stringify(next, null, 2)}\n`);
      renameSync(`${path}.partial`, path);
    },
  };
}

/** Above this many input tokens a request goes to the large-budget models first.
 *  Gemma's budget is 16K input tokens per model per key per minute; every Gemini
 *  model's is 250K (AI Studio, 2026-12-08). 8K is half a Gemma-minute. */
const BIG_PROMPT_TOKENS = Number(process.env.GEMINI_BIG_PROMPT_TOKENS ?? 8_000);
/** The models whose per-minute token budget is in the hundreds of thousands. */
export function isBigBudget(model: string): boolean {
  return !/gemma/i.test(model);
}
/** Four characters per token is the working estimate everywhere in this repo. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const REQUEST_TIMEOUT_MS = Number(
  process.env.GEMINI_REQUEST_TIMEOUT_MS ?? 300_000,
);

export function createRotation(
  models: readonly string[],
  keyCount: number,
  ledger: DayLedger,
  log?: (line: string) => void,
): <T>(
  label: string,
  pinned: string | undefined,
  send: (model: string, keyIndex: number) => Promise<T>,
  promptTokens?: number,
) => Promise<T> {
  // Cooldowns are per MODEL-AND-KEY: a spent minute rests that model on that
  // key for Google's own retryDelay.
  const coolUntil = new Map<string, number>();
  const slot = (model: string, key: number): string => `${model}#${key}`;

  return async <T>(
    label: string,
    pinned: string | undefined,
    send: (model: string, keyIndex: number) => Promise<T>,
    // Optional on purpose: a caller that does not know its size gets the
    // default order, which is what every call did before routing existed.
    promptTokens?: number,
  ): Promise<T> => {
    // SIZE-MAJOR before model order. A prompt over BIG_PROMPT_TOKENS would
    // spend most of a Gemma-minute on one call, and a transcript-sized one is
    // refused by Gemma outright. So a big request tries the large-budget
    // models FIRST; small requests keep the operator's Gemma-first order.
    const ordered =
      (promptTokens ?? 0) > BIG_PROMPT_TOKENS
        ? [...models].sort(
            (a, b) => Number(isBigBudget(b)) - Number(isBigBudget(a)),
          )
        : models;
    // A pinned call names one model, or several comma-separated, tried in that order.
    const candidateModels =
      pinned === undefined
        ? ordered
        : pinned
            .split(",")
            .map((m) => m.trim())
            .filter((m) => m !== "");
    if (candidateModels.length === 0)
      throw new Error("gemini: no models configured");
    if (keyCount === 0) throw new Error("gemini: no api keys configured");

    let last: unknown;
    for (let round = 1; round <= ROTATION_ROUNDS; round += 1) {
      // KEY-MAJOR (owner, 2026-12-09): the first key where some model of this
      // call still has its day. An error goes to the next model on the SAME
      // key, never to another key, so no request is swept across projects.
      const key = Array.from({ length: keyCount }, (_, k) => k).find((k) =>
        candidateModels.some((m) => !ledger.spent(m, k)),
      );
      if (key === undefined) {
        throw new GeminiDaySpent(
          `gemini: ${label} — every model has spent its day on all ${keyCount} key(s) ` +
            `(${candidateModels.join(", ")}); the quotas reset at midnight Pacific`,
        );
      }
      const usable = candidateModels.filter((m) => !ledger.spent(m, key));
      const ready = usable.filter(
        (m) => (coolUntil.get(slot(m, key)) ?? 0) <= Date.now(),
      );
      if (ready.length === 0) {
        const soonest = Math.min(...usable.map((m) => coolUntil.get(slot(m, key)) ?? 0));
        const wait = Math.max(0, soonest - Date.now());
        if (wait > MAX_COOLDOWN_WAIT_MS) break; // nothing usable soon — say so
        log?.(
          `gemini: ${label} — every model on key ${key + 1}/${keyCount} is cooling, waiting ${Math.round(wait / 1000)}s`,
        );
        await new Promise((resolve) => setTimeout(resolve, wait));
        continue;
      }
      for (const model of ready) {
        try {
          return await send(model, key);
        } catch (err: unknown) {
          const retry = retryableAfter(err);
          if (retry === null) throw err;
          if (retry.reason === "dead key") {
            throw new GeminiKeyDead(
              `gemini: ${label} — key ${key + 1}/${keyCount} is dead (${describeError(err)}); ` +
                "the ring does not move to another key on an error",
            );
          }
          last = err;
          if (retry.reason === "daily limit") ledger.spend(model, key);
          else coolUntil.set(slot(model, key), Date.now() + retry.waitMs);
          // The reason is named so a sick network reads as a network problem
          // instead of hiding behind "rate-limited".
          log?.(
            `gemini: ${label} — ${model} ${retry.reason} on key ${key + 1}/${keyCount}, trying its next model`,
          );
        }
      }
    }
    throw new GeminiExhausted(
      `gemini: ${label} — every model failed on the key in use across ` +
        `${ROTATION_ROUNDS} rounds (${candidateModels.join(", ")}); last error: ` +
        `${describeError(last)}`,
    );
  };
}

/** The first complete JSON object or array in `text`, fences and trailing prose stripped. */
function firstJsonValue(text: string): string {
  const stripped = text
    .replace(/^\s*```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/, "");
  const start = stripped.search(/[[{]/);
  if (start === -1) return stripped;
  let depth = 0;
  let inString = false;
  for (let i = start; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (inString) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) return stripped.slice(start, i + 1);
    }
  }
  return stripped.slice(start);
}

export function createGeminiLlm(cfg: GeminiLlmConfig): LlmClient {
  // One SDK client per key — the key is fixed at construction, so a ring of
  // keys is a ring of clients.
  // A request that has taken five minutes is not going to answer. The SDK has
  // no default timeout, so without this a dead stream holds the await until
  // the caller's own cap kills the whole run.
  const ring = cfg.apiKeys.map(
    (apiKey) =>
      new GoogleGenAI({
        apiKey,
        httpOptions: {
          timeout: REQUEST_TIMEOUT_MS,
          retryOptions: SERVER_ERROR_RETRY,
        },
      }),
  );
  const rotate = createRotation(
    cfg.models,
    ring.length,
    dayLedger(process.env.GEMINI_DAY_LEDGER, cfg.apiKeys, () => Date.now()),
    cfg.log,
  );
  const pin = (candidate: string | undefined): string | undefined =>
    candidate === undefined || candidate.trim() === "" ? undefined : candidate;

  return {
    async complete({ system, prompt, model, temperature }) {
      // `model` is filled in AFTER the call with the id that actually served
      // it. Recording the candidate list instead would hide the one fact the
      // trace is for: which model wrote this, when any of four might have.
      const request = {
        model: "",
        ...(temperature === undefined ? {} : { temperature }),
        ...(system === undefined ? {} : { system }),
        prompt,
      };
      let served = "";
      try {
        const res = await rotate(
          "complete",
          pin(model),
          (chosen, key) => {
            served = chosen;
            return ring[key].models.generateContent({
              model: chosen,
              contents: prompt,
              config: {
                ...(system === undefined ? {} : { systemInstruction: system }),
                ...(temperature === undefined ? {} : { temperature }),
              },
            });
          },
          estimateTokens(prompt + (system ?? "")),
        );
        const text = res.text ?? "";
        if (!text.trim())
          throw new Error(
            `Gemini returned an empty completion (model=${served})`,
          );
        cfg.trace?.llm({ ...request, model: served, response: text });
        return text;
      } catch (err: unknown) {
        cfg.trace?.llm({
          ...request,
          model: served,
          error: describeError(err),
        });
        throw err;
      }
    },

    async completeStructured<T>(args: {
      messages: Array<{
        role: "system" | "user" | "assistant";
        content: string;
      }>;
      schema: ZodType<T>;
      schemaName: string;
      model?: string;
      temperature?: number;
    }): Promise<T> {
      const system = args.messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n\n");
      const contents = args.messages
        .filter((m) => m.role !== "system")
        .map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }],
        }));
      const request = {
        model: "",
        ...(args.temperature === undefined
          ? {}
          : { temperature: args.temperature }),
        schemaName: args.schemaName,
        messages: args.messages,
      };
      let served = "";
      let text: string;
      try {
        const res = await rotate(
          args.schemaName,
          pin(args.model),
          (chosen, key) => {
            served = chosen;
            return ring[key].models.generateContent({
              model: chosen,
              contents,
              config: {
                responseMimeType: "application/json",
                responseJsonSchema: z.toJSONSchema(args.schema) as Record<
                  string,
                  unknown
                >,
                ...(system === "" ? {} : { systemInstruction: system }),
                ...(args.temperature === undefined
                  ? {}
                  : { temperature: args.temperature }),
              },
            });
          },
          estimateTokens(JSON.stringify(contents)),
        );
        text = res.text ?? "";
      } catch (err: unknown) {
        cfg.trace?.llm({
          ...request,
          model: served,
          error: describeError(err),
        });
        throw err;
      }
      cfg.trace?.llm({ ...request, model: served, response: text });
      let parsed: unknown;
      try {
        parsed = JSON.parse(firstJsonValue(text));
      } catch {
        throw new Error(
          `Gemini structured response was not valid JSON: ${text.slice(0, 200)}`,
        );
      }
      return args.schema.parse(parsed);
    },
  };
}
