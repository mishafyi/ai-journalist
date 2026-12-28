/**
 * Every entry of the package loads in plain Node, which reads TypeScript by
 * itself since 22.18: a relative import carries its extension, and a JSON
 * import its type.
 *
 *   npx tsx plain-node.checks.ts
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { z } from "zod";

const Package = z.object({ exports: z.record(z.string(), z.string()) });
const entries = Object.values(Package.parse(JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))).exports).filter((file) => file.endsWith(".ts"));

if (process.features.typescript === false || process.features.typescript === undefined) {
  process.stdout.write(`SKIP Node ${process.version} does not read TypeScript\n`);
} else {
  const load = `for (const file of ${JSON.stringify(entries)}) {
    await import(new URL(file, ${JSON.stringify(import.meta.url)})).catch((err) => { console.error(file, String(err)); process.exitCode = 1; });
  }`;
  execFileSync(process.execPath, ["--input-type=module", "-e", load], { stdio: "inherit" });
  process.stdout.write(`plain-node checks: all ${entries.length} entries load\n`);
}
