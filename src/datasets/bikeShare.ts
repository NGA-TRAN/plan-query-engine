import type { TableManifest } from "../core/queryApi.ts";
import builtins from "./builtins.json" with { type: "json" };
import {
  describeInlineTable,
  type DataFusionTable,
  type DatasetManifest,
} from "./manifest.ts";

declare const __BIKE_RANGE_TABLES__: TableManifest[] | undefined;

// Synthetic v1. Each row depends only on its zero-based index, never on a
// clock, engine settings, partition scheduling or previous catalog reads.
type Fixture = {
  columns: DataFusionTable["columns"];
  partitions: number;
  batches: number;
  batchRows: number;
  row: (i: number) => Record<string, number | string | null>;
};

const fixtures: Record<string, Fixture> = {
  rides: {
    columns: [
      { name: "ride_id", type: "int32", nullable: false },
      { name: "station_id", type: "int32", nullable: false },
      { name: "pass_id", type: "int32", nullable: true },
      { name: "start_hour", type: "int32", nullable: false },
      { name: "minutes", type: "int32", nullable: false },
    ],
    partitions: 2,
    batches: 40,
    batchRows: 1024,
    row: (i) => ({
      ride_id: i + 1,
      // One busy hub, 21 other active stations, two with no departures.
      station_id: i % 4 === 0 ? 1 : 2 + ((i * 5) % 21),
      pass_id: i % 17 === 0 ? null : 1 + (Math.floor(i / 11) % 3),
      start_hour: Math.floor(i / 5) % 24,
      minutes: 3 + ((i * 37) % 89),
    }),
  },
  stations: {
    columns: [
      { name: "id", type: "int32", nullable: false },
      { name: "name", type: "utf8", nullable: false },
      { name: "neighborhood_id", type: "int32", nullable: false },
    ],
    partitions: 1,
    batches: 1,
    batchRows: 24,
    row: (i) => ({
      id: i + 1,
      name: `Dock ${i + 1}`,
      neighborhood_id: 1 + (i % 4),
    }),
  },
  passes: {
    columns: [
      { name: "id", type: "int32", nullable: false },
      { name: "name", type: "utf8", nullable: false },
    ],
    partitions: 1,
    batches: 1,
    batchRows: 3,
    row: (i) => ({ id: i + 1, name: ["Day", "Week", "Annual"][i] }),
  },
  neighborhoods: {
    columns: [
      { name: "id", type: "int32", nullable: false },
      { name: "name", type: "utf8", nullable: false },
    ],
    partitions: 1,
    batches: 1,
    batchRows: 4,
    row: (i) => ({
      id: i + 1,
      name: ["Lantern Hill", "Fern Quay", "Kite Park", "Copper Bend"][i],
    }),
  },
};

// The hub alone has a quarter of all rides. Keep one more station with
// it so the ordered aggregate can finish the hub before partition EOF.
// Keep these split points in sync with datafusion-wasm/src/bike_range.rs.
const cuts = [3, 9, 16];
const rangeKey = (name: string) =>
  name === "rides" ? "station_id" : name === "stations" ? "id" : null;

/** The packaged worker materializes complete batches on first use. */
export function bikeShareTables(
  ranged = false,
): Record<string, DataFusionTable> {
  return Object.fromEntries(
    Object.entries(fixtures).map(([name, spec]) => {
      const columns = structuredClone(spec.columns);
      const key = ranged && rangeKey(name);
      const { batchRows } = spec;
      if (!key) {
        let index = 0;
        const partitions = Array.from({ length: spec.partitions }, () =>
          Array.from({ length: spec.batches }, () =>
            Array.from({ length: batchRows }, () => spec.row(index++)),
          ),
        );
        return [name, { columns, partitions }];
      }
      const parts = Array.from(
        { length: cuts.length + 1 },
        (): ReturnType<Fixture["row"]>[] => [],
      );
      const rowCount = spec.partitions * spec.batches * batchRows;
      for (let i = 0; i < rowCount; i++) {
        const row = spec.row(i);
        const upper = cuts.findIndex((cut) => Number(row[key]) < cut);
        parts[upper < 0 ? cuts.length : upper].push(row);
      }
      return [
        name,
        {
          columns,
          partitions: parts.map((part) => {
            part.sort(
              (a, b) =>
                Number(a[key]) - Number(b[key]) ||
                Number(a.start_hour ?? 0) - Number(b.start_hour ?? 0),
            );
            return Array.from(
              { length: Math.ceil(part.length / batchRows) },
              (_, i) => part.slice(i * batchRows, (i + 1) * batchRows),
            );
          }),
        },
      ];
    }),
  );
}

