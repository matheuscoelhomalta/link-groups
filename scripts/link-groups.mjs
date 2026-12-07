#!/usr/bin/env node
// Runs src/lib/cli.ts with Node's built-in TypeScript support. The extension's
// sources use extensionless relative imports, so resolve those to .ts files.
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    const extensionless =
      /^\.\.?\//.test(specifier) && !/\.[cm]?[jt]s$/.test(specifier);
    const result = nextResolve(
      extensionless ? `${specifier}.ts` : specifier,
      context,
    );
    return result.url.endsWith(".ts")
      ? { ...result, format: "module-typescript" }
      : result;
  },
});

const { main } = await import(new URL("../src/lib/cli.ts", import.meta.url));

try {
  const result = await main(process.argv.slice(2));
  console.log(
    typeof result === "string" ? result : JSON.stringify(result, null, 2),
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
