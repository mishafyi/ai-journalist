import { createHeadlineMatcher } from "./matching.ts";
import { EmbeddingUnavailable } from "./ports.ts";
import type { Embedder } from "./ports.ts";

async function main(): Promise<void> {
  let failures = 0;
  const ok = (name: string, cond: boolean, detail: string): void => {
    if (cond) process.stdout.write(`PASS ${name}\n`);
    else {
      failures += 1;
      process.stdout.write(`FAIL ${name} — ${detail}\n`);
    }
  };

  // No embedder: trigrams are the scoring method, not a fallback.
  const tri = createHeadlineMatcher({});
  const hit = await tri.match(
    "Senate passes sweeping tariff bill after marathon session",
    ["Senate passes tariff bill after marathon session", "Local team wins championship"],
    0.35,
  );
  ok("trigram: matching headline wins", hit !== null && hit.index === 0, JSON.stringify(hit));
  ok("trigram: unrelated stays below threshold",
    (await tri.match("Senate passes tariff bill", ["Recipe: perfect sourdough"], 0.35)) === null,
    "expected null");

  // Embedder path: orthogonal fake vectors → exact control of scores, ONE call.
  let embedCalls = 0;
  const fake: Embedder = {
    async embed(texts: string[]): Promise<number[][]> {
      embedCalls += 1;
      // probes and MATCH-prefixed candidates align on [1,0]; everything else
      // is orthogonal [0,1] — exact score control for both match and matchAny.
      return texts.map((t) => (t.startsWith("probe") || t.startsWith("MATCH") ? [1, 0] : [0, 1]));
    },
  };
  const emb = createHeadlineMatcher({ embedder: fake });
  const h2 = await emb.match("probe", ["MATCH close headline", "far headline"], 0.62);
  ok("embedder: cosine picks the aligned vector", h2 !== null && h2.index === 0 && h2.score > 0.99, JSON.stringify(h2));
  ok("embedder: one embed call per match", embedCalls === 1, String(embedCalls));

  embedCalls = 0;
  const hits = await emb.matchAny(["probe one", "probe two"], ["MATCH a", "far b", "MATCH c"], 0.62);
  ok("matchAny: returns every candidate ≥ threshold with max-across-probes score",
    hits.length === 2 && hits[0].index === 0 && hits[1].index === 2, JSON.stringify(hits));
  ok("matchAny: ONE embed call total", embedCalls === 1, String(embedCalls));
  ok("empty candidates → null / []",
    (await emb.match("p", [], 0.5)) === null && (await emb.matchAny(["p"], [], 0.5)).length === 0,
    "empties");

  if (failures > 0) {
    process.exitCode = 1;
    return;
  }

  // ── Vector cache: the index is embedded ONCE per matcher, not per story.
  {
    let textsEmbedded = 0;
    const counting = {
      async embed(texts: string[]): Promise<number[][]> {
        textsEmbedded += texts.length;
        return texts.map((t) => [t.length % 7, (t.length * 3) % 5, t.charCodeAt(0) % 11]);
      },
    };
    const m = createHeadlineMatcher({ embedder: counting });
    const idx = Array.from({ length: 50 }, (_, i) => `Index headline number ${i}`);
    await m.matchAny(["probe one"], idx, 0.99);
    const afterFirst = textsEmbedded;
    await m.matchAny(["probe two"], idx, 0.99);
    await m.matchAny(["probe three"], idx, 0.99);
    ok("the index is embedded once, not once per story",
      afterFirst === 51 && textsEmbedded === 53,
      `first=${afterFirst} total=${textsEmbedded}`);
    await m.matchAny(["probe two"], idx, 0.99);
    ok("a repeated probe costs nothing", textsEmbedded === 53, String(textsEmbedded));
  }

  // A model switch DURING a call (the embedder's second model taking over):
  // what was cached belongs to the old space, so every text is asked again in
  // the new one, and no comparison mixes two spaces.
  {
    let space = "one";
    const asked: string[][] = [];
    const switching: Embedder = {
      get space(): string {
        return space;
      },
      async embed(texts: string[]): Promise<number[][]> {
        asked.push([...texts]);
        const vecs = texts.map((t) => (space === "one" ? [1, 0] : t.startsWith("probe") || t.startsWith("MATCH") ? [0, 1] : [1, 0]));
        if (asked.length === 2) space = "two"; // the first model runs out inside the second call
        return vecs;
      },
    };
    const m = createHeadlineMatcher({ embedder: switching });
    await m.match("probe", ["MATCH a"], 0.5); // caches both in space one
    const hitTwo = await m.match("probe", ["MATCH a", "MATCH b"], 0.5);
    ok("a mid-call switch re-embeds the whole list in the new space",
      asked.length === 3 && asked[2].join("|") === "probe|MATCH a|MATCH b" && hitTwo !== null && hitTwo.score > 0.99,
      `${JSON.stringify(asked)} ${JSON.stringify(hitTwo)}`);
  }

  // An embedder that cannot answer is a failed match, not a different scorer.
  // Retry and key rotation live in the embedder; this file must not hide a
  // spent ring behind trigrams (those are the no-embedder mode only).
  {
    const spent: Embedder = {
      async embed() {
        throw new EmbeddingUnavailable("ring exhausted");
      },
    };
    const m = createHeadlineMatcher({ embedder: spent });
    let unavailable: unknown;
    try {
      await m.match("Fed holds rates steady", ["Federal Reserve holds interest rates steady", "Cricket scores"], 0.3);
    } catch (err: unknown) {
      unavailable = err;
    }
    ok("a spent embedder fails the match, it does not score with trigrams",
      unavailable instanceof EmbeddingUnavailable,
      String(unavailable));

    const broken: Embedder = { async embed() { throw new TypeError("malformed request"); } };
    const m2 = createHeadlineMatcher({ embedder: broken });
    let typed: unknown;
    try {
      await m2.match("a", ["a"], 0.3);
    } catch (err: unknown) {
      typed = err;
    }
    ok("a real embedder error propagates, never re-scored",
      typed instanceof TypeError, String(typed));
  }

  if (failures > 0) {
    process.exitCode = 1;
    process.stdout.write(`matching checks: ${failures} failed\n`);
    return;
  }
  process.stdout.write("matching checks: all green\n");
}

main().catch((err: unknown) => {
  process.stderr.write(`matching.checks failed: ${String(err)}\n`);
  process.exit(1);
});

