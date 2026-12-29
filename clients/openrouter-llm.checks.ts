/**
 * Parity check for openrouter-llm.ts — proves the default `LlmClient` SHAPE works
 * against LIVE OpenRouter: dynamic top-weekly-free selection resolves + completes,
 * a pinned model completes, and the `usage()` counters advance.
 *
 *   npx tsx clients/openrouter-llm.checks.ts
 *
 * This makes REAL OpenRouter calls. It is ENVIRONMENT-tolerant by design: with no
 * `OPENROUTER_API_KEY`, or on any call failure (rate/spend limit, network, a
 * delisted model), it prints a SKIP line and exits 0 — the check's job is to prove
 * the client shape when a key is present, not to gate the task on a flaky network
 * call. Named *.checks.ts so vitest's `**​/*.test.ts` CI glob never picks it up.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import {
  createOpenRouterLlm,
  DEFAULT_MODEL,
  getTopFreeTextModels,
  resetModelCache,
} from "./openrouter-llm.ts";

/** Keyless: the real SDK against a local server, so what a structured request asks for is checked without OpenRouter. */
async function checkPreferredModel(): Promise<void> {
  const asked: Record<string, unknown>[] = [];
  const listed: string[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET") {
        listed.push(String(req.url));
        // A row as OpenRouter's API gave it on 2026-12-28, benchmarks aside.
        const model = (id: string): Record<string, unknown> => ({
          id, name: id, canonical_slug: id, hugging_face_id: "", is_open_weight: true, created: 1_792_076_662, description: "", context_length: 1_000_000,
          architecture: { modality: "text->text", input_modalities: ["text"], output_modalities: ["text"], tokenizer: "Other", instruct_type: null },
          pricing: { prompt: "0", completion: "0" }, top_provider: { context_length: 1_000_000, max_completion_tokens: 131_072, is_moderated: false }, per_request_limits: null,
          supported_parameters: ["structured_outputs", "temperature"], default_parameters: {}, supported_voices: null, knowledge_cutoff: null, expiration_date: null, links: { details: "/x" }, endpoints: ["/api/v1/chat/completions"],
        });
        res.end(JSON.stringify({ data: ["a/one:free", "best/writer:free", "b/two:free", "c/three:free"].map(model), total_count: 4, links: { next: null } }));
        return;
      }
      const request = JSON.parse(raw) as Record<string, unknown>;
      asked.push(request);
      res.setHeader("content-type", "text/event-stream");
      const chunk = (delta: Record<string, unknown>, rest: Record<string, unknown>): string => `data: ${JSON.stringify({ id: "gen-1", object: "chat.completion.chunk", created: 1, model: "a/one:free", choices: [{ index: 0, delta, finish_reason: null }], ...rest })}\n\n`;
      res.write(`: OPENROUTER PROCESSING\n\n${chunk({ role: "assistant", content: "", reasoning: "A river…" }, {})}`);
      const [{ content }] = request.messages as { content: string }[];
      if (content.startsWith("Never ends")) return;
      if (content === "Thinks for long.") {
        setTimeout(() => res.end(`${chunk({ content: '{"line":"The river rose."}' }, {})}data: [DONE]\n\n`), 2_500);
        return;
      }
      if (content === "Stops once." && asked.filter(({ messages }) => JSON.stringify(messages).includes("Stops once.")).length === 1) {
        res.end(chunk({ content: "" }, { error: { code: 502, message: "Provider disconnected" }, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] }));
        return;
      }
      res.end(`${chunk({ content: '{"line":"The river' }, {})}${chunk({ content: ' rose."}' }, {})}${chunk({ content: "" }, { usage: { prompt_tokens: 5, completion_tokens: 9, total_tokens: 14, completion_tokens_details: { reasoning_tokens: 4 } } })}data: [DONE]\n\n`);
    });
  });
  await new Promise<void>((up) => { server.listen(0, "127.0.0.1", up); });
  resetModelCache();
  const serverURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const llm = createOpenRouterLlm({ apiKey: "k", preferredModel: "best/writer:free", answerWithinMs: 20_000, serverURL });
  const write = (writer: typeof llm, content: string): Promise<{ line: string }> => writer.completeStructured({ messages: [{ role: "user", content }], schema: z.object({ line: z.string() }), schemaName: "script" });
  const out = await write(llm, "Write.");
  const again = await write(llm, "Stops once.");
  const began = Date.now();
  const late = await write(createOpenRouterLlm({ apiKey: "k", preferredModel: "best/writer:free", answerWithinMs: 400, serverURL }), "Never ends.").then(() => "answered", (e: unknown) => String(e));
  const took = Date.now() - began;
  // Another writer answered first: its caller stops it, long before its own limit.
  const other = new AbortController();
  setTimeout(() => other.abort(), 200);
  const stoppedAt = Date.now();
  const stopped = await write(createOpenRouterLlm({ apiKey: "k", preferredModel: "best/writer:free", answerWithinMs: 20_000, stop: other.signal, serverURL }), "Never ends, stopped.").then(() => "answered", (e: unknown) => String(e));
  const stoppedIn = Date.now() - stoppedAt;
  // As in production, where the library cuts a request at 120 seconds and an answer has ten minutes: read afresh, with a limit of one second.
  process.env.OPENROUTER_CALL_TIMEOUT_MS = "1000";
  const { createOpenRouterLlm: withShortCalls }: typeof import("./openrouter-llm.ts") = await import(`./openrouter-llm.ts?${Date.now()}`);
  delete process.env.OPENROUTER_CALL_TIMEOUT_MS;
  const thought = await write(withShortCalls({ apiKey: "k", preferredModel: "best/writer:free", answerWithinMs: 20_000, serverURL }), "Thinks for long.").then(({ line }) => line, (e: unknown) => String(e));
  const tries = (content: string): number => asked.filter(({ messages }) => JSON.stringify(messages).includes(content)).length;
  server.close();
  server.closeAllConnections();
  resetModelCache();
  const [request] = asked;
  const checks: [string, boolean][] = [
    ["a structured answer is parsed", out.line === "The river rose."],
    ["it tells which of the models named wrote the answer", llm.answeredBy() === "a/one:free"],
    ["one request names the preferred model first, then the week's best, three at most", JSON.stringify(request.models) === JSON.stringify(["best/writer:free", "a/one:free", "b/two:free"]) && tries("Write.") === 1],
    ["the answer is streamed, which OpenRouter keeps open while a model thinks for minutes", request.stream === true],
    ["its tokens are counted, the thinking ones too", llm.usage().requests === 2 && llm.usage().reasoningTokens === 8],
    ["an answer the provider stops half way is asked for again", again.line === "The river rose." && tries("Stops once.") === 2],
    ["an answer may take longer than the library gives one request", thought === "The river rose." && tries("Thinks for long.") === 1],
    ["one limit holds for all the tries of an answer", late !== "answered" && took < 5_000 && tries("Never ends.") === 1],
    ["a caller stops it before its limit, and nothing more is asked", stopped !== "answered" && stoppedIn < 5_000 && tries("Never ends, stopped.") === 1],
    ["only providers that take the schema are asked", (request.provider as { require_parameters?: boolean }).require_parameters === true],
    ["the ranking is of free models that give structured answers", listed.length === 5 && listed[0].includes("top-weekly") && listed[0].includes("structured_outputs")],
  ];
  for (const [name, passed] of checks) process.stdout.write(`${passed ? "PASS" : "FAIL"} ${name}\n`);
  if (checks.some(([, passed]) => !passed)) throw new Error(`preferred model: ${JSON.stringify([asked, listed])}`);
}

