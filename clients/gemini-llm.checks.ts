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
import { createRotation, FREE_MODELS, isBigBudget, SERVER_ERROR_RETRY, untilPacificMidnight } from "./gemini-llm";
process.env.GEMINI_RING_START = "0"; // the checks reason about "the next key" from key 1
import { describeError } from "./trace";

let failures = 0;
const ok = (name: string, cond: boolean, detail: string): void => {
  if (cond) process.stdout.write(`PASS ${name}\n`);
  else {
    failures += 1;
    process.stdout.write(`FAIL ${name} — ${detail}\n`);
  }
};

/** A 429 shaped like the one the free tier actually returns. */
const rateLimited = (seconds: number): Error =>
  new Error(`{"error":{"code":429,"message":"Quota exceeded","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"${seconds}s"}]}}`);

/** The Flash models' two limits as Google sends them (captured 2026-09-19 on
 *  gemini-3-flash): both 429 with a short retryDelay; only the quotaId differs. */
const perMinute = new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.QuotaFailure","violations":[{"quotaId":"GenerateRequestsPerMinutePerProjectPerModel-FreeTier","quotaValue":"5"}]},{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"24s"}]}}');
const perDay = new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.QuotaFailure","violations":[{"quotaId":"GenerateRequestsPerDayPerProjectPerModel-FreeTier","quotaValue":"20"}]},{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"18s"}]}}');

