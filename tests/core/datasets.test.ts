import assert from "node:assert/strict";
import test from "node:test";
import {
  TINY_SHOP_PRESETS,
  TINY_SHOP_TABLES,
} from "../../src/datasets/tinyShop.ts";
import { apiVersion, listDatasets } from "../../src/browser/index.ts";
import builtins from "../../src/datasets/builtins.json" with { type: "json" };
import { registry } from "../../src/datasets/catalog.ts";
import { describeInlineTable } from "../../src/datasets/manifest.ts";

const tiny = { id: "tiny-shop", version: "1" };

test("every registered loader and manifest matches the embedded table contract", () => {
  const ids = new Set<string>();
  for (const key of Object.keys(registry) as (keyof typeof registry)[]) {
    const spec = builtins[key];
    const source = registry[key];
    const manifest = source.manifest();
    assert.ok(!ids.has(spec.dataset.id));
    ids.add(spec.dataset.id);
    assert.deepEqual(source.dataset, spec.dataset);
    assert.deepEqual(manifest.dataset, spec.dataset);
    assert.deepEqual(
      manifest.tables.map((t) => t.name),
      spec.tables,
    );
    assert.deepEqual(Object.keys(source.load(false)), spec.tables);
    assert.equal(!!manifest.rangeTables, "rangeLayout" in spec);
    if (manifest.rangeTables) {
      assert.deepEqual(Object.keys(source.load(true)), spec.tables);
    }
  }
});

test("the public catalog appends Medium shop without moving existing datasets", () => {
  assert.equal(apiVersion, 1);
  const catalog = listDatasets();
  assert.deepEqual(
    catalog.map((m) => m.dataset),
    [
      tiny,
      { id: "bike-share", version: "1" },
      { id: "medium-shop", version: "1" },
    ],
  );
  const [manifest] = catalog;
  assert.equal(manifest.manifestVersion, 1);
  assert.equal(manifest.label, "Tiny shop");
  assert.equal(manifest.source.kind, "inline");
  assert.equal(manifest.source.generator, null);
  assert.deepEqual(
    manifest.presets.slice(0, TINY_SHOP_PRESETS.length),
    TINY_SHOP_PRESETS,
  );
  assert.deepEqual(
    manifest.presets.slice(TINY_SHOP_PRESETS.length).map((preset) => preset.id),
    ["generated-series", "values"],
  );
});

test("the catalog suggests a learning progression independent of catalog order", () => {
  const catalog = listDatasets();
  for (const { learning } of catalog) {
    assert.ok(learning);
    assert.ok(learning.description.trim());
    assert.ok(learning.objectives.length > 0);
    assert.ok(learning.objectives.every((objective) => objective.trim()));
  }
  catalog.sort((a, b) => a.learning!.order - b.learning!.order);
  assert.deepEqual(
    catalog.map(({ dataset, learning }) => [dataset.id, learning?.focus]),
    [
      ["tiny-shop", "Individual operators"],
      ["medium-shop", "Parallel execution"],
      ["bike-share", "Data layout and optimization"],
    ],
  );
});

test("explicit partitions retain empty batches, SQL NULL and field order", () => {
  const table = describeInlineTable("sample", {
    columns: [
      { name: "label", type: "utf8" },
      { name: "n", type: "int32", nullable: false },
    ],
    partitions: [[[], [{ n: 0, label: null }]], [[{ n: 1, label: "NULL" }]]],
  });
  assert.deepEqual(table.partitions, [
    { batchRows: [0, 1] },
    { batchRows: [1] },
  ]);
  assert.equal(table.fields[0].nullable, true);
  assert.deepEqual(table.preview, [
    [null, "0"],
    ["NULL", "1"],
  ]);
});

test("reject a malformed inline value even beyond the preview", () => {
  for (const n of [null, "42", 1.5, 2 ** 31]) {
    assert.throws(
      () =>
        describeInlineTable("sample", {
          columns: [{ name: "n", type: "int32", nullable: false }],
          batches: [[{ n: 1 }, { n: 2 }, { n: 3 }], [{ n }]],
        }),
      /sample\.n/,
    );
  }
});

test("Tiny shop describes supplied batches and positional previews, not scan order", () => {
  const [manifest] = listDatasets();
  assert.deepEqual(manifest.tables, [
    {
      name: "orders",
      fields: [
        { name: "id", type: "Int32", nullable: false },
        { name: "user_id", type: "Int32", nullable: false },
        { name: "region", type: "Utf8", nullable: false },
        { name: "amount", type: "Int32", nullable: false },
      ],
      rowCount: 8,
      partitions: [{ batchRows: [3, 3, 2] }],
      ordering: null,
      preview: [
        ["101", "1", "east", "40"],
        ["102", "2", "west", "15"],
        ["103", "1", "east", "25"],
      ],
    },
    {
      name: "users",
      fields: [
        { name: "id", type: "Int32", nullable: false },
        { name: "name", type: "Utf8", nullable: false },
        { name: "tier", type: "Utf8", nullable: false },
      ],
      rowCount: 4,
      partitions: [{ batchRows: [2, 2] }],
      ordering: null,
      preview: [
        ["1", "Alice", "pro"],
        ["2", "Bob", "free"],
        ["3", "Cara", "pro"],
      ],
    },
  ]);
});

test("the declared join covers every order and matches the first preset's totals", () => {
  const [manifest] = listDatasets();
  assert.deepEqual(manifest.relationships, [
    {
      from: { table: "orders", column: "user_id" },
      to: { table: "users", column: "id" },
    },
  ]);
  const { orders, users } = TINY_SHOP_TABLES;
  assert.ok("batches" in orders && "batches" in users);
  const tiers = new Map(users.batches.flat().map((row) => [row.id, row.tier]));
  assert.equal(tiers.size, 4);
  const totals = {
    pro: { orders: 0, total: 0 },
    free: { orders: 0, total: 0 },
  };
  for (const row of orders.batches.flat()) {
    const tier = tiers.get(row.user_id);
    assert.ok(tier === "pro" || tier === "free");
    assert.ok(typeof row.amount === "number");
    totals[tier].orders++;
    totals[tier].total += row.amount;
  }
  assert.deepEqual(totals, {
    pro: { orders: 5, total: 220 },
    free: { orders: 3, total: 55 },
  });
});

test("editing a catalog snapshot cannot change future reads", () => {
  const before = listDatasets();
  for (const manifest of listDatasets()) {
    manifest.dataset.version = "edited";
    manifest.learning!.objectives.pop();
    manifest.learning!.order = 99;
    manifest.tables[0].preview[0][0] = null;
    manifest.presets[0].sql = "SELECT 0";
    if (manifest.rangeTables) manifest.rangeTables[0].range!.cuts.pop();
  }
  assert.deepEqual(listDatasets(), before);
  assert.equal(before[0].presets[0].sql, TINY_SHOP_PRESETS[0].sql);
});
