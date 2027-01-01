import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import console from "node:console";
import process from "node:process";
import {
  bikeShareTables,
  describeBikeRanges,
} from "../src/datasets/bikeShare.ts";
import { TINY_SHOP_TABLES } from "../src/datasets/tinyShop.ts";
import { mediumShopTables } from "../src/datasets/mediumShop.ts";
import { checkPlan, optimizer } from "./check-bike-range.mjs";

// Independent array operations, not DataFusion SQL or a second invocation
// of the worker. Check every result row, including zero counts vs SQL NULL.
function expectedRows({ rides, stations, passes, neighborhoods }) {
  const trips = rides.partitions.flat(2);
  const docks = stations.partitions.flat(2);
  const groups = [];
  for (const area of neighborhoods.partitions.flat(2)) {
    const local = new Set(
      docks.filter((d) => d.neighborhood_id === area.id).map((d) => d.id),
    );
    for (const pass of passes.partitions.flat(2)) {
      const rows = trips.filter(
        (r) => local.has(r.station_id) && r.pass_id === pass.id,
      );
      groups.push([
        area.name,
        pass.name,
        String(rows.length),
        String(rows.reduce((n, r) => n + r.minutes, 0)),
      ]);
    }
  }
  const activity = docks.map((dock) => {
    const rows = trips.filter((r) => r.station_id === dock.id);
    const longest = rows.length
      ? String(Math.max(...rows.map((r) => r.minutes)))
      : null;
    return [String(dock.id), dock.name, String(rows.length), longest];
  });
  return {
    "neighborhood-passes": groups.sort(
      (a, b) =>
        b[3] - a[3] || a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]),
    ),
    "station-activity": activity.sort((a, b) => a[2] - b[2] || a[0] - b[0]),
    "long-mornings": [["1382", "118163"]],
  };
}

