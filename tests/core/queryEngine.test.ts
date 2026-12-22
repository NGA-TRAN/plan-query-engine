import assert from "node:assert/strict";
import test from "node:test";
import { listDatasets, type QueryRequest } from "../../src/browser/index.ts";
import { executeQuery } from "./dataFusion.ts";

const [shop, bike] = listDatasets();
let id = 0;
function request(overrides: Partial<QueryRequest> = {}): QueryRequest {
  return {
    version: 1,
    id: `query-${++id}`,
    action: "run",
    sql: "SELECT id, amount FROM orders WHERE id = 101",
    dataset: shop.dataset,
    settings: { targetPartitions: 1, batchSize: 3 },
    previewRows: 50,
    ...overrides,
  };
}

function ok(overrides: Partial<QueryRequest> = {}) {
  const input = request(overrides);
  const run = executeQuery(input);
  assert.equal(run.status, "ok", run.diagnostics.join("\n"));
  assert.equal(run.engineVersion, "56.0.0");
  assert.equal(run.version, 1);
  assert.deepEqual(run.request, input);
  assert.notEqual(run.request.settings, input.settings);
  assert.deepEqual(run.diagnostics, []);
  assert.ok(!("events" in run) && !("nodes" in run));
  return run;
}

function topology(plan: string) {
  // Retain indentation, order and every occurrence of repeated operators.
  return plan
    .trimEnd()
    .split("\n")
    .map((line) => line.split(", metrics=")[0].split(":")[0]);
}

