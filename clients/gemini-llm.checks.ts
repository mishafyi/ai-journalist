/**
 * Rotation checks for gemini-llm.ts — the free tier's limits are the whole
 * reason this client exists, so the ROTATION is what gets tested:
 *
 *   npx tsx clients/gemini-llm.checks.ts
 *
 * Offline by construction, and aimed at `createRotation` rather than at the
 * client: what matters is WHICH model and WHICH key get asked, and when. That
 * is decided entirely there. Driving it through the SDK would test Google's
 * mood and the SDK's constructor, neither of which is ours.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { ApiError } from "@google/genai";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { createGeminiLlm, createRing, createRotation, dayLedger, FREE_MODELS, GeminiDaySpent, GeminiExhausted, GeminiKeyDead, isBigBudget, SERVER_ERROR_RETRY, untilPacificMidnight } from "./gemini-llm.ts";
import type { DayLedger } from "./gemini-llm.ts";
import { describeError } from "./trace.ts";

let failures = 0;
const ok = (name: string, cond: boolean, detail: string): void => {
  if (cond) process.stdout.write(`PASS ${name}\n`);
  else {
    failures += 1;
    process.stdout.write(`FAIL ${name} — ${detail}\n`);
  }
};

/** A day ledger of `n` keys for this process only, as with no GEMINI_DAY_LEDGER. */
const fresh = (n: number): DayLedger => dayLedger(undefined, Array.from({ length: n }, (_, i) => `key-${i}`), () => Date.now());

/** What the SDK throws for a non-OK answer: ApiError, the HTTP status on
 *  `status`, Google's error body (google.rpc.Status) as the message's JSON. */
const apiError = (status: number, error: Record<string, unknown>): ApiError => new ApiError({ message: JSON.stringify({ error }), status });
const RETRY_INFO = "type.googleapis.com/google.rpc.RetryInfo";
const QUOTA_FAILURE = "type.googleapis.com/google.rpc.QuotaFailure";

/** A 429 shaped like the one the free tier actually returns. */
const rateLimited = (seconds: number): ApiError =>
  apiError(429, { code: 429, message: "Quota exceeded", status: "RESOURCE_EXHAUSTED", details: [{ "@type": RETRY_INFO, retryDelay: `${seconds}s` }] });

/** The Flash models' two limits as Google sends them (captured 2026-09-19 on
 *  gemini-3-flash): both 429 with a short retryDelay; only the quotaId differs. */