/** Precomputed at pack time to avoid building all rows on the main thread. */
export function describeBikeRanges(): TableManifest[] {
  return Object.entries(bikeShareTables(true)).map(([name, table]) => {
    const info = describeInlineTable(name, table);
    const key = rangeKey(name);
    if (key) {
      info.range = { key, cuts: [...cuts] };
      info.ordering = {
        scope: "partition",
        keys: (name === "rides" ? [key, "start_hour"] : [key]).map((name) => ({
          name,
          descending: false,
          nullsFirst: true,
        })),
      };
    }
    return info;
  });
}

const hourly = `WITH hourly AS (
  SELECT station_id, start_hour, COUNT(*) AS trips
  FROM rides
  GROUP BY station_id, start_hour
)`;

let rangeTables: TableManifest[] | undefined;

export function bikeShareManifest(): DatasetManifest {
  // Direct TypeScript consumers do not have the pack-time definition.
  rangeTables ??=
    typeof __BIKE_RANGE_TABLES__ === "undefined"
      ? describeBikeRanges()
      : __BIKE_RANGE_TABLES__;
  return {
    manifestVersion: 1,
    dataset: { ...builtins.bikeShare.dataset },
    label: "Bike share",
    learning: {
      order: 3,
      focus: "Data layout and optimization",
      description:
        "Compare plans for the same rides in two layouts: mixed rows and sorted ranges.",
      objectives: [
        "Compare the hourly peak query across layouts without changing the SQL.",
        "Check when station ranges let a join avoid repartitioning.",
        "See how ordering by station and hour affects aggregation.",
      ],
    },
    rangeTables: structuredClone(rangeTables),
    source: {
      kind: "inline",
      attribution: "Synthetic Bike share v1 (src/datasets/bikeShare.ts)",
      generator: null,
    },
    tables: Object.entries(fixtures).map(([name, spec]) => ({
      ...describeInlineTable(name, {
        columns: spec.columns,
        batches: [[spec.row(0), spec.row(1), spec.row(2)]],
      }),
      rowCount: spec.partitions * spec.batches * spec.batchRows,
      partitions: Array.from({ length: spec.partitions }, () => ({
        batchRows: Array(spec.batches).fill(spec.batchRows),
      })),
    })),
    relationships: [
      {
        from: { table: "rides", column: "station_id" },
        to: { table: "stations", column: "id" },
      },
      {
        from: { table: "rides", column: "pass_id" },
        to: { table: "passes", column: "id" },
      },
      {
        from: { table: "stations", column: "neighborhood_id" },
        to: { table: "neighborhoods", column: "id" },
      },
    ],
    presets: [
      {
        id: "neighborhood-passes",
        label: "Ride minutes by neighborhood and pass",
        sql: `SELECT n.name AS neighborhood, p.name AS pass_type,
       COUNT(*) AS trips, SUM(r.minutes) AS total_minutes
FROM rides r
JOIN stations s ON s.id = r.station_id
JOIN neighborhoods n ON n.id = s.neighborhood_id
JOIN passes p ON p.id = r.pass_id
GROUP BY n.name, p.name
ORDER BY total_minutes DESC, neighborhood, pass_type`,
      },
      {
        id: "station-activity",
        label: "Every station, including quiet docks",
        sql: `SELECT s.id, s.name, COUNT(r.ride_id) AS departures,
       MAX(r.minutes) AS longest_ride
FROM stations s
LEFT JOIN rides r ON r.station_id = s.id
GROUP BY s.id, s.name
ORDER BY departures, s.id`,
      },
      {
        id: "long-mornings",
        label: "Long morning rides",
        sql: `SELECT COUNT(*) AS trips, SUM(minutes) AS total_minutes
FROM rides
WHERE start_hour BETWEEN 6 AND 8 AND minutes >= 80`,
      },
      {
        id: "hourly-peak",
        label: "Peak hour counts · two aggregates",
        rangeLayout: true,
        sql: `${hourly}
SELECT station_id, MAX(trips) AS busiest_hour_trips
FROM hourly
GROUP BY station_id`,
      },
      {
        id: "hourly-peak-join",
        label: "Peak hour counts · aggregate → join → aggregate",
        rangeLayout: true,
        sql: `${hourly}
SELECT s.id, s.name, MAX(h.trips) AS busiest_hour_trips
FROM stations s JOIN hourly h ON s.id = h.station_id
GROUP BY s.id, s.name`,
      },
    ],
  };
}
