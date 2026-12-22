import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { queryExecutor } from "../../src/core/queryEngine.ts";

// Permit a clean-room build check without replacing a working public bundle.
const outDir = process.env.DATAFUSION_WASM_OUT_DIR;
const bindings = outDir
  ? pathToFileURL(join(outDir, "plan_query_engine"))
  : new URL("../../public/datafusion/plan_query_engine", import.meta.url);
if (!existsSync(new URL(`${bindings.href}_bg.wasm`)))
  throw new Error(
    "DataFusion is not built. Run `npm run build:wasm` or set DATAFUSION_WASM_OUT_DIR.",
  );
const { default: init, query_sql } = await import(`${bindings.href}.js`);
await init({
  module_or_path: readFileSync(new URL(`${bindings.href}_bg.wasm`)),
});

/** Instantiate the browser bindings in Node. */
export const executeQuery = queryExecutor(query_sql);
