#!/usr/bin/env node
/**
 * The `ai-journalist` executable.
 *
 * Plain JavaScript on purpose, and a shim rather than the CLI itself.
 *
 * This package ships raw TypeScript, and plain Node reads none inside
 * `node_modules`, where the package is installed: its own type-stripping
 * (22.18 and later) stops at that door.
 *
 * So this shim registers `tsx`'s ESM loader, then imports the real CLI. `tsx`
 * is an OPTIONAL dependency: installed by default, so `npx ai-journalist`
 * works with no setup, and skippable for library consumers who bundle the
 * engine themselves and should not pay ~11 MB for a CLI they never run. If it
 * is missing we say exactly that, instead of failing with a module-resolution
 * stack trace.
 */
let register;
try {
  ({ register } = await import("tsx/esm/api"));
} catch {
  process.stderr.write(
    [
      "ai-journalist: the CLI needs `tsx` to run.",
      "",
      "It normally installs automatically. If you installed with --no-optional",
      "or --omit=optional, add it:",
      "",
      "    npm i tsx",
      "",
      "Why: this package ships TypeScript source, which plain Node does not read",
      "inside node_modules. The library itself is unaffected — bundle it or",
      "import it through tsx as usual.",
      "",
    ].join("\n"),
  );
  process.exit(1);
}

const unregister = register();
try {
  const { main } = await import("./main.ts");
  await main(process.argv);
} finally {
  await unregister();
}
