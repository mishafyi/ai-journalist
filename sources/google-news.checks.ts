import { readFileSync } from "node:fs";
import {
  dedupeTrending,
  fetchTopStoriesPage,
  GN_TOP_STORIES,
  GoogleNewsFetchError,
  googleNewsTopicPageUrl,
  NoTopStoriesError,
  parseTopStoriesPage,
  parseCoverageFeed,
  fetchSiteStories,
  fetchTopicStories,
  googleNewsSiteUrl,
  googleNewsTopicUrl,
  googleNewsTopUrl,
  GN_US,
  parseTopicStories,
  parseTrending,
  resolveCoverageUrl,
} from "./google-news.ts";

async function main(): Promise<void> {
  let failures = 0;
  const ok = (name: string, cond: boolean, detail: string): void => {
    if (cond) process.stdout.write(`PASS ${name}\n`);
    else {
      failures += 1;
      process.stdout.write(`FAIL ${name} — ${detail}\n`);
    }
  };

  const FIXTURE = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
<title>Top stories - Google News</title>
<item><title>Tariff bill passes Senate - BBC</title>
<link>https://news.google.com/rss/articles/CBMiAAA?oc=5</link>
<pubDate>Tue, 21 Jul 2026 00:34:47 GMT</pubDate>
<description>&lt;ol&gt;&lt;li&gt;&lt;a href="https://news.google.com/rss/articles/CBMiAAA?oc=5"&gt;Tariff bill passes Senate&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font color="#6f6f6f"&gt;BBC&lt;/font&gt;&lt;/li&gt;&lt;li&gt;&lt;a href="https://news.google.com/rss/articles/CBMiBBB?oc=5"&gt;Senate approves sweeping tariffs&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font color="#6f6f6f"&gt;CNN&lt;/font&gt;&lt;/li&gt;&lt;/ol&gt;</description></item>
<item><title>Storm hits coast - AP News</title>
<link>https://news.google.com/rss/articles/CBMiCCC?oc=5</link>
<description>&lt;a href="https://news.google.com/rss/articles/CBMiCCC?oc=5"&gt;Storm hits coast&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font color="#6f6f6f"&gt;AP News&lt;/font&gt;</description></item>
</channel></rss>`;

  const stories = await parseTrending(FIXTURE);
  ok("two stories, rank preserved in feed order",
    stories.length === 2 && stories[0].rank === 1 && stories[1].rank === 2, JSON.stringify(stories.map((s) => s.rank)));
  ok("lead headline strips the ' - Outlet' suffix; leadOutlet captured",
    stories[0].headline === "Tariff bill passes Senate" && stories[0].leadOutlet === "BBC",
    JSON.stringify({ h: stories[0].headline, o: stories[0].leadOutlet }));
  ok("coverage list parsed with outlet names",
    stories[0].coverage.length === 2 && stories[0].coverage[1].headline === "Senate approves sweeping tariffs" &&
      stories[0].coverage[1].outlet === "CNN",
    JSON.stringify(stories[0].coverage));
  ok("the lead's own Google News link is kept for decoding",
    stories[0].link === "https://news.google.com/rss/articles/CBMiAAA?oc=5", String(stories[0].link));
  ok("each coverage entry keeps its Google News link",
    stories[0].coverage.every((c) => (c.link ?? "").startsWith("https://news.google.com/rss/articles/")),
    JSON.stringify(stories[0].coverage));
  ok("single-link description (no <ol>) still yields one coverage entry",
    stories[1].coverage.length === 1 && stories[1].coverage[0].outlet === "AP News",
    JSON.stringify(stories[1].coverage));
  ok("edition URL carries hl/gl/ceid",
    googleNewsTopUrl(GN_US) === "https://news.google.com/rss?hl=en-US&gl=US&ceid=US%3Aen",
    googleNewsTopUrl(GN_US));

  // ── Topic feeds (tail supply) ─────────────────────────────────────────────

  ok("topic URL targets the section/topic path with hl/gl/ceid",
    googleNewsTopicUrl("WORLD", GN_US) ===
      "https://news.google.com/rss/headlines/section/topic/WORLD?hl=en-US&gl=US&ceid=US%3Aen",
    googleNewsTopicUrl("WORLD", GN_US));

  // Fixture pair-similarities verified against primitives.trigramSimilarity:
  // the two famine headlines score 0.81 (dupe), every cross pair ≤0.12.
  const WORLD_XML = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
<title>World - Latest - Google News</title>
<item><title>Ceasefire talks resume in Cairo - Reuters</title>
<link>https://news.google.com/rss/articles/CBMiWWW?oc=5</link>
<source url="https://www.reuters.com">Reuters</source>
<description>&lt;a href="https://news.google.com/rss/articles/CBMiWWW?oc=5"&gt;Ceasefire talks resume in Cairo&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font color="#6f6f6f"&gt;Reuters&lt;/font&gt;</description></item>
<item><title>UN warns of famine risk in Sudan - BBC</title>
<link>https://news.google.com/rss/articles/CBMiXXX?oc=5</link>
<source url="https://www.bbc.com">BBC</source>
<description>&lt;ol&gt;&lt;li&gt;&lt;a href="https://news.google.com/rss/articles/CBMiXXX?oc=5"&gt;UN warns of famine risk in Sudan&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font color="#6f6f6f"&gt;BBC&lt;/font&gt;&lt;/li&gt;&lt;li&gt;&lt;a href="https://news.google.com/rss/articles/CBMiYYY?oc=5"&gt;Sudan famine warning issued by UN&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font color="#6f6f6f"&gt;Al Jazeera&lt;/font&gt;&lt;/li&gt;&lt;/ol&gt;</description></item>
<item><title>Volcano erupts in Iceland - AP News</title>
<link>https://news.google.com/rss/articles/CBMiZZZ?oc=5</link>
<description>&lt;a href="https://news.google.com/rss/articles/CBMiZZZ?oc=5"&gt;Volcano erupts in Iceland&lt;/a&gt;</description></item>
</channel></rss>`;
  const BUSINESS_XML = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
<title>Business - Latest - Google News</title>
<item><title>Dow closes above 50,000 - a new record</title>
<link>https://news.google.com/rss/articles/CBMiBBB?oc=5</link>
<source url="https://www.cnbc.com">CNBC</source></item>
<item><title>UN warns famine risk grows in Sudan - Al Jazeera</title>
<link>https://news.google.com/rss/articles/CBMiCCC?oc=5</link>
<source url="https://www.aljazeera.com">Al Jazeera</source>
<description>&lt;a href="https://news.google.com/rss/articles/CBMiCCC?oc=5"&gt;UN warns famine risk grows in Sudan&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font color="#6f6f6f"&gt;Al Jazeera&lt;/font&gt;</description></item>
</channel></rss>`;

  const world = await parseTopicStories(WORLD_XML);
  ok("topic title strips ' - Outlet' when it matches the <source> tag",
    world[0].headline === "Ceasefire talks resume in Cairo" && world[0].leadOutlet === "Reuters",
    JSON.stringify({ h: world[0].headline, o: world[0].leadOutlet }));
  ok("topic item with a coverage cluster keeps every entry",
    world[1].coverage.length === 2 && world[1].coverage[1].outlet === "Al Jazeera",
    JSON.stringify(world[1].coverage));
  ok("no <source> tag → title kept whole, outlet empty",
    world[2].headline === "Volcano erupts in Iceland - AP News" && world[2].leadOutlet === "",
    JSON.stringify({ h: world[2].headline, o: world[2].leadOutlet }));

  const business = await parseTopicStories(BUSINESS_XML);
  ok("suffix that is NOT the <source> outlet is real headline text — kept",
    business[0].headline === "Dow closes above 50,000 - a new record" && business[0].leadOutlet === "CNBC",
    JSON.stringify({ h: business[0].headline, o: business[0].leadOutlet }));
  ok("no description → the item covers itself",
    business[0].coverage.length === 1 && business[0].coverage[0].outlet === "CNBC",
    JSON.stringify(business[0].coverage));

  const fakeFetch = (routes: Record<string, string>): typeof fetch =>
    (async (input: unknown): Promise<Response> => {
      const body = routes[String(input)];
      if (body === undefined) return new Response("not found", { status: 404 });
      return new Response(body, { status: 200 });
    }) as typeof fetch;

  const topicRoutes = {
    [googleNewsTopicUrl("WORLD", GN_US)]: WORLD_XML,
    [googleNewsTopicUrl("BUSINESS", GN_US)]: BUSINESS_XML,
  };
  const merged = await fetchTopicStories({
    edition: GN_US, topics: ["WORLD", "BUSINESS"], limit: 10, dedupeThreshold: 0.55,
    fetchImpl: fakeFetch(topicRoutes),
  });
  ok("round-robin interleave: WORLD[0], BUSINESS[0], WORLD[1], … re-ranked 1..n",
    merged.length === 4 &&
      merged[0].headline === "Ceasefire talks resume in Cairo" &&
      merged[1].headline === "Dow closes above 50,000 - a new record" &&
      merged[2].headline === "UN warns of famine risk in Sudan" &&
      merged[3].headline === "Volcano erupts in Iceland - AP News" &&
      merged.every((s, i) => s.rank === i + 1),
    JSON.stringify(merged.map((s) => `${s.rank}:${s.headline}`)));
  ok("cross-feed near-duplicate collapses to the FIRST occurrence (0.81 ≥ 0.55)",
    merged.every((s) => s.headline !== "UN warns famine risk grows in Sudan"),
    JSON.stringify(merged.map((s) => s.headline)));

  const logged: string[] = [];
  const partial = await fetchTopicStories({
    edition: GN_US, topics: ["WORLD", "BUSINESS"], limit: 10, dedupeThreshold: 0.55,
    fetchImpl: fakeFetch({ [googleNewsTopicUrl("WORLD", GN_US)]: WORLD_XML }),
    log: (line) => logged.push(line),
  });
  ok("a dead topic feed logs FAILED and never kills the others (newswire rule)",
    partial.length === 3 && logged.some((l) => l.includes("topic feed FAILED BUSINESS")),
    JSON.stringify({ n: partial.length, logged }));

  // ── Site feeds (per-newspaper trending) ───────────────────────────────────

  const GN_FR = { hl: "fr", gl: "FR", ceid: "FR:fr" };
  ok("site URL: search RSS with encoded site:+when:1d query and hl/gl/ceid",
    googleNewsSiteUrl({ domain: "lemonde.fr", edition: GN_FR }) ===
      "https://news.google.com/rss/search?q=site%3Alemonde.fr%20when%3A1d&hl=fr&gl=FR&ceid=FR%3Afr",
    googleNewsSiteUrl({ domain: "lemonde.fr", edition: GN_FR }));

  const siteA = { domain: "worldpaper.test", edition: GN_US };
  const siteB = { domain: "bizpaper.test", edition: GN_US };
  const siteDead = { domain: "dead.test", edition: GN_US };
  const siteLogged: string[] = [];
  const siteStories = await fetchSiteStories({
    sites: [siteA, siteB, siteDead],
    limit: 10, dedupeThreshold: 0.55,
    fetchImpl: fakeFetch({
      [googleNewsSiteUrl(siteA)]: WORLD_XML,
      [googleNewsSiteUrl(siteB)]: BUSINESS_XML,
    }),
    log: (l) => siteLogged.push(l),
  });
  ok("site feeds interleave, dedupe and re-rank like topic feeds",
    siteStories.length === 4 &&
      siteStories[0].headline === "Ceasefire talks resume in Cairo" &&
      siteStories[1].headline === "Dow closes above 50,000 - a new record" &&
      siteStories.every((s, i) => s.rank === i + 1),
    JSON.stringify(siteStories.map((s) => `${s.rank}:${s.headline}`)));
  ok("a dead site feed logs FAILED and never kills the tail",
    siteLogged.length === 1 && siteLogged[0].includes("site feed FAILED dead.test"),
    JSON.stringify(siteLogged));

  const prioritized = dedupeTrending(
    [
      { rank: 7, headline: "Senate passes the tariff bill", leadOutlet: "BBC", coverage: [] },
      { rank: 1, headline: "Tariff bill passes the Senate", leadOutlet: "CNN", coverage: [] },
    ],
    0.55,
  );
  ok("dedupeTrending keeps the earlier entry on a near-dupe (0.93) and re-ranks",
    prioritized.length === 1 && prioritized[0].leadOutlet === "BBC" && prioritized[0].rank === 1,
    JSON.stringify(prioritized));

  // ── Coverage lookup: the <source url> attribute is the whole point ────────
  // rss-parser flattens <source url="…">Reuters</source> to "Reuters" and
  // drops the url, which silently returned an empty cluster for every story.
  const COVERAGE_XML = `<?xml version="1.0"?><rss version="2.0"><channel>
<item><title>5 shot, 1 killed at a Lexington park, police say - Lexington Herald Leader</title>
<link>https://news.google.com/rss/articles/CBMiSTUB?oc=5</link>
<source url="https://www.kentucky.com">Lexington Herald Leader</source></item>
<item><title><![CDATA[Arrest made in shooting that killed 1 - NBC News]]></title>
<source url="https://www.nbcnews.com">NBC News</source></item>
<item><title>Dow up 300 - a record - CNBC</title>
<source url="https://www.cnbc.com">CNBC</source></item>
<item><title>Duplicate outlet, second story - NBC News</title>
<source url="https://www.nbcnews.com">NBC News</source></item>
<item><title>No source tag here</title></item>
</channel></rss>`;
  const cov = await parseCoverageFeed(COVERAGE_XML);
  ok("the source url attribute survives (via rss-parser keepArray)",
    cov.length === 3 && cov[0].host === "kentucky.com" && cov[0].outlet === "Lexington Herald Leader",
    JSON.stringify(cov));
  ok("the ' - Outlet' suffix is stripped from the headline",
    cov[0].headline === "5 shot, 1 killed at a Lexington park, police say", cov[0].headline);
  ok("CDATA titles are decoded",
    cov[1].headline === "Arrest made in shooting that killed 1", cov[1].headline);
  ok("a hyphen inside real headline text survives",
    cov[2].headline === "Dow up 300 - a record", cov[2].headline);
  ok("one page per outlet, and an item with no source tag is skipped",
    cov.filter((c) => c.host === "nbcnews.com").length === 1 && cov.length === 3, JSON.stringify(cov.map((c) => c.host)));
  ok("empty xml yields no coverage rather than throwing", (await parseCoverageFeed("")).length === 0, "");
  ok("malformed xml yields no coverage rather than throwing", (await parseCoverageFeed("<rss><chan")).length === 0, "");

  // A headline search often returns Google's own story cluster as the first
  // item: the description is the same <ol> the trending feed uses, ten
  // outlets already grouped. Later items are other search hits — follow-ups,
  // reactions — not that story's coverage. Measured 2026-09-20 on
  // "Trump says he is banning media outlets CNN, MS NOW, Politico from White
  // House": item 1 listed ABC/CNN/NYT/NPR/WaPo/Axios/Reuters/CBS/CNBC/The Hill;
  // item 8 was Barrasso on the same keywords.
  const CLUSTER_SEARCH_XML = `<?xml version="1.0"?><rss version="2.0"><channel>
<item><title>MS NOW, CNN, Politico reporters barred from White House after Trump announces ban - ABC News</title>
<link>https://news.google.com/rss/articles/CBMiLEAD?oc=5</link>
<source url="https://abcnews.com">ABC News</source>
<description>&lt;ol&gt;&lt;li&gt;&lt;a href="https://news.google.com/rss/articles/CBMiLEAD?oc=5"&gt;MS NOW, CNN, Politico reporters barred from White House after Trump announces ban&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font color="#6f6f6f"&gt;ABC News&lt;/font&gt;&lt;/li&gt;&lt;li&gt;&lt;a href="https://news.google.com/rss/articles/CBMiCNN?oc=5"&gt;Trump says he’s banning CNN, MS NOW and Politico from the White House&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font color="#6f6f6f"&gt;CNN&lt;/font&gt;&lt;/li&gt;&lt;li&gt;&lt;a href="https://news.google.com/rss/articles/CBMiNYT?oc=5"&gt;CNN, Politico and MS NOW Reporters Barred From White House&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font color="#6f6f6f"&gt;The New York Times&lt;/font&gt;&lt;/li&gt;&lt;/ol&gt;</description></item>
<item><title>Sen. John Barrasso says Trump isn’t violating the Constitution by banning reporters from the White House - NBC News</title>
<link>https://news.google.com/rss/articles/CBMiBARR?oc=5</link>
<source url="https://www.nbcnews.com">NBC News</source>
<description>&lt;a href="https://news.google.com/rss/articles/CBMiBARR?oc=5"&gt;Sen. John Barrasso says Trump isn’t violating the Constitution by banning reporters from the White House&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font color="#6f6f6f"&gt;NBC News&lt;/font&gt;</description></item>
</channel></rss>`;
  const clustered = await parseCoverageFeed(CLUSTER_SEARCH_XML);
  ok("a search hit that is a story cluster keeps every outlet in the <ol>",
    clustered.length === 3 &&
      clustered[0].outlet === "ABC News" && clustered[0].host === "abcnews.com" && clustered[0].stub.includes("CBMiLEAD") &&
      clustered[1].outlet === "CNN" && clustered[1].stub.includes("CBMiCNN") &&
      clustered[2].outlet === "The New York Times" && clustered[2].stub.includes("CBMiNYT"),
    JSON.stringify(clustered));
  ok("cluster siblings have no <source url>, so their host is empty until the stub is decoded",
    clustered[1].host === "" && clustered[2].host === "",
    JSON.stringify(clustered.slice(1)));
  ok("later search hits are not mixed in once a story cluster is present",
    clustered.every((c) => c.host !== "nbcnews.com" && !c.stub.includes("CBMiBARR")),
    JSON.stringify(clustered));

  // ── resolveCoverageUrl ────────────────────────────────────────────────────
  // Every branch is exercised against a FAKE fetch: the real endpoint is
  // private and unversioned, so a live call here would make the check a
  // weather report on Google rather than a test of this code.
  const STUB = "https://news.google.com/rss/articles/CBMiTESTblob123";
  const PAGE = '<c-wiz data-n-a-ts="1756900000" data-n-a-sg="AbCdEf123">x</c-wiz>';
  const RPC = `)]}'\n\n[["wrb.fr","Fbv4je","[\\"garturlres\\",\\"https://www.reuters.com/world/story-2026\\",1]"]]`;

  const stubFetch = (page: string, rpc: string, pageOk = true, rpcOk = true): typeof fetch =>
    (async (input: string | URL | Request) => {
      const url = String(input);
      const isRpc = url.includes("batchexecute");
      return new Response(isRpc ? rpc : page, { status: isRpc ? (rpcOk ? 200 : 429) : pageOk ? 200 : 503 });
    }) as unknown as typeof fetch;

  ok("a stub resolves to the publisher url",
    (await resolveCoverageUrl({ stub: STUB, edition: GN_US, fetchImpl: stubFetch(PAGE, RPC) })) ===
      "https://www.reuters.com/world/story-2026", "");
  ok("a link that is not an /articles/ stub resolves to \"\" without fetching",
    (await resolveCoverageUrl({ stub: "https://news.google.com/", edition: GN_US, fetchImpl: stubFetch(PAGE, RPC) })) === "", "");
  ok("a stub page with no signature resolves to \"\"",
    (await resolveCoverageUrl({ stub: STUB, edition: GN_US, fetchImpl: stubFetch("<html>nope</html>", RPC) })) === "", "");
  ok("a refused stub page resolves to \"\"",
    (await resolveCoverageUrl({ stub: STUB, edition: GN_US, fetchImpl: stubFetch(PAGE, RPC, false) })) === "", "");
  ok("a refused rpc resolves to \"\"",
    (await resolveCoverageUrl({ stub: STUB, edition: GN_US, fetchImpl: stubFetch(PAGE, RPC, true, false) })) === "", "");
  ok("an rpc answer carrying no url resolves to \"\"",
    (await resolveCoverageUrl({ stub: STUB, edition: GN_US, fetchImpl: stubFetch(PAGE, `)]}'\n\n[["wrb.fr","Fbv4je",null]]`) })) === "", "");
  // The endpoint is private: when it changes, it must degrade to the search
  // fallback, never take a run down with it.
  ok("a throwing transport resolves to \"\" rather than propagating",
    (await resolveCoverageUrl({
      stub: STUB,
      edition: GN_US,
      fetchImpl: (async () => { throw new Error("network gone"); }) as unknown as typeof fetch,
    })) === "", "");
  ok("the coverage feed keeps each item's stub link for the resolver",
    (await parseCoverageFeed(COVERAGE_XML)).every((c) => typeof c.stub === "string"), "");

  // ── The Top Stories page (news.google.com/topics/…, which robots.txt allows).
  // Fixture: the page saved 2026-12-08, its three data blocks cut to three stories.
  const TOP_PAGE = readFileSync(new URL("./fixtures/gn-top-stories.html", import.meta.url), "utf8");
  const topPage = parseTopStoriesPage(TOP_PAGE);
  ok("the page's stories parse, in page order", topPage.length === 3 && topPage.map((s) => s.rank).join(",") === "1,2,3", JSON.stringify(topPage.map((s) => s.rank)));
  ok("each story carries Google's story id", topPage.every((s) => (s.storyId ?? "").startsWith("CAAq")), JSON.stringify(topPage.map((s) => s.storyId)));
  ok("the first story has several outlets", (topPage[0]?.coverage.length ?? 0) >= 2, String(topPage[0]?.coverage.length));
  const topEntries = topPage.flatMap((s) => s.coverage);
  ok("every article links its publisher, never Google",
    topEntries.every((c) => /^https:\/\/(?!news\.google\.com)/.test(c.url ?? "")), JSON.stringify(topEntries.map((c) => c.url)));
  ok("every article has its headline, outlet and time",
    topEntries.every((c) => c.headline !== "" && c.outlet !== "" && typeof c.publishedAt === "number"), JSON.stringify(topEntries.slice(0, 2)));
  ok("a story's headline and lead outlet come from the page", topPage.every((s) => s.headline !== "" && s.leadOutlet !== ""), JSON.stringify(topPage.map((s) => [s.headline, s.leadOutlet])));
  let topThrew = false;
  try {
    parseTopStoriesPage("<html></html>");
  } catch (err: unknown) {
    topThrew = err instanceof NoTopStoriesError;
  }
  ok("a page with no stories throws, never returns an empty list", topThrew, "");
  ok("the page URL is the /topics/ path robots.txt allows",
    googleNewsTopicPageUrl(GN_TOP_STORIES, GN_US) === "https://news.google.com/topics/CAAqJggKIiBDQkFTRWdvSUwyMHZNRFZxYUdjU0FtVnVHZ0pWVXlnQVAB?hl=en-US&gl=US&ceid=US%3Aen",
    googleNewsTopicPageUrl(GN_TOP_STORIES, GN_US));
  let topSent: { url: string; ua: string } = { url: "", ua: "" };
  const topFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    topSent = { url: String(input), ua: new Headers(init?.headers).get("user-agent") ?? "" };
    return new Response(TOP_PAGE, { status: 200 });
  }) as typeof fetch;
  const topFetched = await fetchTopStoriesPage({ topicId: GN_TOP_STORIES, edition: GN_US, fetchImpl: topFetch, userAgent: "LorienTimes/1.0 (+https://lorientimes.com)" });
  ok("the fetch reads the page with the agent it is given", topFetched.length === 3 && topSent.url === googleNewsTopicPageUrl(GN_TOP_STORIES, GN_US) && topSent.ua === "LorienTimes/1.0 (+https://lorientimes.com)", JSON.stringify(topSent));
  let topRefused: unknown = null;
  try {
    await fetchTopStoriesPage({ topicId: GN_TOP_STORIES, edition: GN_US, fetchImpl: (async (): Promise<Response> => new Response("busy", { status: 503 })) as typeof fetch, userAgent: "x" });
  } catch (err: unknown) {
    topRefused = err;
  }
  ok("a refused fetch throws GoogleNewsFetchError with the status and URL",
    topRefused instanceof GoogleNewsFetchError && topRefused.status === 503 && topRefused.url.startsWith("https://news.google.com/topics/"), String(topRefused));

  if (failures > 0) {
    process.exitCode = 1;
    process.stdout.write(`google-news checks: ${failures} failed\n`);
    return;
  }
  process.stdout.write("google-news checks: all green\n");
}

main().catch((err: unknown) => {
  process.stderr.write(`google-news.checks failed: ${String(err)}\n`);
  process.exit(1);
});
