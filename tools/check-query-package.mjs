import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import { pathToFileURL, URL } from "node:url";
import { checkTeaching } from "./check-teaching.mjs";

// Test what a consumer receives, not the input directory or a source import.
const root = resolve(process.argv[2]);
const asset = (name) => new URL(name, pathToFileURL(root + "/"));
const files = (await readdir(root)).sort();
assert.deepEqual(files, [
  "LICENSE",
  "NOTICE",
  "README.md",
  "index.d.ts",
  "index.js",
  "manifest.json",
  "package.json",
  "plan_query_engine.js",
  "plan_query_engine_bg.wasm",
  "queryApi.d.ts",
  "worker.js",
]);
for (const file of files) {
  const content = await readFile(asset(file));
  for (const marker of [
    "/Users/",
    "/home/",
    process.cwd(),
    "sourceMappingURL=",
    "tpch-0.001",
    "query_ipc",
    "partsupp",
  ]) {
    assert.ok(
      !content.includes(marker),
      `Unexpected path, map or unsupported dataset in ${file}`,
    );
  }
}
const pkg = JSON.parse(await readFile(asset("package.json"), "utf8"));
assert.equal(pkg.name, "plan-query-engine");
assert.equal(pkg.private, true);
assert.equal(pkg.license, "Apache-2.0");
assert.deepEqual(
  await readFile(asset("README.md")),
  await readFile("README.md"),
);
assert.deepEqual(await readFile(asset("LICENSE")), await readFile("LICENSE"));
const notice = await readFile(asset("NOTICE"), "utf8");
assert.ok(notice.startsWith(await readFile("NOTICE", "utf8")));
assert.match(notice, /Apache DataFusion/);
assert.match(notice, /Oliver Margetts/);
assert.match(notice, /compiler-builtins-0\.1\.160/);
execFileSync(
  "tsc",
  [
    "--noEmit",
    "--strict",
    "--module",
    "nodenext",
    "--types",
    "node",
    resolve(root, pkg.types),
  ],
  { stdio: "inherit" },
);
const manifest = JSON.parse(await readFile(asset("manifest.json"), "utf8"));
const runtime = await import(asset("index.js"));
assert.equal(runtime.apiVersion, 1);
assert.equal(runtime.apiVersion, manifest.apiVersion);
assert.equal(typeof runtime.createQueryEngine, "function");
for (const option of ["initializationTimeoutMs", "queryTimeoutMs"]) {
  assert.throws(() => runtime.createQueryEngine({ [option]: 0 }), {
    name: "RangeError",
    message: new RegExp(option),
  });
}
const datasets = runtime.listDatasets();
assert.deepEqual(
  datasets.map((d) => d.dataset),
  manifest.datasets,
);
assert.deepEqual(
  manifest.datasets.map((d) => d.id),
  ["tiny-shop", "bike-share", "medium-shop"],
);
const [shop, bike, medium] = datasets;
const wasm = await readFile(asset("plan_query_engine_bg.wasm"));
const bindings = await import(asset("plan_query_engine.js"));
const exports = await bindings.default({ module_or_path: wasm });
assert.equal(typeof exports.query_sql, "function");
assert.equal(typeof exports.query_arrow, "function");
assert.equal(typeof bindings.query_arrow, "function");
assert.deepEqual(
  runtime.listOptimizerSettings(),
  JSON.parse(bindings.optimizer_settings()),
  "Optimizer catalog is stale; rebuild WASM and run node tools/update-optimizer-catalog.mjs",
);
for (const symbol of ["run_sql", "query_ipc"]) {
  assert.equal(symbol in exports || symbol in bindings, false);
}
await checkTeaching({ asset, wasm, bindings, shop, bike, medium });
