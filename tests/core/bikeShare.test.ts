import assert from "node:assert/strict";
import test from "node:test";
import { listDatasets, type QueryRequest } from "../../src/browser/index.ts";
import { queryExecutor } from "../../src/core/queryEngine.ts";
import { registry } from "../../src/datasets/catalog.ts";
import {
  bikeShareTables,
  describeBikeRanges,
} from "../../src/datasets/bikeShare.ts";
import { describeInlineTable } from "../../src/datasets/manifest.ts";

const bike = { id: "bike-share", version: "1" };
const tiny = { id: "tiny-shop", version: "1" };

test("Bike share catalog previews and sizes match the supplied batches", () => {
  assert.deepEqual(
    listDatasets().map((d) => d.dataset),
    [tiny, bike],
  );
  const catalog = listDatasets()[1];
  assert.deepEqual(catalog.dataset, bike);
  assert.equal(catalog.source.kind, "inline");
  assert.equal(catalog.label, "Bike share");
  assert.deepEqual(
    catalog.presets.map((p) => p.id),
    [
      "neighborhood-passes",
      "station-activity",
      "long-mornings",
      "hourly-peak",
      "hourly-peak-join",
    ],
  );
  const tables = bikeShareTables();
  assert.deepEqual(
    catalog.tables,
    Object.entries(tables).map(([name, table]) =>
      describeInlineTable(name, table),
    ),
  );
  assert.deepEqual(
    Object.fromEntries(
      catalog.tables.map(({ name, rowCount }) => [name, rowCount]),
    ),
    { rides: 81920, stations: 24, passes: 3, neighborhoods: 4 },
  );
  assert.deepEqual(
    catalog.relationships
      .map(
        ({ from, to }) =>
          `${from.table}.${from.column}=${to.table}.${to.column}`,
      )
      .sort(),
    [
      "rides.pass_id=passes.id",
      "rides.station_id=stations.id",
      "stations.neighborhood_id=neighborhoods.id",
    ],
  );
  assert.deepEqual(tables, bikeShareTables());
  const { rides } = tables;
  assert.ok("partitions" in rides);
  assert.deepEqual(
    rides.partitions.map((p) => p.map((b) => b.length)),
    [Array(40).fill(1024), Array(40).fill(1024)],
  );
  const rows = rides.partitions.flat(2);
  assert.equal(new Set(rows.map((r) => r.ride_id)).size, 81920);
  assert.equal(rows.filter((r) => r.pass_id === null).length, 4819);
  assert.equal(rows.filter((r) => r.station_id === 1).length, 20480);
  assert.equal(new Set(rows.map((r) => r.station_id)).size, 22);
});

test("four aligned Bike ranges preserve all rows and order across batches", () => {
  const { rangeTables } = listDatasets()[1];
  assert.deepEqual(rangeTables, describeBikeRanges());
  const cuts = [3, 9, 16];
  assert.deepEqual(rangeTables[0].range, {
    key: "station_id",
    cuts,
  });
  assert.deepEqual(rangeTables[1].range, { key: "id", cuts });
  assert.deepEqual(
    rangeTables[0].partitions.map((p) => p.batchRows),
    [
      [...Array(22).fill(1024), 877],
      [...Array(17).fill(1024), 148],
      [...Array(20).fill(1024), 2],
      [...Array(19).fill(1024), 1021],
    ],
  );
  assert.deepEqual(
    rangeTables[0].ordering?.keys.map((k) => k.name),
    ["station_id", "start_hour"],
  );
  const original = bikeShareTables();
  const ranged = bikeShareTables(true);
  for (const [name, key] of [
    ["rides", "station_id"],
    ["stations", "id"],
  ]) {
    const table = ranged[name];
    const base = original[name];
    assert.ok("partitions" in table && "partitions" in base);
    assert.equal(table.partitions.length, 4);
    for (const [i, batches] of table.partitions.entries()) {
      const rows = batches.flat();
      assert.ok(rows.length > 0);
      for (const [j, row] of rows.entries()) {
        assert.equal(cuts.filter((cut) => Number(row[key]) >= cut).length, i);
        if (j) {
          const prev = rows[j - 1];
          assert.ok(
            Number(prev[key]) < Number(row[key]) ||
              (prev[key] === row[key] &&
                Number(prev.start_hour) <= Number(row.start_hour)),
          );
        }
      }
    }
    const byId = (r: Record<string, unknown>) => Number(r.ride_id ?? r.id);
    assert.deepEqual(
      table.partitions.flat(2).sort((a, b) => byId(a) - byId(b)),
      base.partitions.flat(2),
    );
  }
});

test("only matching Bike queries generate rows, once per layout per worker", () => {
  const calls: boolean[] = [];
  const execute = queryExecutor(
    (_request, tables) =>
      JSON.stringify({ names: Object.keys(JSON.parse(tables)).sort() }),
    {
      ...registry,
      bikeShare: {
        ...registry.bikeShare,
        load(range) {
          calls.push(range);
          return bikeShareTables(range);
        },
      },
    },
  );
  function run(dataset: QueryRequest["dataset"], rangeLayout = false) {
    return execute({
      version: 1,
      id: "lazy",
      action: "run",
      sql: "SELECT 1",
      dataset,
      settings: { targetPartitions: 2, batchSize: 1024, rangeLayout },
      previewRows: 1,
    });
  }
  assert.deepEqual(run(tiny), { names: ["orders", "users"] });
  assert.deepEqual(run({ ...bike, version: "2" }), { names: [] });
  assert.deepEqual(run({ ...bike, id: "other" }), { names: [] });
  assert.deepEqual(calls, []);
  const first = run(bike);
  assert.deepEqual(first, {
    names: ["neighborhoods", "passes", "rides", "stations"],
  });
  assert.deepEqual(run(tiny), { names: ["orders", "users"] });
  assert.deepEqual(run(bike), first);
  assert.deepEqual(run(bike, true), first);
  assert.deepEqual(run(bike, true), first);
  assert.deepEqual(calls, [false, true]);
});
