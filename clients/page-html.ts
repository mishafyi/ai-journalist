/**
 * clients/page-html.ts — a page's own HTML through Firecrawl, for the pictures of a
 * page that refuses a plain request. Erasable types and no import from the engine: the
 * site's plain-node scripts read this file by its path.
 */
import { Firecrawl } from "firecrawl";

/** The page's HTML and the status its publisher answered with. */
export async function pageHtml(url: string, config: { apiKey: string; apiUrl: string }): Promise<{ status: number; html: string }> {
  const doc = await new Firecrawl(config).scrape(url, { formats: ["rawHtml"], proxy: "basic" });
  return { status: doc.metadata?.statusCode ?? 0, html: doc.rawHtml ?? "" };
}
