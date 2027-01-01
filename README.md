# Plan Query Engine

[![npm alpha](https://img.shields.io/npm/v/plan-query-engine/alpha?label=npm%20alpha)](https://www.npmjs.com/package/plan-query-engine)
[![Checks](https://github.com/NGA-TRAN/plan-query-engine/actions/workflows/checks.yml/badge.svg?branch=main)](https://github.com/NGA-TRAN/plan-query-engine/actions/workflows/checks.yml)

Run SQL in a browser and inspect the resulting Apache DataFusion physical
plan. The engine runs in a dedicated Web Worker using WebAssembly. SQL and
results stay in the browser; no database server is required.

**Alpha.** This is an independent open-source project, not an Apache
Software Foundation distribution.

[npm package](https://www.npmjs.com/package/plan-query-engine) ·
[Source](https://github.com/NGA-TRAN/plan-query-engine) ·
[Releases](https://github.com/NGA-TRAN/plan-query-engine/releases) ·
[Report an issue](https://github.com/NGA-TRAN/plan-query-engine/issues)

## Install

The npm package includes the compiled engine. You don't need Rust to use it.

```sh
npm install --save-exact plan-query-engine@alpha
```

For an app that serves `public/` at the site root, copy the browser files
and their notices into `public/engine/`:

```sh
mkdir -p public/engine
for file in index.js worker.js plan_query_engine.js plan_query_engine_bg.wasm LICENSE NOTICE; do
  cp "node_modules/plan-query-engine/$file" public/engine/
done
```

## Use the browser module

Serve `index.js`, `worker.js`, `plan_query_engine.js` and
`plan_query_engine_bg.wasm` together from the same origin as the app. Keep
their filenames and relative paths intact. Serve WASM as `application/wasm`
and JS as `text/javascript`. Make the package's `LICENSE` and `NOTICE`
available alongside them. Run this example in a browser module
(`<script type="module">`) using HTTPS or localhost:

```js
import { createQueryEngine, listDatasets } from "/engine/index.js";

const shop = listDatasets().find(({ dataset }) => dataset.id === "tiny-shop");
console.log(shop.tables); // schemas, row counts, partition sizes and preview rows
const engine = createQueryEngine();
try {
  const run = await engine.execute({
    version: 1,
    id: "orders-1",
    action: "run",
    dataset: shop.dataset,
    sql: "SELECT COUNT(*) AS orders FROM orders",
    settings: { targetPartitions: 2, batchSize: 1024 },
    previewRows: 10,
  });
  if (run.status !== "ok") throw new Error(run.diagnostics.join("\n"));
  console.log(run.result.rows); // [["8"]]
  console.log(run.physicalPlan);
} finally {
  engine.dispose();
}
```

`listDatasets()` does not load WASM. Pick a sample from `presets` or write a
single read-only statement. **Tiny shop** has orders and users. **Bike share**
has 81,920 rides, 24 stations, three passes and four neighborhoods. The local
experimental build adds **Medium shop**. All fixtures are synthetic and versioned.

The worker generates Bike share rows on first use and caches each requested
layout separately. There is no ride data download. The dataset reference
remains `bike-share` version `1` during this alpha change. Pin the engine
package as well as the dataset to reproduce earlier 16,384-ride examples.

- `run` executes the query, returning its physical plan and a result preview.
  Values are strings or SQL `null`, in field order. The engine drains the
  output even when the preview is truncated.
- `explain` returns logical and physical plans without executing the query.
- `analyze` runs once and returns the physical plan with measured metrics.
  A plan does not describe event order or actual worker placement.

Each engine handles one request at a time. Use unique request IDs. Call
`engine.cancel(id)` to terminate active work or `engine.dispose()` when
finished. A timeout or cancellation discards the worker. The next request
on a non-disposed engine creates a fresh worker.

### Experimental simulation inputs (local build only)

Build with `npm run build:wasm` then `npm run pack:query -- --experimental`.
Use the private `.simulation.7.tgz` in `dist/`, not the published alpha. Serve
all four runtime files from the same build. The archive includes `index.d.ts`
and `queryApi.d.ts`. The public engine API stays at version 1.

Since `.simulation.6`, `listDatasets()` includes optional `learning` guidance
on each built-in manifest. Use `focus` and `description` in the picker and
`objectives` for the lesson. Sort by `learning.order` ascending for Tiny shop
→ Medium shop → Bike share. The catalog itself keeps its existing order.
When guidance is absent, keep the dataset label and omit the lesson.

For playback, match the completed request's dataset ID **and version** to the
catalog. Pass its `learning` object alongside the resolved inputs so Simulator
does not need an engine connection. The objectives describe the dataset;
use the actual physical plan to decide which operators to highlight.

The Tiny shop presets `scan`, `scan-filter` and `scan-filter-project` use the
same two order columns. Filtering keeps five of eight rows; aliasing `id` to
`order_id` adds a physical projection without changing those five rows.

`medium-shop` version `1` reuses those schemas and starters. Its 600 orders
span four partitions (251, 173, 109 and 67 rows) with 8, 6, 4 and 3 batches of
at most 32 rows. Of 48 customers, one has 120 orders and four have none.
Try `region-totals`, `tier-totals` and `customer-orders` at four target
partitions and batch size 16. A full orders scan yields 39 stream batches.
For a partitioned join, set both `hash_join_single_partition_threshold`
and `hash_join_single_partition_threshold_rows` to zero.

```ts
// On submission; keep this exact completed object, not a copy or just its ID.
const run = await engine.execute({
  ...request, // action "run", "explain" or "analyze"
  simulationInputs: { version: 2 },
});

// On Simulate, after checking the simulator supports the plan's operators:
if (run.status === "ok" && engine.resolveSimulationInputs) {
  const payload = await engine.resolveSimulationInputs(run);
  if (payload.status === "available") openSimulator(payload);
  else showUnavailable(payload.reason, payload.message);
}
```

Since `.simulation.7`, v2 supports Run, Explain and Analyze. For Run, the
engine binds the exact physical plan it passes to execution. It does not
replan or execute the SQL again. `previewRows` and the preview byte cap
limit the displayed rows only, not the original input batches or total count.

Keep each action's output on the original `QueryRun`: `result` for Run,
`logicalPlan` and `physicalPlan` for Explain, and `measuredPlan` for Analyze.
Use `physicalPlan` for the unannotated plan and `run.simulationInputs.status`
to check availability before resolution. An unavailable binding does not
invalidate a successful result. Failed or cancelled queries have no binding.
The resolved payload excludes the preview, logical plan and metrics.

`planFingerprint` is lowercase SHA-256 of the exact UTF-8 plan text. Different
projections can print identically: never key a binding by this digest alone.
`bindingId` identifies one completion. The package version, packaged WASM
digest, dataset version, layout and serialized fixture digest pin the inputs.
`request` contains submitted settings; `effectiveSettings` includes all
supported optimizer defaults after overrides.

V1 remains limited to Explain and Analyze on both shops. V2 adds `nodes` in physical preorder.
Each `path` identifies a node, with `[]` at the root. Use its `outputSchema`
in array order, not by name. For `Partial` and `PartialReduce` aggregates,
`stateFieldIndices` groups positions by aggregate expression. For example,
`GROUP BY region` with `COUNT(*)`, `SUM(amount)` and `AVG(amount)` produces
`[[1], [2], [3, 4]]`; the average state is a UInt64 count followed by a
Float64 sum. No intermediate rows or timings are included.

Since `.simulation.5`, each v2 `AggregateExec` has `aggregateArguments`:
one array per physical aggregate, then one binding per accumulator input
in DataFusion order (including any appended ordering expressions).
`column.inputIndex` is zero-based in the **immediate child's** `outputSchema`
at `[...path, 0]`. In Medium shop `customer-orders`, the partial `COUNT(o.id)`
reads `[{ kind: "column", inputIndex: 1 }]`, the nullable order ID, not the
customer ID at slot 0. `COUNT(*)` can instead read
`[{ kind: "literal", type: "Int64", value: 1n }]`. Literal values preserve
nulls and use `bigint` for Int64/UInt64. Follow `cast.input` for coercions
to `cast.type`. Other computed arguments expose ordered `expression.children`;
their text is for display, not an executable expression contract.

`Final`, `FinalPartitioned` and `PartialReduce` consume child state slots,
so a merged average has two column bindings. `stateFieldIndices` still
describes **output** positions only. Missing `aggregateArguments` on an
older build means unavailable, not zero arguments.

Each node has effective `partitioning` and `ordering`. Sort keys include
direction and null placement. `outputIndex` is null for computed expressions.
Ordering is global for one output partition, otherwise per partition.
Hash keys and counts describe distribution, not actual destination IDs;
label simulated routes as modeled. Range cuts are ordered key tuples with
lower bounds inclusive and upper bounds exclusive (equality goes right).

Bike share requires v2. `dataset.layout` is `mixed` or `sorted-ranges`
according to the submitted `rangeLayout` setting. Resolution uses the
worker's cached input or regenerates it after cancellation, verifies its
fingerprint and transfers only referenced tables. `sourceRange` and
`sourceOrdering` on resolved tables describe the supplied sorted ranges.
Use **node** properties for the actual optimized plan: reordering columns
can preserve ordering but lose range partitioning; omitting a key or
increasing the target partition count can remove both guarantees.

The resolved `ResolvedSimulationInputs` includes that manifest, the request,
plan, DataFusion version and original typed `tables`, once per referenced
table. For each scan occurrence, follow `path` from the root (`[]`) in physical
child order. Within each planned partition, look up each assignment at
`table.partitions[sourcePartition].batches[sourceBatch]`. Map row cells by
`outputSchema[].sourceIndex` in output order (including an empty projection).
Apply `fetch` per partition, then split each remaining batch independently at
`effectiveSettings.batchSize`. For example, `[3, 3]` at size 2 returns
`[2, 1, 2, 1]`, not `[2, 2, 2]`. These are stream semantics, not a recorded
execution schedule. `ordering: null` means no ordering guarantee; partitioning
`unknown` still has a known count. Missing bindings are explicitly unavailable.

Resolution verifies the fixture fingerprint without SQL. Bindings survive
edits and later queries until engine disposal.
Pass the frozen resolved value directly to the embedded simulator; it needs no
engine and remains usable after disposal. Structured cloning preserves data,
not JavaScript freeze flags. Keep payloads and bindings out of URLs.
V2 uses `bigint` for Int64/UInt64 cells and range cuts; do not JSON.stringify
these payloads. Schema type names stay strings, as do ordinary Run previews.
External IPC sources are not supported for simulation.

### Startup and query timeouts

Starting in `0.1.0-alpha.4`, a new worker has **180 seconds** to load the
bindings and download and initialize WASM. Once ready, the first request
gets the same **30 seconds** as each subsequent request. That budget covers
input preparation, planning and execution for all three actions. For example,
a 96-second download still leaves 30 seconds for the query.

Override either default when creating the engine. Both options take integer
milliseconds from 1 to 2,147,483,647. Keep them in trusted host configuration.

```js
const engine = createQueryEngine({
  initializationTimeoutMs: 240_000,
  queryTimeoutMs: 30_000,
});
```

Initialization and query timeouts return `status: "error"` with distinct
diagnostics. `cancel(id)` also works while loading. Deploy matching versions
of `index.js` and `worker.js` together. If the host applies a separate
deadline, allow for both phases on a cold start.

## Optimizer settings

API v1 adds `listOptimizerSettings()` in `0.1.0-alpha.3`. It returns a fresh,
name-sorted `OptimizerSetting[]` synchronously, without fetching WASM or
creating a worker. Feature-detect the export when loading older builds:

```js
const api = await import("/engine/index.js");
const catalog = api.listOptimizerSettings?.() ?? [];
const byKey = new Map(catalog.map((entry) => [entry.key, entry]));
const join = byKey.get("datafusion.optimizer.prefer_hash_join");
const settings = {
  targetPartitions: 4,
  batchSize: 1024,
  optimizer: join ? { [join.name]: false } : {},
};
```

Each entry has a short `name`, a fully qualified `key`, a `description`
(display as text), a `type`, a typed `default` and `constraints`. For example:

```json
{
  "name": "default_filter_selectivity",
  "key": "datafusion.optimizer.default_filter_selectivity",
  "type": "integer",
  "default": 20,
  "description": "The default filter selectivity used by Filter Statistics when an exact selectivity cannot be determined. Valid values are between 0 (no selectivity) and 100 (all rows are selected).",
  "constraints": { "min": 0, "max": 100 }
}
```

- Pass **only overrides** in `request.settings.optimizer`, a flat object.
  Accept either `name` or `key` exactly, never both for one option. Detect
  duplicate editor rows before converting them to an object. Omitting the
  object or sending `{}` uses fresh DataFusion defaults on every request.
  Run, Explain and Explain Analyze use the same settings for built-ins and IPC.
- Convert editor text to JSON booleans or integers before calling `execute`.
  Boolean constraints are `{}`. Integer bounds are inclusive: `0` to `100`
  for selectivity, `0` to `64` for `max_passes` (a local work limit), and
  `0` to `4294967295` for other thresholds (wasm32). Strings, nulls,
  fractions and out-of-range values are invalid.
- `enable_dynamic_filter_pushdown` sets all three dynamic filters first;
  explicit TopK, join and aggregate flags then override it in any input order.
- Unsupported keys, conflicting aliases and invalid values return
  `status: "error"` with `diagnostics`, without executing SQL. Display the
  messages; don't parse their wording. `request` echoes the submitted
  overrides, not effective defaults. To inspect a value, use `run` with
  `SHOW datafusion.optimizer.prefer_hash_join` and the same settings.

Use the installed catalog as the source of truth, not `SHOW ALL`. DataFusion
56 exposes some options that are ignored (`use_statistics_registry`), apply
only to unbounded streams or file ranges (`allow_symmetric_joins_without_pruning`,
`repartition_file_min_size`), or can compromise scalar subquery correctness
(`enable_physical_uncorrelated_scalar_subquery`). These are excluded. A
supported setting may have no effect on a particular plan or data source.
The five original short names and the range examples below remain valid.

## Register trusted Arrow IPC files

With a build from this checkout, pass complete Arrow IPC **files** (not
streams) as `Uint8Array` views. Each file supplies one input partition.
For example, given two files with the same schema and an `amount` column:

```js
const dataset = { id: "ledger", version: "1" };
const engine = createQueryEngine({
  ipcDatasets: [{ dataset, tables: { sales: [firstFile, secondFile] } }],
});
try {
  const run = await engine.execute({
    version: 1, id: "sum", action: "run", dataset,
    sql: "SELECT SUM(amount) FROM sales",
    settings: { targetPartitions: 2, batchSize: 1024 },
    previewRows: 10,
  });
  if (run.status !== "ok") throw new Error(run.diagnostics.join("\n"));
  console.log(run.result, run.physicalPlan);
} finally {
  engine.dispose();
}
```

The engine copies files at registration. Only the selected dataset goes
to the worker, which decodes it for each request. Dates, decimals and large
integers stay in Arrow until display. Use unique ID/version pairs and
lowercase table names (`[a-z_][a-z0-9_]*`). Built-in IDs are reserved.
Registrations belong to one engine; `listDatasets()` lists only the built-ins.
Invalid registration arguments throw; file and schema errors surface on query.

Use small, trusted inputs only: at most 128 files and 16 MiB of file bytes
per dataset. These limits do not bound decoded memory. No files are fetched
by the engine. File boundaries do not declare sorted, clustered or range
partitioning to the optimizer. Use the validated Bike share example below
to study those properties.

## Range-partitioned examples

Both Bike share layouts supply at most 1,024 rides per batch, independent
of the execution `batchSize`. Mixed input has two partitions of 40 batches
each. Sorted input splits rides and stations at station IDs **3, 9, 16**
(equality goes right). The busy hub shares its range with just one other
station to keep the ride counts close. The four ranges contain 23,405,
17,556, 20,482 and 20,477 rides, or 23, 18, 21 and 20 batches respectively.
Each range ends with its own short batch.

For Bike share, select `hourly-peak` or `hourly-peak-join` from `presets`.
Use these settings to compare with the same SQL and `rangeLayout: false`:

```js
const settings = {
  targetPartitions: 4,
  batchSize: 1024,
  rangeLayout: true,
  optimizer: {
    hash_join_single_partition_threshold: 0,
    hash_join_single_partition_threshold_rows: 0,
    subset_repartition_threshold: 0,
    preserve_file_partitions: 1,
    enable_round_robin_repartition: false,
  },
};
```

With DataFusion 56.0.0 both examples keep the four partitions without
an intervening sort or repartition. Look for `mode=SinglePartitioned`
and `group_clustering_mode=Full` on the hourly aggregate. In the no-join
example the second aggregate is also fully clustered. With the partitioned
join, the aggregate above the join reports `Partial([0])`: the input is
clustered by station ID, the first grouping key. This is still a single-stage
aggregate, not a partial/final pair. See
[the plan checks](https://github.com/NGA-TRAN/plan-query-engine/blob/main/tools/check-bike-range.mjs) for a composite-key counterexample.

To study the optimizer, keep the rows and SQL fixed:

1. Compare `explain` with and without `rangeLayout`. Partitioning by station
   keeps each `(station, hour)` group together, so no cross-partition merge
   is necessary. Sorting within each partition also makes equal keys
   contiguous: a streaming aggregate can finish a group at a key change
   instead of retaining every group until the end.
2. With `rangeLayout: true`, change only `subset_repartition_threshold`
   from `0` to `5`. The four input partitions now fall below the threshold
   for accepting a subset of the grouping keys. Count `RepartitionExec`
   operators: two without the join, three with it, up from zero in both.
3. Compare `run` results ignoring row order. Each query still returns the
   same 22 rows. Inspect `analyze` for work done; the plan alone cannot
   tell you when the first output batch arrived.

## Build locally

To change the engine, clone the [repository](https://github.com/NGA-TRAN/plan-query-engine)
and run these commands from its root. Use Node 24.21.0, rustup, a wasm-capable
clang and `llvm-ar`. The Rust toolchain and target are pinned in
`datafusion-wasm/rust-toolchain.toml`.

```sh
npm ci --ignore-scripts
(
  cd datafusion-wasm
  sh build.sh --check
  cargo install --locked --version 0.2.100 --bin wasm-bindgen --root ../.local/wasm-tools wasm-bindgen-cli
)
npm run build
```

The default build creates a private preview archive in `dist/` and verifies
its extracted contents in `dist/package/`. See the
[Rust build](https://github.com/NGA-TRAN/plan-query-engine/blob/main/datafusion-wasm/README.md),
[contributing guide](https://github.com/NGA-TRAN/plan-query-engine/blob/main/CONTRIBUTING.md)
and [release checks](https://github.com/NGA-TRAN/plan-query-engine/blob/main/RELEASE.md).

## License

Apache-2.0 for this project's code. See [LICENSE](https://github.com/NGA-TRAN/plan-query-engine/blob/main/LICENSE),
[NOTICE](https://github.com/NGA-TRAN/plan-query-engine/blob/main/NOTICE)
and the [third-party notice inventory](https://github.com/NGA-TRAN/plan-query-engine/blob/main/tools/query-notices/README.md).
Dependencies retain their own terms. The package carries the combined notices.