test("Tiny shop Analyze preserves the physical tree including join children", () => {
  const query = {
    sql: shop.presets[0].sql,
    settings: { targetPartitions: 2, batchSize: 3 },
  };
  const physical = ok({ ...query, action: "explain" }).physicalPlan!;
  const measured = ok({ ...query, action: "analyze" }).measuredPlan!;
  assert.match(physical, /HashJoinExec/);
  assert.match(measured, /HashJoinExec.*metrics=\[.*output_rows=8/);
  assert.deepEqual(topology(measured), topology(physical));
  assert.deepEqual(ok(query).result?.rows, [
    ["pro", "5", "220"],
    ["free", "3", "55"],
  ]);
});

test("v1 smoke fixture returns only the requested result or plans", () => {
  const run = ok();
  assert.deepEqual(run.result, {
    fields: ["id", "amount"].map((name) => ({
      name,
      type: "Int32",
      nullable: false,
    })),
    rows: [["101", "40"]],
    totalRows: 1,
    truncated: false,
  });
  assert.match(run.physicalPlan!, /DataSourceExec/);
  const explained = ok({ action: "explain" });
  assert.match(explained.logicalPlan!, /orders/);
  assert.equal(explained.physicalPlan, run.physicalPlan);
  assert.equal(explained.result, undefined);
  const analyzed = ok({ action: "analyze" });
  assert.match(analyzed.measuredPlan!, /output_rows=1/);
  assert.doesNotMatch(analyzed.measuredPlan!, /AnalyzeExec|ExplainExec/);
  assert.equal(analyzed.result, undefined);
});

test("Explain plans without evaluating rows; Analyze propagates execution errors", () => {
  const sql = "SELECT CAST(region AS INT) AS x FROM orders";
  assert.match(ok({ sql, action: "explain" }).physicalPlan!, /DataSourceExec/);
  for (const action of ["run", "analyze"] as const) {
    const run = executeQuery(request({ sql, action }));
    assert.equal(run.status, "error");
    assert.match(run.diagnostics[0], /Cannot cast string/);
    assert.equal(run.measuredPlan, undefined);
  }
});

test("Tiny shop presets preserve topology and metrics at 1, 2 and 4 partitions", () => {
  for (const { id, sql } of shop.presets) {
    for (const targetPartitions of [1, 2, 4]) {
      const query = { sql, settings: { targetPartitions, batchSize: 3 } };
      const run = ok(query);
      const explained = ok({ ...query, action: "explain" });
      const analyzed = ok({ ...query, action: "analyze" });
      assert.deepEqual(
        topology(explained.physicalPlan!),
        topology(run.physicalPlan!),
      );
      assert.deepEqual(
        topology(analyzed.measuredPlan!),
        topology(run.physicalPlan!),
      );
      // VALUES is a bare memory source with no output_rows counter.
      if (id === "values") {
        assert.match(analyzed.measuredPlan!, /DataSourceExec: .*metrics=\[\]/);
        assert.equal(run.result!.totalRows, 2);
      } else {
        assert.match(analyzed.measuredPlan!, /metrics=\[.*output_rows=/);
      }
    }
  }
});

test("Bike share joins preserve quiet stations, nulls and aggregate counts", () => {
  const run = (id: string) =>
    ok({
      dataset: bike.dataset,
      sql: bike.presets.find((preset) => preset.id === id)!.sql,
      settings: { targetPartitions: 2, batchSize: 1024 },
    }).result!;
  const groups = run("neighborhood-passes");
  assert.equal(groups.totalRows, 12);
  assert.equal(
    groups.rows.reduce((sum, row) => sum + Number(row[2]), 0),
    16384 - 964,
  );
  const stations = run("station-activity");
  assert.equal(stations.totalRows, 24);
  assert.deepEqual(stations.rows.slice(0, 2), [
    ["23", "Dock 23", "0", null],
    ["24", "Dock 24", "0", null],
  ]);
  assert.deepEqual(run("long-mornings").rows, [["277", "23686"]]);
});

test("aligned Bike ranges avoid repartitioning without changing results", () => {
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
  const ranged = bike.presets.filter((preset) => preset.rangeLayout);
  assert.equal(ranged.length, 2);
  for (const { sql } of ranged) {
    const query = { sql, dataset: bike.dataset, settings };
    const control = ok({
      ...query,
      settings: { ...settings, rangeLayout: false },
    });
    assert.match(control.physicalPlan!, /RepartitionExec/);
    const run = ok(query);
    assert.equal(run.result!.totalRows, 22);
    assert.deepEqual(run.result!.rows.sort(), control.result!.rows.sort());
    for (const plan of [
      run.physicalPlan!,
      ok({ ...query, action: "explain" }).physicalPlan!,
      ok({ ...query, action: "analyze" }).measuredPlan!,
    ]) {
      assert.match(plan, /group_clustering_mode=Full/);
      assert.doesNotMatch(plan, /RepartitionExec/);
    }
  }
});

test("preview is positional, including repeated field names, nulls and zero rows", () => {
  const sql =
    "SELECT o.id, u.id, NULL AS missing, 'NULL' AS text FROM orders o JOIN users u ON o.user_id = u.id";
  const result = ok({ sql: `${sql} WHERE o.id = 101` }).result!;
  assert.deepEqual(
    result.fields.map((f) => f.name),
    ["id", "id", "missing", "text"],
  );
  assert.deepEqual(result.rows, [["101", "1", null, "NULL"]]);
  const empty = ok({ sql: `${sql} WHERE false` }).result!;
  assert.deepEqual(empty, {
    fields: result.fields,
    rows: [],
    totalRows: 0,
    truncated: false,
  });
  const values = ok({
    sql: "SELECT NULL AS a, CAST(NULL AS VARCHAR) AS b, '' AS c, 'NULL' AS d",
  });
  assert.deepEqual(values.result!.rows, [[null, null, "", "NULL"]]);
});

test("escaped preview bytes are capped without stopping the count", () => {
  const result = ok({
    sql: `SELECT repeat('"', 1024) AS text FROM generate_series(1, 2048)`,
    previewRows: 2048,
    settings: { targetPartitions: 2, batchSize: 128 },
  }).result!;
  assert.equal(result.totalRows, 2048);
  assert.equal(result.truncated, true);
  assert.ok(result.rows.length > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(result.rows)) <= 1024 * 1024);
  assert.equal(result.rows.at(-1)![0], '"'.repeat(1024));
  const oversized = ok({
    sql: "SELECT repeat(region, 300000) AS text FROM orders WHERE id = 101",
  }).result!;
  assert.deepEqual(oversized.rows, []);
  assert.equal(oversized.truncated, true);
  assert.equal(oversized.totalRows, 1);
});

test("preview bounds never become SQL LIMIT or drop root partitions", () => {
  const sql =
    "WITH series AS (SELECT value FROM generate_series(1,8192)) SELECT value % 3 AS g, COUNT(*) AS n FROM series GROUP BY value % 3";
  const settings = { targetPartitions: 4, batchSize: 128 };
  const run = ok({ sql, settings });
  assert.deepEqual(run.result!.rows.sort(), [
    ["0", "2730"],
    ["1", "2731"],
    ["2", "2731"],
  ]);
  for (const previewRows of [0, 1, 3]) {
    const preview = ok({ sql, settings, previewRows });
    assert.equal(preview.physicalPlan, run.physicalPlan);
    assert.equal(preview.result!.totalRows, 3);
    assert.equal(preview.result!.rows.length, previewRows);
    assert.equal(preview.result!.truncated, previewRows < 3);
  }
});

test("optimizer hints match actual DataFusion 56 session defaults", () => {
  const defaults = {
    hash_join_single_partition_threshold: "4194304",
    hash_join_single_partition_threshold_rows: "131072",
    subset_repartition_threshold: "4",
    preserve_file_partitions: "0",
    enable_round_robin_repartition: "true",
  };
  for (const [name, value] of Object.entries(defaults)) {
    const key = `datafusion.optimizer.${name}`;
    assert.deepEqual(ok({ sql: `SHOW ${key}` }).result!.rows, [[key, value]]);
  }
});

test("information_schema and read-only catalog statements work", () => {
  const sql =
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'orders' ORDER BY ordinal_position";
  assert.deepEqual(ok({ sql }).result!.rows, [
    ["id"],
    ["user_id"],
    ["region"],
    ["amount"],
  ]);
  for (const sql of [
    "SHOW TABLES",
    "SHOW COLUMNS FROM orders",
    "DESCRIBE orders",
    "SHOW FUNCTIONS",
    "SHOW ALL",
  ]) {
    assert.ok(ok({ sql }).result!.rows.length > 0, sql);
  }
});

test("reject invalid inputs, scripts, writes and typed Explain; next run recovers", () => {
  for (const input of [
    { ...request(), version: 2 },
    { ...request(), action: "unknown" },
    request({ id: " " }),
    request({ dataset: { id: "unknown", version: "1" } }),
    request({ dataset: { id: "tiny-shop", version: "2" } }),
    request({ dataset: { id: "bike-share", version: "2" } }),
    request({ dataset: bike.dataset, sql: "SELECT * FROM orders" }),
    request({ sql: "SELECT * FROM rides" }),
    request({
      settings: { targetPartitions: 4, batchSize: 1024, rangeLayout: true },
    }),
    request({
      settings: {
        targetPartitions: 2,
        batchSize: 3,
        optimizer: { subset_repartition_threshold: -1 },
      },
    }),
    request({ settings: { targetPartitions: 0, batchSize: 3 } }),
    request({ settings: { targetPartitions: 65, batchSize: 3 } }),
    request({ settings: { targetPartitions: 2, batchSize: 0 } }),
    request({ settings: { targetPartitions: 2, batchSize: 1.5 } }),
    request({ settings: { targetPartitions: 2, batchSize: 65_537 } }),
    request({ settings: { targetPartitions: 2, batchSize: 2 ** 32 } }),
    request({ previewRows: -1 }),
    request({ previewRows: 10_001 }),
    request({ sql: "SELECT 1; SELECT 2" }),
    request({ sql: "DROP TABLE orders" }),
    request({ sql: "INSERT INTO users VALUES (5, 'x', 'y')" }),
    request({ sql: "SET datafusion.execution.batch_size = 0" }),
    request({ sql: "SELECT * FROM missing" }),
  ]) {
    const run = executeQuery(input as QueryRequest);
    assert.equal(run.status, "error", JSON.stringify(input));
    assert.ok(run.diagnostics.length > 0);
    assert.equal(run.result, undefined);
    assert.equal(run.physicalPlan, undefined);
  }
  for (const sql of [
    "-- plan\n EXPLAIN SELECT 1",
    "EXPLAIN ANALYZE SELECT 1",
  ]) {
    const run = executeQuery(request({ sql, action: "analyze" }));
    assert.equal(run.status, "error");
    assert.match(run.diagnostics[0], /Remove EXPLAIN/);
  }
  assert.deepEqual(ok({ sql: "VALUES (9007199254740993)" }).result!.rows, [
    ["9007199254740993"],
  ]);
});
