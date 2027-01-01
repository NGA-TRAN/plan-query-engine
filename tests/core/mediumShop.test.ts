import assert from "node:assert/strict";
import test from "node:test";
import { listDatasets, type QueryRequest } from "../../src/browser/index.ts";
import { simulationCell } from "../../src/browser/simulation.ts";
import { queryExecutor } from "../../src/core/queryEngine.ts";
import { executeQuery } from "./dataFusion.ts";

const dataset = { id: "medium-shop", version: "1" };
const [tiny, , medium] = listDatasets();
let id = 0;

test("v2 wide cells and tagged range cuts survive structured cloning without rounding", () => {
  const min = "-9223372036854775808";
  const max = "18446744073709551615";
  const wide = [
    simulationCell("Int64", min),
    simulationCell("UInt64", max),
    simulationCell("Int64", null),
  ];
  assert.deepEqual(structuredClone(wide), [
    -9223372036854775808n,
    18446744073709551615n,
    null,
  ]);
  assert.equal(simulationCell("Utf8", max), max);
  assert.throws(() => simulationCell("Int64", Number.MAX_SAFE_INTEGER + 1));
  assert.throws(() => simulationCell("UInt64", "-1"));
  const execute = queryExecutor(() =>
    JSON.stringify({
      simulationInputs: {
        version: 2,
        status: "available",
        scans: [],
        nodes: [
          {
            partitioning: {
              kind: "range",
              splitPoints: [[{ Int64: min }, { UInt64: max }, null]],
            },
          },
        ],
      },
    }),
  );
  const inputs = execute({
    version: 1,
    id: "wide",
    action: "explain",
    sql: "SELECT 1",
    dataset,
    settings: { targetPartitions: 1, batchSize: 32 },
    previewRows: 0,
  }).simulationInputs;
  assert.ok(inputs?.status === "available" && inputs.version === 2);
  const distribution = inputs.nodes[0].partitioning;
  assert.ok(distribution.kind === "range");
  assert.deepEqual(structuredClone(distribution.splitPoints), [wide]);
});

function query(preset: string, overrides: Partial<QueryRequest> = {}) {
  const sql = medium.presets.find((p) => p.id === preset)!.sql;
  const run = executeQuery({
    version: 1,
    id: `medium-${++id}`,
    dataset,
    sql,
    action: "run",
    settings: { targetPartitions: 4, batchSize: 16 },
    previewRows: 600,
    ...overrides,
  });
  assert.equal(run.status, "ok", run.diagnostics.join("\n"));
  return run;
}

test("Medium shop shares Tiny shop schemas, not rows or batch sizes", () => {
  assert.deepEqual(medium?.dataset, dataset);
  assert.deepEqual(medium.relationships, tiny.relationships);
  assert.deepEqual(
    medium.tables.map((t) => t.fields),
    tiny.tables.map((t) => t.fields),
  );
  const [orders, users] = medium.tables;
  assert.deepEqual([orders.rowCount, users.rowCount], [600, 48]);
  assert.deepEqual(
    orders.partitions.map((p) => p.batchRows),
    [
      [32, 32, 32, 32, 32, 32, 32, 27],
      [32, 32, 32, 32, 32, 13],
      [32, 32, 32, 13],
      [32, 32, 3],
    ],
  );
  assert.deepEqual(users.partitions, [{ batchRows: [32, 16] }]);
  assert.equal(orders.ordering, null);
  assert.equal(medium.rangeTables, undefined);
  assert.equal(query("scan").result!.totalRows, 600);
  assert.equal(query("scan", { dataset: tiny.dataset }).result!.totalRows, 8);
});

test("Medium shop binds every original batch once, including regrouped short tails", () => {
  const expected = medium.tables[0].partitions
    .flatMap(({ batchRows }, p) =>
      batchRows.map((size, b) => `${p}:${b}:${size}`),
    )
    .sort();
  for (const targetPartitions of [4, 8]) {
    for (const action of ["explain", "analyze"] as const) {
      const run = query("scan-filter-project", {
        action,
        settings: { targetPartitions, batchSize: 16 },
        simulationInputs: { version: 1 },
      });
      const inputs = run.simulationInputs;
      assert.ok(inputs?.status === "available");
      const [scan] = inputs.scans;
      assert.equal(scan.table, "orders");
      assert.deepEqual(
        scan.outputSchema.map((f) => f.sourceIndex),
        [0, 3],
      );
      assert.equal(scan.partitions.length, targetPartitions);
      const batches = scan.partitions.flatMap((p) => p.batches);
      assert.deepEqual(
        batches
          .map((b) => `${b.sourcePartition}:${b.sourceBatch}:${b.rowCount}`)
          .sort(),
        expected,
      );
      assert.equal(
        batches.reduce((n, b) => n + Math.ceil(b.rowCount / 16), 0),
        39,
      );
    }
  }
});

