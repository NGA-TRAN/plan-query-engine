import { readFile, writeFile } from "node:fs/promises";
import init, {
  optimizer_settings,
} from "../public/datafusion/plan_query_engine.js";

// Regenerate only on deliberate engine upgrades. Packaging independently
// compares the shipped catalog with the binding from the actual archive.
await init({
  module_or_path: await readFile("public/datafusion/plan_query_engine_bg.wasm"),
});
await writeFile(
  "src/core/optimizerSettings.json",
  JSON.stringify(JSON.parse(optimizer_settings()), null, 2) + "\n",
);