const perMinute = apiError(429, { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ "@type": QUOTA_FAILURE, violations: [{ quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier", quotaValue: "5" }] }, { "@type": RETRY_INFO, retryDelay: "24s" }] });
const perDay = apiError(429, { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ "@type": QUOTA_FAILURE, violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier", quotaValue: "20" }] }, { "@type": RETRY_INFO, retryDelay: "18s" }] });

async function limitChecks(): Promise<void> {
  ok("03:00 PDT is 21 hours before the daily reset",
    untilPacificMidnight(Date.parse("2026-09-19T10:00:00Z")) === 21 * 3_600_000,
    String(untilPacificMidnight(Date.parse("2026-09-19T10:00:00Z"))));
  // Key 0 refuses flash with `refusal`; a minute later — past both
  // retryDelays — is flash asked on key 0 again? A spent minute: yes. A spent
  // day: never, while flash-b on the same key still serves.
  const flashAskedAgainAfterAMinute = async (refusal: Error): Promise<boolean> => {
    const realNow = Date.now;
    let pairs: string[] = [];
    const rotate = createRotation(["flash", "flash-b"], 2, fresh(2));
    const send = async (model: string, key: number): Promise<string> => {
      pairs.push(`${model}#${key}`);
      if (model === "flash" && key === 0 && pairs.filter((p) => p === "flash#0").length === 1) throw refusal;
      return "ok";
    };
    await rotate("first", undefined, send);
    try {
      Date.now = () => realNow() + 60_000;
      pairs = [];
      await rotate("second", undefined, send);
      await rotate("third", undefined, send);
    } finally {
      Date.now = realNow;
    }
    return pairs.includes("flash#0");
  };
  ok("a spent minute is asked again once its delay has passed", await flashAskedAgainAfterAMinute(perMinute), "flash#0 never asked again");
  ok("a spent day is not asked again the same day, whatever its retryDelay says", !(await flashAskedAgainAfterAMinute(perDay)), "flash#0 asked again");
}

async function main(): Promise<void> {
  await limitChecks();
  // Gemma leads by operator choice; Flash-Lite must stay in the list because a
  // single >16K-token prompt is refused by Gemma on EVERY key.
  ok("the shipped list leads with gemma and keeps a flash-lite fallback",
    FREE_MODELS[0].startsWith("gemma-4") && FREE_MODELS.includes("gemini-3.5-flash-lite"),
    FREE_MODELS.join(","));

  const models = ["first", "second", "third"];

  // ── model rotation, single key ────────────────────────────────────────────
  let asked: string[] = [];
  const rotate = createRotation(models, 1, fresh(1));
  const started = Date.now();
  const got = await rotate("complete", undefined, async (m) => {
    asked.push(m);
    if (m === "first") throw rateLimited(30);
    return `served by ${m}`;
  });
  ok("a rate-limited model advances to the next one", got === "served by second", got);
  ok("advancing does NOT wait out the retryDelay", Date.now() - started < 1_000, `${Date.now() - started}ms`);
  ok("it asked the preferred model first, then exactly one more",
    asked.join(">") === "first>second", asked.join(">"));

  // The cooldown is remembered, so a later call does not re-ask a model it has
  // just been told is limited — otherwise every call pays the same 429 again.
  asked = [];
  await rotate("complete", undefined, async (m) => {
    asked.push(m);
    return "ok";
  });
  ok("a cooling model is skipped on the NEXT call, not re-asked",
    asked.join(">") === "second", asked.join(">"));

  // What each failure means, by its status and Google's detail or Node's error, never by its text: the next model on the
  // same key, a key that is dead, or a mistake of ours, thrown as it is.
  const onFirst = async (failure: unknown): Promise<string> => {
    const reasons: string[] = [];
    const served = await createRotation(["a", "b"], 2, fresh(2), (line) => reasons.push(line.replace(/^.* — a | on key .*$/g, "")))("t", undefined, async (m, k) => {
      if (m === "a") throw failure;
      return `${m}#${k}`;
    }).catch((err: unknown) => (err instanceof GeminiKeyDead ? "dead key" : err === failure ? "thrown" : String(err)));
    return [served, ...reasons].join(", ");
  };
  const invalidKey = { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID", domain: "googleapis.com" };
  const meanings: [string, unknown, string][] = [
    ["Google's high demand", apiError(503, { code: 503, message: "The model is overloaded", status: "UNAVAILABLE" }), "b#0, overloaded"],
    ["a request that ran out of time", new DOMException("The operation timed out.", "TimeoutError"), "b#0, transport failure"],
    ["an aborted request", new DOMException("This operation was aborted", "AbortError"), "b#0, transport failure"],
    ["a key that is not valid", apiError(400, { code: 400, message: "API key not valid.", status: "INVALID_ARGUMENT", details: [invalidKey] }), "dead key"],
    ["a bug of ours", new SyntaxError("Unexpected token < in JSON"), "thrown"],
    ["text that only looks like Google's answer", new Error('{"error":{"code":429}}'), "thrown"],
  ];
  for (const [name, failure, meaning] of meanings) ok(`${name}: ${meaning}`, (await onFirst(failure)) === meaning, await onFirst(failure));

  // A real error is a bug, not a budget: it must surface at once rather than
  // being masked by a tour of every remaining model and key.
  asked = [];
  let raised = "";
  await createRotation(models, 1, fresh(1))("complete", undefined, async (m) => {
    asked.push(m);
    throw apiError(400, { code: 400, message: "schema is malformed", status: "INVALID_ARGUMENT" });
  }).catch((e: unknown) => { raised = String(e); });
  ok("a non-limit error propagates at once and tries only one model",
    raised.includes("INVALID_ARGUMENT") && asked.length === 1, `${raised.slice(0, 50)} | ${asked.join(">")}`);

  // Everything limited → one clear error naming what was tried, never a hang
  // and never a silent empty answer.
  raised = "";
  await createRotation(["a-model", "b-model"], 1, fresh(1))("complete", undefined, async () => {
    throw rateLimited(0);
  }).catch((e: unknown) => { raised = String(e); });
  ok("all models exhausted → an error naming the candidates",
    raised.includes("a-model") && raised.includes("b-model") && raised.includes("every model failed"),
    raised.slice(0, 120));

  // A caller naming its own model is pinned: rotation must never move a
  // deliberate choice onto a different model behind the caller's back.
  asked = [];
  await createRotation(models, 1, fresh(1))("complete", "pinned-model", async (m) => {
    asked.push(m);
    throw rateLimited(0);
  }).catch(() => undefined);
  ok("an explicitly named model never rotates to another",
    asked.length > 0 && asked.every((m) => m === "pinned-model"), asked.join(">"));

  // A pinned LIST is tried in its own order and never leaves it (the Editor
  // names the Flash models: operator, 2026-09-19).
  asked = [];
  await createRotation(models, 1, fresh(1))("complete", "flash-a, flash-b", async (m) => {
    asked.push(m);
    throw rateLimited(0);
  }).catch(() => undefined);
  ok("a pinned list is tried in order and never leaves it",
    asked[0] === "flash-a" && asked.includes("flash-b") && asked.every((m) => m === "flash-a" || m === "flash-b"), asked.join(">"));

  // When everything is cooling it waits for the SOONEST expiry and then
  // succeeds, rather than failing while a model is seconds from ready.
  let attempt = 0;
  const waited = Date.now();
  const late = await createRotation(["only"], 1, fresh(1))("complete", undefined, async () => {
    attempt += 1;
    if (attempt === 1) throw rateLimited(1);
    return "recovered";
  });
  ok("with everything cooling it waits the shortest cooldown, then retries",
    late === "recovered" && Date.now() - waited >= 900, `${Date.now() - waited}ms`);

  // ── the cause chain ───────────────────────────────────────────────────────
  // `fetch failed` is a wrapper; the diagnosable part is always the cause.
  const wrapped = new TypeError("fetch failed");
  (wrapped as { cause?: unknown }).cause = Object.assign(new Error("Connect Timeout Error"), {
    code: "UND_ERR_CONNECT_TIMEOUT",
  });
  ok("the cause chain survives into the recorded error",
    describeError(wrapped).includes("fetch failed") &&
      describeError(wrapped).includes("UND_ERR_CONNECT_TIMEOUT"),
    describeError(wrapped));
  const loop = new Error("a");
  (loop as { cause?: unknown }).cause = loop;
  ok("a circular cause chain terminates instead of hanging",
    describeError(loop).includes("Circular"), describeError(loop).slice(0, 80));
  // Socket codes live on the cause, so classification must read the chain.
  const reset = new TypeError("something odd");
  (reset as { cause?: unknown }).cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  let advanced = 0;
  await createRotation(["m", "n"], 2, fresh(2))("complete", undefined, async () => {
    advanced += 1;
    if (advanced === 1) throw reset;
    return "ok";
  });
  ok("a socket code on the CAUSE is classified as retryable", advanced === 2, `attempts=${advanced}`);

  // ── transport failures ────────────────────────────────────────────────────
  // undici raises a bare `TypeError: fetch failed` for a dropped socket: no
  // status, no body, nothing for a status regex to match. Treating that as a
  // real fault killed five consecutive runs on 2026-09-03. It is the one error
  // a retry reliably fixes, and the next request is a fresh connection.
  const lines: string[] = [];
  let tries = 0;
  const recovered = await createRotation(["m", "n"], 2, fresh(2), (l) => lines.push(l))(
    "complete",
    undefined,
    async () => {
      tries += 1;
      if (tries === 1) throw new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
      return "recovered";
    },
  );
  ok("a dropped socket advances instead of killing the run",
    recovered === "recovered" && tries === 2, `tries=${tries} got=${recovered}`);
  // A sick network must not masquerade as a quota problem in the logs, or the
  // next person debugging it goes looking at Google's dashboard.
  ok("a transport failure is logged as one, not as a rate limit",
    lines.some((l) => l.includes("transport failure")) && !lines.some((l) => l.includes("rate-limited")),
    lines.join(" | ") || "(no log lines)");
  // Still not a licence to retry genuine faults.
  let stillThrows = "";
  await createRotation(["m"], 2, fresh(2))("complete", undefined, async () => {
    throw apiError(400, { code: 400, message: "bad schema", status: "INVALID_ARGUMENT" });
  }).catch((e: unknown) => { stillThrows = String(e); });
  ok("a malformed-request error is still surfaced, not retried",
    stillThrows.includes("INVALID_ARGUMENT"), stillThrows.slice(0, 60));

  // Text that looks like Google's answer is not Google's answer: only the
  // SDK's ApiError (or a network failure) is read; anything else is thrown.
  const lookalike: string[] = [];
  let notGoogle: unknown;
  await createRotation(["m", "n"], 1, fresh(1))("complete", undefined, async (m) => {
    lookalike.push(m);
    throw new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}');
  }).catch((e: unknown) => { notGoogle = e; });
  ok("text shaped like a 429 is thrown, not rotated", lookalike.join(",") === "m" && String(notGoogle).includes("429"), lookalike.join(","));

  // ── dead keys ─────────────────────────────────────────────────────────────
  // Keys get revoked and projects get disabled without warning (2026-09-05:
  // 4 of 12 read 401 "The bound service account is deleted or disabled").
  // The ring never moves to another key on an error (owner, 2026-12-09): a
  // dead key stops the call, loudly, for someone to replace it.
  const dead = apiError(401, { code: 401, message: "The bound service account is deleted or disabled.", status: "UNAUTHENTICATED" });
  const tried: string[] = [];
  let stopped: unknown;
  await createRotation(["m", "n"], 4, fresh(4))("complete", undefined, async (m, k) => {
    tried.push(`${m}#${k}`);
    throw dead;
  }).catch((e: unknown) => { stopped = e; });
  ok("a dead key stops the call: no other model, no other key is tried",
    stopped instanceof GeminiKeyDead && tried.join(" ") === "m#0", `${String(stopped).slice(0, 80)} | ${tried.join(" ")}`);
  ok("and it says the key is dead, not rate-limited",
    String(stopped).includes("dead") && !String(stopped).includes("rate-limited"), String(stopped).slice(0, 120));

  // REGRESSION (2026-09-08). Classification read the whole `describeError`
  // output, STACK INCLUDED, and every awaited SDK rejection carries
  // `at process.processTicksAndRejections (node:internal/process/task_queues)`
  // — which matches /INTERNAL/i in the 500 branch and swallowed every case
  // after it. Confirmed against a live 401: a revoked key came back as
  // "transport failure" instead of "dead key". The stack is pinned here rather
  // than left to whatever V8 captures, so the case cannot start passing by an
  // accident of stack depth.
  const deadFromSdk = apiError(401, { code: 401, message: "The bound service account is deleted or disabled.", status: "UNAUTHENTICATED" });
  deadFromSdk.stack =
    'ApiError: {"error":{"code":401,"message":"The bound service account is deleted or disabled.","status":"UNAUTHENTICATED"}}\n' +
    "    at throwErrorIfNotOK (file:///app/node_modules/@google/genai/dist/node/index.mjs:14090:30)\n" +
    "    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)";
  let fromSdk: unknown;
  await createRotation(["m"], 2, fresh(2))("complete", undefined, async () => {
    throw deadFromSdk;
  }).catch((e: unknown) => { fromSdk = e; });
  ok("a node:internal stack frame must not turn a revoked key into a 500",
    fromSdk instanceof GeminiKeyDead, String(fromSdk).slice(0, 120));

  // A 500 from Google is Google failing, not our request being wrong. Left
  // unclassified it ended 254 runs in one day (2026-09-08).
  let after500 = 0;
  const past500 = await createRotation(["m", "n"], 3, fresh(3))("complete", undefined, async () => {
    after500 += 1;
    if (after500 === 1) throw apiError(500, { code: 500, message: "Internal error encountered.", status: "INTERNAL" });
    return "served";
  });
  ok("a 500 INTERNAL advances instead of killing the run",
    past500 === "served" && after500 === 2, `attempts=${after500}`);
  // And it is named as GOOGLE'S fault, not ours. It used to log as "transport
  // failure", which reads as a sick network and sent the next person
  // debugging it to look at the mini's connection instead of the model.
  const serverLines: string[] = [];
  let served500 = 0;
  await createRotation(["m", "n"], 2, fresh(2), (l) => serverLines.push(l))("complete", undefined, async () => {
    served500 += 1;
    if (served500 === 1) throw apiError(500, { code: 500, message: "Internal error encountered.", status: "INTERNAL" });
    return "served";
  });
  ok("a 500 is logged as a server error, not a transport failure",
    serverLines.some((l) => l.includes("server error")) && !serverLines.some((l) => l.includes("transport failure")),
    serverLines.join(" | ").slice(0, 120));

  // THE SDK DOES THE RETRYING, and only for Google's own faults. Its apiCall
  // opens `if (!retryOptions || …) return`, so a client that passes none —
  // as this one did — never retries at all whatever the documented defaults
  // say. A 429 must stay OUT: a spent minute wants the next model now, not
  // this model after a backoff, which is the ring's whole job.
  ok("the SDK retries Google's own faults", [500, 502, 504].every((c) => SERVER_ERROR_RETRY.httpStatusCodes?.includes(c)),
    JSON.stringify(SERVER_ERROR_RETRY.httpStatusCodes));
  ok("the SDK never retries a refusal the ring should rotate away from",
    [429, 408, 503].every((c) => SERVER_ERROR_RETRY.httpStatusCodes?.includes(c) !== true),
    JSON.stringify(SERVER_ERROR_RETRY.httpStatusCodes));
  ok("the SDK is given a retryOptions object at all (without one it never retries)",
    (SERVER_ERROR_RETRY.attempts ?? 0) > 1, JSON.stringify(SERVER_ERROR_RETRY));

  // ── the key ring: one key at a time (owner, 2026-12-09) ──────────────────
  // An error hands the request to the next model on the SAME key; another key
  // opens only once every model of the call has spent its day on this one.
  const seen: string[] = [];
  const served = await createRotation(["alpha", "beta"], 3, fresh(3))("complete", undefined, async (m, k) => {
    seen.push(`${m}#${k}`);
    if (m === "alpha") throw rateLimited(30);
    return `${m}#${k}`;
  });
  ok("a rate-limited model hands the request to the next model on the same key, never another key",
    served === "beta#0" && seen.join(" ") === "alpha#0 beta#0", seen.join(" "));

  const spentSeen: string[] = [];
  const dayOver = await createRotation(["alpha", "beta"], 3, fresh(3))("complete", undefined, async (m, k) => {
    spentSeen.push(`${m}#${k}`);
    if (k === 0) throw perDay;
    return `${m}#${k}`;
  });
  ok("the next key opens only once every model has spent its day on this one",
    dayOver === "alpha#1" && spentSeen.join(" ") === "alpha#0 beta#0 alpha#1", spentSeen.join(" "));

  const starts: number[] = [];
  const steady = createRotation(["m"], 3, fresh(3));
  for (let i = 0; i < 3; i += 1) {
    await steady("complete", undefined, async (_m, k) => {
      starts.push(k);
      return "ok";
    });
  }
  ok("every call starts on the first key with quota left, never a rotating one", starts.join(",") === "0,0,0", starts.join(","));

  // The day is shared by every process through the ledger file, which holds
  // fingerprints of the keys, never the keys.
  const dir = mkdtempSync(join(tmpdir(), "gemini-day-"));
  try {
    const file = join(dir, "day.json");
    const keys = ["key-one-secret", "key-two-secret"];
    await createRotation(["alpha", "beta"], 2, dayLedger(file, keys, () => Date.now()))("complete", undefined, async (_m, k) => {
      if (k === 0) throw perDay;
      return "ok";
    });
    const later: string[] = [];
    await createRotation(["alpha", "beta"], 2, dayLedger(file, keys, () => Date.now()))("complete", undefined, async (m, k) => {
      later.push(`${m}#${k}`);
      return "ok";
    });
    ok("a spent day carries to the next process through the ledger, which opens on key 2", later.join(" ") === "alpha#1", later.join(" "));
    ok("the ledger holds fingerprints, never a key", !readFileSync(file, "utf8").includes("secret"), readFileSync(file, "utf8").slice(0, 80));
    ok("a new Pacific day opens the first key again", !dayLedger(file, keys, () => Date.now() + 86_400_000).spent("alpha", 0), "alpha#0 still spent tomorrow");
    // Several processes keep one ledger: none trips over another's write.
    const writer = `import { dayLedger } from ${JSON.stringify(new URL("./gemini-llm.ts", import.meta.url).href)};
      const ledger = dayLedger(${JSON.stringify(file)}, ["key-one-secret"], () => Date.now());
      for (let i = 0; i < 150; i += 1) ledger.spend(process.argv[1] + i, 0);`;
    const runs = await Promise.allSettled(["alpha", "beta", "gamma"].map((name) => promisify(execFile)(process.execPath, [...process.execArgv, "--input-type=module", "-e", writer, name])));
    ok("three processes write the ledger at once", runs.every((run) => run.status === "fulfilled"), runs.map((run) => (run.status === "rejected" ? String(run.reason).slice(-300) : "")).join("\n"));
    ok("and leave it whole, with nothing beside it", dayLedger(file, keys, () => Date.now()).spent("alpha149", 0) || dayLedger(file, keys, () => Date.now()).spent("beta149", 0) || dayLedger(file, keys, () => Date.now()).spent("gamma149", 0), readFileSync(file, "utf8").slice(0, 80));
    ok("no part-written file stays", readdirSync(dir).join() === "day.json", readdirSync(dir).join());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  let allSpent: unknown;
  await createRotation(["alpha"], 2, fresh(2))("complete", undefined, async () => {
    throw perDay;
  }).catch((e: unknown) => { allSpent = e; });
  ok("every model spent on every key is GeminiDaySpent, a GeminiExhausted, and says so",
    allSpent instanceof GeminiDaySpent && allSpent instanceof GeminiExhausted && String(allSpent).includes("spent its day"), String(allSpent).slice(0, 120));

  // @google/genai 3 defaults to the v1 API; the engine stays on v1beta, where
  // the preview models and JSON-schema output are served. The SDK's own
  // request is read off a stubbed fetch.
  {
    const realFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(input instanceof Request ? input.url : String(input));
      return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      await createGeminiLlm({ apiKeys: ["test-key"], models: ["gemini-x"] }).complete({ prompt: "hi" });
    } finally {
      globalThis.fetch = realFetch;
    }
    ok("calls go to the v1beta API", /\/v1beta\/models\/gemini-x:generateContent/.test(urls[0] ?? ""), urls[0] ?? "(no call)");
  }

  ok("only Gemma has the small token budget, so a big prompt keeps Gemini 4 Hydrogen ahead",
    isBigBudget("gemini-4-hydrogen") && isBigBudget("gemini-3.8-flash") && !isBigBudget("gemma-4-31b-it"),
    `hydrogen=${isBigBudget("gemini-4-hydrogen")} flash=${isBigBudget("gemini-3.8-flash")} gemma=${isBigBudget("gemma-4-31b-it")}`);

  // A small call has a limit of its own, for all the tries of a model together: the SDK sends a request that timed out
  // again, and a tag waited ten minutes, twice the ring's five (2026-12-29). Then the next model is asked.
  {
    const real = globalThis.fetch;
    const asked: string[] = [];
    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const { url, signal } = input instanceof Request ? input : new Request(String(input), init);
      asked.push(/models\/([^:]+):/.exec(url)?.[1] ?? url);
      if (asked.at(-1) === "hung") {
        // A real request's open connection keeps Node running until the limit; its stand-in needs a timer.
        const connection = setInterval(() => {}, 50);
        return new Promise((_, reject) => { signal.addEventListener("abort", () => { clearInterval(connection); reject(signal.reason as Error); }); });
      }
      return Response.json({ candidates: [{ content: { role: "model", parts: [{ text: '{"tag":"cuba"}' }] } }] });
    };
    try {
      const llm = createGeminiLlm({ apiKeys: ["test-key"], models: ["hung", "next"], answerWithinMs: 200 });
      const began = Date.now();
      const tag = await llm.completeStructured({ messages: [{ role: "user", content: "hi" }], schema: z.object({ tag: z.string() }), schemaName: "story_tags" });
      ok("a model that hangs costs the call its limit once, and the next one answers",
        tag.tag === "cuba" && JSON.stringify(asked) === '["hung","next"]' && Date.now() - began < 3_000, `${JSON.stringify(asked)} in ${Date.now() - began} ms`);
    } finally {
      globalThis.fetch = real;
    }
  }

  // The SDK's clients, one a key, for a host that sends requests this client has no words for (pictures, a raw schema).
  {
    const real = globalThis.fetch;
    const asked: string[] = [];
    globalThis.fetch = async (input: string | URL | Request): Promise<Response> => {
      asked.push(input instanceof Request ? input.url : String(input));
      return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] }), { status: 200, headers: { "content-type": "application/json" } });
    };
    try {
      const ring = createRing(["key-one", "key-two"]);
      const answer = await ring[1].models.generateContent({ model: "gemini-x", contents: "hi" });
      ok("a ring holds one client a key, on v1beta, where the preview models are", ring.length === 2 && answer.text === "ok" && /\/v1beta\/models\/gemini-x:generateContent/.test(asked[0]), `${ring.length} ${asked.join()}`);
    } finally {
      globalThis.fetch = real;
    }
  }

  process.stdout.write(failures ? `\n${failures} FAILED\n` : "\ngemini-llm checks: all green\n");
  if (failures) process.exit(1);
}

main().catch((err: unknown) => {
  process.stderr.write(`gemini-llm.checks failed: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