test("v2 binds the nullable order ID by slot, not the duplicate customer ID name", () => {
  for (const action of ["run", "explain", "analyze"] as const) {
    const run = query("customer-orders", {
      action,
      simulationInputs: { version: 2 },
    });
    const inputs = run.simulationInputs;
    assert.ok(inputs?.version === 2 && inputs.status === "available");
    const partial = inputs.nodes.find((n) => n.aggregateMode === "Partial")!;
    const join = inputs.nodes.find((n) => n.operator === "HashJoinExec")!;
    assert.deepEqual(join.path, [...partial.path, 0]);
    assert.deepEqual(
      join.outputSchema.map((f) => [f.name, f.nullable]),
      [
        ["id", false],
        ["id", true],
      ],
    );
    assert.deepEqual(partial.aggregateArguments, [
      [{ kind: "column", inputIndex: 1 }],
    ]);
    assert.deepEqual(partial.stateFieldIndices, [[1]]);
  }
});

test("v2 preserves physical aggregate order and separate literal and merge inputs", () => {
  const sql =
    "SELECT u.id, COUNT(o.id), COUNT(*) FROM users u LEFT JOIN orders o ON u.id = o.user_id GROUP BY u.id";
  const bindings = query("customer-orders", {
    sql,
    action: "explain",
    simulationInputs: { version: 2 },
  }).simulationInputs;
  assert.ok(bindings?.version === 2 && bindings.status === "available");
  const partial = bindings.nodes.find((n) => n.aggregateMode === "Partial")!;
  assert.deepEqual(partial.aggregateArguments, [
    [{ kind: "column", inputIndex: 1 }],
    [{ kind: "literal", type: "Int64", value: 1n }],
  ]);
  assert.deepEqual(partial.stateFieldIndices, [[1], [2]]);
  const final = bindings.nodes.find(
    (n) => n.aggregateMode === "FinalPartitioned",
  )!;
  assert.deepEqual(final.aggregateArguments, [
    [{ kind: "column", inputIndex: 1 }],
    [{ kind: "column", inputIndex: 2 }],
  ]);
  assert.equal(final.stateFieldIndices, undefined);
  const result = query("customer-orders", { sql }).result!;
  assert.deepEqual(
    result.rows.find((row) => row[0] === "48"),
    ["48", "0", "1"],
  );
});

test("v2 keeps single-stage argument order, casts and nested wide literals", () => {
  const inputs = query("scan", {
    dataset: tiny.dataset,
    action: "explain",
    sql: "SELECT region, CORR(amount, id), SUM(amount + 9007199254740993) FROM orders GROUP BY region",
    settings: { targetPartitions: 1, batchSize: 4 },
    simulationInputs: { version: 2 },
  }).simulationInputs;
  assert.ok(inputs?.version === 2 && inputs.status === "available");
  const single = inputs.nodes.find((n) => n.aggregateMode === "Single")!;
  const [corr, sum] = structuredClone(single.aggregateArguments!);
  assert.deepEqual(corr, [
    { kind: "cast", type: "Float64", input: { kind: "column", inputIndex: 2 } },
    { kind: "cast", type: "Float64", input: { kind: "column", inputIndex: 0 } },
  ]);
  assert.equal(sum.length, 1);
  assert.ok(sum[0].kind === "expression");
  assert.deepEqual(sum[0].children, [
    { kind: "cast", type: "Int64", input: { kind: "column", inputIndex: 2 } },
    { kind: "literal", type: "Int64", value: 9007199254740993n },
  ]);
});

test("Medium shop exercises partial aggregation, both join modes and unmatched users", () => {
  const grouped = query("region-totals");
  assert.match(
    grouped.physicalPlan!,
    /mode=FinalPartitioned[^]*RepartitionExec[^]*mode=Partial/,
  );
  assert.equal(grouped.result!.totalRows, 4);
  const joined = query("tier-totals");
  const shuffled = query("tier-totals", {
    settings: {
      targetPartitions: 4,
      batchSize: 16,
      optimizer: {
        hash_join_single_partition_threshold: 0,
        hash_join_single_partition_threshold_rows: 0,
      },
    },
  });
  assert.match(joined.physicalPlan!, /HashJoinExec: mode=CollectLeft/);
  assert.match(shuffled.physicalPlan!, /HashJoinExec: mode=Partitioned/);
  assert.deepEqual(shuffled.result!.rows.sort(), joined.result!.rows.sort());
  assert.equal(
    joined.result!.rows.reduce((n, row) => n + Number(row[1]), 0),
    600,
  );
  const counts = query("customer-orders").result!;
  assert.equal(counts.totalRows, 48);
  const alternative = query("customer-orders", {
    sql: "SELECT u.id, COUNT(o.user_id) AS orders FROM users u LEFT JOIN orders o ON u.id = o.user_id GROUP BY u.id",
  }).result!;
  assert.deepEqual(alternative.rows.sort(), counts.rows.sort());
  assert.equal(counts.rows.find(([user]) => user === "1")?.[1], "120");
  assert.deepEqual(
    counts.rows
      .filter(([, n]) => n === "0")
      .map(([user]) => user)
      .sort(),
    ["45", "46", "47", "48"],
  );
});