async function main(): Promise<void> {
  await checkPreferredModel();
  if (!process.env.OPENROUTER_API_KEY) {
    process.stdout.write("SKIP openrouter parity — OPENROUTER_API_KEY not set\n");
    return;
  }

  let failures = 0;
  const ok = (name: string, cond: boolean, detail: string): void => {
    if (cond) {
      process.stdout.write(`PASS ${name}\n`);
    } else {
      failures += 1;
      process.stdout.write(`FAIL ${name} — ${detail}\n`);
    }
  };

  // ── Dynamic selection — the default when `defaultModel` is omitted ──────────
  // The port's headline behaviour: pick the current top-weekly free model at
  // runtime so no single delisted model can break generation. Robust to any one
  // model being down (it advances past it), so this is the PRIMARY check, and it
  // also carries the usage-accounting assertions.
  try {
    // resetModelCache() exercises the test-only reset (proving it clears the
    // memo) and guarantees a FRESH ranking here rather than a memo left by an
    // earlier in-process caller.
    resetModelCache();
    const ranked = await getTopFreeTextModels();
    ok(
      "models.list returns at least one free text model",
      ranked.length > 0,
      `count=${ranked.length}`,
    );

    const auto = createOpenRouterLlm({}); // no defaultModel → dynamic selection
    const autoText = await auto.complete({
      system: "You are a terse assistant. Reply with a single word.",
      prompt: "Reply with the single word: pong",
      temperature: 0,
    });
    ok(
      "dynamic-selection completion is non-empty",
      autoText.trim().length > 0,
      `got ${JSON.stringify(autoText)}`,
    );
    ok(
      "usage recorded one request",
      auto.usage().requests === 1,
      `requests=${auto.usage().requests}`,
    );
    ok(
      "usage snapshot is a copy (mutating it does not affect the client)",
      (() => {
        const snap = auto.usage();
        snap.requests = 999;
        return auto.usage().requests === 1;
      })(),
      "mutation leaked into client totals",
    );
  } catch (err) {
    process.stdout.write(
      `SKIP dynamic parity — live list/call failed: ${
        err instanceof Error ? err.message : String(err)
      }\n`,
    );
  }

  // ── Pinned model — the backward-compatible path ─────────────────────────────
  // Tolerant: a pinned `DEFAULT_MODEL` can itself be delisted over time (the very
  // problem dynamic selection solves), so a failure here is a SKIP, not a FAIL.
  try {
    const pinnedText = await createOpenRouterLlm({
      defaultModel: DEFAULT_MODEL,
    }).complete({
      prompt: "Reply with the single word: pong",
      temperature: 0,
    });
    ok(
      "pinned-model completion is non-empty",
      pinnedText.trim().length > 0,
      `got ${JSON.stringify(pinnedText)}`,
    );
  } catch (err) {
    process.stdout.write(
      `SKIP pinned parity (${DEFAULT_MODEL}) — live call failed: ${
        err instanceof Error ? err.message : String(err)
      }\n`,
    );
  }

  process.stdout.write(failures ? `\n${failures} FAILED\n` : `\nALL passed\n`);
  if (failures) process.exit(1);
}

main().catch((err) => {
  // Unexpected (non-call) failure — surface it; do not mask a real bug as SKIP.
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