function compareNative(tables, runs) {
  const env = { ...process.env, CARGO_PROFILE_DEV_DEBUG: "0" };
  // Use the native target even when the packaging command sets a WASM cache.
  delete env.CARGO_TARGET_DIR;
  delete env.CARGO_ENCODED_RUSTFLAGS;
  const input = [tables, ...runs.map((run) => run.request)]
    .map((value) => JSON.stringify(value))
    .join("\n");
  const output = execFileSync(
    "cargo",
    ["run", "--locked", "--example", "inline"],
    {
      cwd: "datafusion-wasm",
      env,
      input: input + "\n",
      encoding: "utf8",
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const lines = output.trim().split("\n");
  assert.equal(lines.length, runs.length);
  for (const [i, line] of lines.entries()) {
    const native = JSON.parse(line);
    assert.equal(native.status, "ok");
    assert.equal(native.engineVersion, "56.0.0");
    assert.deepEqual(native.request, runs[i].request);
    assert.equal(native.result.truncated, false);
    // Only the built-in presets are compared here. Preserve order for
    // their sorted queries; otherwise retain duplicates and SQL nulls.
    const ordered = /\bORDER BY\b/i.test(native.request.sql);
    const comparable = (result) =>
      ordered
        ? result
        : {
            ...result,
            rows: result.rows.map((row) => JSON.stringify(row)).sort(),
          };
    assert.deepEqual(comparable(native.result), comparable(runs[i].result));
  }
  console.log(
    `${runs[0].request.dataset.id}: ${runs.length} WASM results match native DataFusion`,
  );
}

export async function checkTeaching({
  asset,
  wasm,
  bindings,
  shop,
  bike,
  medium,
}) {
  // Run the actual bundled worker handler in Node with local bytes in place
  // of the browser's WASM URL. No server, data file, or external fetch.
  const replies = [];
  // Keep the worker global's Web APIs available to wasm-bindgen.
  globalThis.self = globalThis;
  globalThis.postMessage = (value) => replies.push(value);
  await import(asset("worker.js"));
  let id = 0;
  const request = {
    version: 1,
    action: "run",
    dataset: bike.dataset,
    sql: "SELECT 1",
    settings: { targetPartitions: 2, batchSize: 1024 },
    previewRows: 50,
  };
  async function run(overrides, status = "ok") {
    const input = { ...request, ...overrides, id: String(++id) };
    await globalThis.self.onmessage({
      data: {
        request: input,
        bindingsUrl: asset("plan_query_engine.js").href,
        wasmUrl: wasm,
      },
    });
    if (id === 1)
      assert.deepEqual(replies.shift(), { id: input.id, ready: true });
    assert.equal(replies.length, 1);
    const reply = replies.shift();
    assert.equal(reply.status, status, JSON.stringify(reply));
    assert.deepEqual(reply.request, input);
    assert.equal(reply.engineVersion, "56.0.0");
    return reply;
  }

  if (process.env.VERIFY_TEACHING_NATIVE === "true") {
    for (const [catalog, source, batchSize, previewRows] of [
      [shop, TINY_SHOP_TABLES, 3, 50],
      [medium, mediumShopTables(), 16, 600],
    ]) {
      const shopRuns = [];
      for (const { sql } of catalog.presets) {
        for (const targetPartitions of [1, 2, 4]) {
          shopRuns.push(
            await run({
              dataset: catalog.dataset,
              sql,
              settings: { targetPartitions, batchSize },
              previewRows,
            }),
          );
        }
      }
      compareNative(source, shopRuns);
    }
  }

  const tables = bikeShareTables();
  const expected = expectedRows(tables);
  const runs = [];
  const original = bike.presets.filter((p) => !p.rangeLayout);
  assert.deepEqual(
    original.map((p) => p.id),
    Object.keys(expected),
  );
  for (const { id, sql } of original) {
    for (const targetPartitions of [1, 2, 4]) {
      const response = await run({
        sql,
        settings: { targetPartitions, batchSize: 1024 },
      });
      runs.push(response);
      const { result } = response;
      assert.deepEqual(result.rows, expected[id]);
      assert.equal(result.totalRows, expected[id].length);
      assert.equal(result.truncated, false);
    }
    const explained = await run({ sql, action: "explain" });
    assert.match(explained.logicalPlan, /rides/);
    assert.match(explained.physicalPlan, /AggregateExec/);
    if (id === "neighborhood-passes") {
      assert.equal(explained.physicalPlan.match(/HashJoinExec/g)?.length, 3);
      assert.match(explained.physicalPlan, /SortExec/);
    }
    const analyzed = await run({ sql, action: "analyze" });
    assert.match(analyzed.measuredPlan, /metrics=.*output_rows=/);
  }
  if (process.env.VERIFY_TEACHING_NATIVE === "true")
    compareNative(tables, runs);
  assert.deepEqual(bike.rangeTables, describeBikeRanges());
  const ranged = [];
  const settings = {
    targetPartitions: 4,
    batchSize: 1024,
    rangeLayout: true,
    optimizer,
  };
  for (const { id, sql } of bike.presets.filter((p) => p.rangeLayout)) {
    const control = await run({
      sql,
      settings: { ...settings, rangeLayout: false },
    });
    assert.match(control.physicalPlan, /RepartitionExec/);
    assert.match(control.physicalPlan, /partition_sizes=\[20, 20, 20, 20\]/);
    const response = await run({ sql, settings });
    assert.equal(response.result.totalRows, 22);
    assert.deepEqual(response.result.rows.sort(), control.result.rows.sort());
    const join = id === "hourly-peak-join";
    checkPlan(response.physicalPlan, join);
    checkPlan(
      (await run({ sql, settings, action: "explain" })).physicalPlan,
      join,
    );
    const analyzed = await run({ sql, settings, action: "analyze" });
    assert.match(analyzed.measuredPlan, /group_clustering_mode=Full/);
    assert.doesNotMatch(analyzed.measuredPlan, /RepartitionExec/);
    // Same layout and SQL; four partitions no longer meet the threshold.
    const shuffled = await run({
      sql,
      settings: {
        ...settings,
        optimizer: { ...optimizer, subset_repartition_threshold: 5 },
      },
    });
    assert.equal(
      shuffled.physicalPlan.match(/RepartitionExec/g)?.length,
      join ? 3 : 2,
    );
    assert.deepEqual(shuffled.result.rows.sort(), response.result.rows);
    ranged.push(response, shuffled);
  }
  assert.equal(ranged.length, 4);
  if (process.env.VERIFY_TEACHING_NATIVE === "true")
    compareNative(bikeShareTables(true), ranged);
  for (const bad of [
    { unknown: 1 },
    { subset_repartition_threshold: -1 },
    { enable_round_robin_repartition: "false" },
  ])
    await run({ settings: { ...settings, optimizer: bad } }, "error");
  await run({ dataset: shop.dataset, settings }, "error");
  for (const table of bike.tables) {
    const key = table.fields[0].name;
    const { result } = await run({
      sql: `SELECT * FROM ${table.name} ORDER BY ${key}`,
      previewRows: 3,
    });
    assert.deepEqual(result.fields, table.fields);
    assert.deepEqual(result.rows, table.preview);
    assert.equal(result.totalRows, table.rowCount);
    assert.equal(result.truncated, table.rowCount > 3);
  }

  for (const [dataset, supplied] of [
    [bike.dataset, TINY_SHOP_TABLES],
    [shop.dataset, tables],
    [bike.dataset, { ...tables, ...TINY_SHOP_TABLES }],
  ]) {
    const input = { ...request, id: "mismatch", dataset };
    const result = JSON.parse(
      bindings.query_sql(JSON.stringify(input), JSON.stringify(supplied)),
    );
    assert.equal(result.status, "error");
  }
  await run({ dataset: { ...bike.dataset, version: "2" } }, "error");
  await run({ dataset: { id: "unknown", version: "1" } }, "error");
  await run({ sql: "SELECT * FROM orders" }, "error");
  await run({ dataset: shop.dataset, sql: "SELECT * FROM rides" }, "error");
  const tiny = await run({
    dataset: shop.dataset,
    sql: "SELECT COUNT(*) FROM orders",
  });
  assert.deepEqual(tiny.result.rows, [["8"]]);
  const recovered = await run({
    sql: "SELECT COUNT(*) FROM rides WHERE pass_id IS NULL",
  });
  assert.deepEqual(recovered.result.rows, [["4819"]]);
}