async function limitChecks(): Promise<void> {
  ok("03:00 PDT is 21 hours before the daily reset",
    untilPacificMidnight(Date.parse("2026-09-19T10:00:00Z")) === 21 * 3_600_000,
    String(untilPacificMidnight(Date.parse("2026-09-19T10:00:00Z"))));
  // Key 0 refuses with `refusal`; a minute later — past both retryDelays —
  // is key 0 asked again? A spent minute: yes. A spent day: never.
  const askedAgainAfterAMinute = async (refusal: Error): Promise<boolean> => {
    const realNow = Date.now;
    let keys: number[] = [];
    const rotate = createRotation(["flash"], 2);
    const send = async (_model: string, key: number): Promise<string> => {
      keys.push(key);
      if (key === 0 && keys.filter((k) => k === 0).length === 1) throw refusal;
      return "ok";
    };
    await rotate("first", undefined, send);
    try {
      Date.now = () => realNow() + 60_000;
      keys = [];
      await rotate("second", undefined, send);
      await rotate("third", undefined, send);
    } finally {
      Date.now = realNow;
    }
    return keys.includes(0);
  };
  ok("a spent minute is asked again once its delay has passed", await askedAgainAfterAMinute(perMinute), "key 0 never asked again");
  ok("a spent day is not asked again the same run, whatever its retryDelay says", !(await askedAgainAfterAMinute(perDay)), "key 0 asked again");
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
  const rotate = createRotation(models, 1);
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

  // A real error is a bug, not a budget: it must surface at once rather than
  // being masked by a tour of every remaining model and key.
  asked = [];
  let raised = "";
  await createRotation(models, 1)("complete", undefined, async (m) => {
    asked.push(m);
    throw new Error("400 INVALID_ARGUMENT: schema is malformed");
  }).catch((e: unknown) => { raised = String(e); });
  ok("a non-limit error propagates at once and tries only one model",
    raised.includes("INVALID_ARGUMENT") && asked.length === 1, `${raised.slice(0, 50)} | ${asked.join(">")}`);

  // Everything limited → one clear error naming what was tried, never a hang
  // and never a silent empty answer.
  raised = "";
  await createRotation(["a-model", "b-model"], 1)("complete", undefined, async () => {
    throw rateLimited(0);
  }).catch((e: unknown) => { raised = String(e); });
  ok("all models exhausted → an error naming the candidates",
    raised.includes("a-model") && raised.includes("b-model") && raised.includes("every model failed"),
    raised.slice(0, 120));

  // A caller naming its own model is pinned: rotation must never move a
  // deliberate choice onto a different model behind the caller's back.
  asked = [];
  await createRotation(models, 1)("complete", "pinned-model", async (m) => {
    asked.push(m);
    throw rateLimited(0);
  }).catch(() => undefined);
  ok("an explicitly named model never rotates to another",
    asked.length > 0 && asked.every((m) => m === "pinned-model"), asked.join(">"));

  // A pinned LIST is tried in its own order and never leaves it (the Editor
  // names the Flash models: operator, 2026-09-19).
  asked = [];
  await createRotation(models, 1)("complete", "flash-a, flash-b", async (m) => {
    asked.push(m);
    throw rateLimited(0);
  }).catch(() => undefined);
  ok("a pinned list is tried in order and never leaves it",
    asked[0] === "flash-a" && asked.includes("flash-b") && asked.every((m) => m === "flash-a" || m === "flash-b"), asked.join(">"));

  // When everything is cooling it waits for the SOONEST expiry and then
  // succeeds, rather than failing while a model is seconds from ready.
  let attempt = 0;
  const waited = Date.now();
  const late = await createRotation(["only"], 1)("complete", undefined, async () => {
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
  await createRotation(["m"], 2)("complete", undefined, async () => {
    advanced += 1;
    if (advanced === 1) throw reset;
    return "ok";
  });
  ok("a socket code on the CAUSE is classified as retryable", advanced === 2, `attempts=${advanced}`);

  // ── transport failures ────────────────────────────────────────────────────
  // undici raises a bare `TypeError: fetch failed` for a dropped socket: no
  // status, no body, nothing for a status regex to match. Treating that as a
  // real fault killed five consecutive runs on 2026-09-03. It is the one error
  // a retry reliably fixes, and the next key is a fresh connection.
  const lines: string[] = [];
  let tries = 0;
  const recovered = await createRotation(["m"], 2, (l) => lines.push(l))(
    "complete",
    undefined,
    async () => {
      tries += 1;
      if (tries === 1) throw new TypeError("fetch failed");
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
  await createRotation(["m"], 2)("complete", undefined, async () => {
    throw new Error("400 INVALID_ARGUMENT: bad schema");
  }).catch((e: unknown) => { stillThrows = String(e); });
  ok("a malformed-request error is still surfaced, not retried",
    stillThrows.includes("INVALID_ARGUMENT"), stillThrows.slice(0, 60));

  // ── dead keys ─────────────────────────────────────────────────────────────
  // Keys get revoked and projects get disabled without warning. On 2026-09-05,
  // 4 of 12 read 401 "The bound service account is deleted or disabled", and
  // because that counted as a real fault the run died on whichever key the
  // ring happened to open on — with eight working keys untried behind it.
  const dead = new Error('{"error":{"code":401,"message":"The bound service account is deleted or disabled."}}');
  const tried: number[] = [];
  const survived = await createRotation(["m"], 4)("complete", undefined, async (_m, k) => {
    tried.push(k);
    if (k < 2) throw dead;
    return `served by key ${k}`;
  });
  ok("a dead key advances to the next key instead of failing the run",
    survived === "served by key 2" && tried.join(">") === "0>1>2", `${survived} | ${tried.join(">")}`);

  // It must not be confused with a rate limit in the log: one is "wait", the
  // other is "this key is gone and someone has to replace it".
  const deadLines: string[] = [];
  await createRotation(["m"], 2, (l) => deadLines.push(l))("complete", undefined, async () => {
    throw dead;
  }).catch(() => undefined);
  ok("a dead key is logged as one, not as a rate limit",
    deadLines.some((l) => l.includes("dead key")) && !deadLines.some((l) => l.includes("rate-limited")),
    deadLines.join(" | ").slice(0, 90));

  // REGRESSION (2026-09-08). Classification read the whole `describeError`
  // output, STACK INCLUDED, and every awaited SDK rejection carries
  // `at process.processTicksAndRejections (node:internal/process/task_queues)`
  // — which matches /INTERNAL/i in the 500 branch and swallowed every case
  // after it. Confirmed against a live 401: a revoked key came back as
  // "transport failure" on a 5-second cooldown instead of "dead key" parked
  // for an hour, so the ring re-probed a corpse a dozen times a minute. The
  // stack is pinned here rather than left to whatever V8 captures, so the case
  // cannot start passing by an accident of stack depth.
  const deadFromSdk = new Error("unused — the stack below is what gets read");
  deadFromSdk.stack =
    'ApiError: {"error":{"code":401,"message":"The bound service account is deleted or disabled.","status":"UNAUTHENTICATED"}}\n' +
    "    at throwErrorIfNotOK (file:///app/node_modules/@google/genai/dist/node/index.mjs:14090:30)\n" +
    "    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)";
  const sdkLines: string[] = [];
  await createRotation(["m"], 2, (l) => sdkLines.push(l))("complete", undefined, async () => {
    throw deadFromSdk;
  }).catch(() => undefined);
  ok("a node:internal stack frame must not turn a revoked key into a 500",
    sdkLines.some((l) => l.includes("dead key")) && !sdkLines.some((l) => l.includes("transport failure")),
    sdkLines.join(" | ").slice(0, 120));

  // A 500 from Google is Google failing, not our request being wrong. Left
  // unclassified it ended 254 runs in one day (2026-09-08).
  let after500 = 0;
  const past500 = await createRotation(["m"], 3)("complete", undefined, async () => {
    after500 += 1;
    if (after500 === 1) throw new Error('{"error":{"code":500,"message":"Internal error encountered.","status":"INTERNAL"}}');
    return "served";
  });
  ok("a 500 INTERNAL advances instead of killing the run",
    past500 === "served" && after500 === 2, `attempts=${after500}`);
  // And it is named as GOOGLE'S fault, not ours. It used to log as "transport
  // failure", which reads as a sick network and sent the next person
  // debugging it to look at the mini's connection instead of the model.
  const serverLines: string[] = [];
  await createRotation(["m"], 2, (l) => serverLines.push(l))("complete", undefined, async () => {
    throw new Error('{"error":{"code":500,"message":"Internal error encountered.","status":"INTERNAL"}}');
  }).catch(() => undefined);
  ok("a 500 is logged as a server error, not a transport failure",
    serverLines.some((l) => l.includes("server error")) && !serverLines.some((l) => l.includes("transport failure")),
    serverLines.join(" | ").slice(0, 120));

  // THE SDK DOES THE RETRYING, and only for Google's own faults. Its apiCall
  // opens `if (!retryOptions || …) return`, so a client that passes none —
  // as this one did — never retries at all whatever the documented defaults
  // say. A 429 must stay OUT: a spent key wants the next key now, not this
  // key after a backoff, which is the ring's whole job.
  ok("the SDK retries Google's own faults", [500, 502, 504].every((c) => SERVER_ERROR_RETRY.httpStatusCodes?.includes(c)),
    JSON.stringify(SERVER_ERROR_RETRY.httpStatusCodes));
  ok("the SDK never retries a refusal the ring should rotate away from",
    [429, 408, 503].every((c) => SERVER_ERROR_RETRY.httpStatusCodes?.includes(c) !== true),
    JSON.stringify(SERVER_ERROR_RETRY.httpStatusCodes));
  ok("the SDK is given a retryOptions object at all (without one it never retries)",
    (SERVER_ERROR_RETRY.attempts ?? 0) > 1, JSON.stringify(SERVER_ERROR_RETRY));

  // ── the key ring ──────────────────────────────────────────────────────────
  // Free-tier limits are per PROJECT, so a model refused on one project's key
  // is fine on the next one's. Exhausting a model's keys before moving off it
  // is what makes "gemma first" mean anything.
  const seen: string[] = [];
  const served = await createRotation(["alpha", "beta"], 3)("complete", undefined, async (m, k) => {
    seen.push(`${m}#${k}`);
    if (m === "alpha" && k < 2) throw rateLimited(30);
    return `${m}#${k}`;
  });
  ok("a model limited on one key is retried on the NEXT key, not abandoned",
    served === "alpha#2" && seen.join(" ") === "alpha#0 alpha#1 alpha#2", seen.join(" "));

  const seen2: string[] = [];
  await createRotation(["alpha", "beta"], 2)("complete", undefined, async (m, k) => {
    seen2.push(`${m}#${k}`);
    if (m === "alpha") throw rateLimited(30);
    return "beta served";
  });
  ok("only after EVERY key fails does it advance to the next model",
    seen2.join(" ") === "alpha#0 alpha#1 beta#0", seen2.join(" "));

  // Every call starting at key 0 would burn one project's daily quota while
  // the rest sat idle, so the ring advances its start point per call.
  const starts: number[] = [];
  const spread = createRotation(["m"], 4);
  for (let i = 0; i < 4; i += 1) {
    await spread("complete", undefined, async (_m, k) => {
      starts.push(k);
      return "ok";
    });
  }
  ok("consecutive calls start on different keys, spreading the daily count",
    new Set(starts).size === 4, starts.join(","));

  ok("only Gemma has the small token budget, so a big prompt keeps Gemini 4 Hydrogen ahead",
    isBigBudget("gemini-4-hydrogen") && isBigBudget("gemini-3.8-flash") && !isBigBudget("gemma-4-31b-it"),
    `hydrogen=${isBigBudget("gemini-4-hydrogen")} flash=${isBigBudget("gemini-3.8-flash")} gemma=${isBigBudget("gemma-4-31b-it")}`);

  process.stdout.write(failures ? `\n${failures} FAILED\n` : "\ngemini-llm checks: all green\n");
  if (failures) process.exit(1);
}

main().catch((err: unknown) => {
  process.stderr.write(`gemini-llm.checks failed: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
