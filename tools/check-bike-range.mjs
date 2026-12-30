// Local plan experiment. Run from the repo root with Node 24.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import console from "node:console";
import process from "node:process";
import {
  bikeShareTables,
  bikeShareManifest,
} from "../src/datasets/bikeShare.ts";

export const optimizer = {
  hash_join_single_partition_threshold: 0,
  hash_join_single_partition_threshold_rows: 0,
  subset_repartition_threshold: 0,
  preserve_file_partitions: 1,
  enable_round_robin_repartition: false,
};
export function checkPlan(physical, join) {
  assert.doesNotMatch(
    physical,
    /RepartitionExec|SortExec|CoalescePartitionsExec/,
  );
  assert.equal(
    physical.match(/AggregateExec: mode=SinglePartitioned/g)?.length,
    2,
  );
  assert.equal(
    physical.match(/DataSourceExec: partitions=4/g)?.length,
    join ? 2 : 1,
  );
  assert.match(
    physical,
    /AggregateExec: mode=SinglePartitioned, .*start_hour.*group_clustering_mode=Full/,
  );
  assert.match(
    physical,
    /partition_sizes=\[23, 18, 21, 20\], output_ordering=station_id@0 ASC, start_hour@1 ASC/,
  );
  if (join) {
    assert.match(
      physical,
      /AggregateExec: mode=SinglePartitioned, .*group_clustering_mode=Partial\(\[0\]\)\n +HashJoinExec/,
    );
    assert.match(
      physical,
      /HashJoinExec: mode=Partitioned.*\n +DataSourceExec: .+output_ordering=id@0 ASC\n[^]*group_clustering_mode=Full/,
    );
  } else {
    assert.doesNotMatch(physical, /JoinExec/);
    assert.equal(physical.match(/group_clustering_mode=Full/g)?.length, 2);
  }
}

function execute(data, rangeLayout, queries) {
  const requests = queries.map((sql, i) => ({
    version: 1,
    id: String(i),
    action: "run",
    sql,
    dataset: { id: "bike-share", version: "1" },
    settings: { targetPartitions: 4, batchSize: 1024, optimizer, rangeLayout },
    previewRows: 1000,
  }));
  const output = execFileSync(
    "cargo",
    ["run", "--locked", "--example", "inline"],
    {
      cwd: "datafusion-wasm",
      env: { ...process.env, CARGO_PROFILE_DEV_DEBUG: "0" },
      encoding: "utf8",
      stdio: ["pipe", "pipe", "inherit"],
      input:
        [data, ...requests].map((v) => JSON.stringify(v)).join("\n") + "\n",
    },
  );
  return output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}
if (import.meta.main) {
  const queries = bikeShareManifest()
    .presets.filter((p) => p.rangeLayout)
    .map((p) => p.sql);
  assert.equal(queries.length, 2);
  // Both inputs have identical station ranges, but only one of two join keys.
  queries.push(`WITH hourly AS (
    SELECT station_id, start_hour, COUNT(*) AS trips FROM rides GROUP BY station_id, start_hour
  )
  SELECT h.station_id, h.start_hour, h.trips, SUM(r.minutes) AS minutes
  FROM hourly h JOIN rides r ON h.station_id = r.station_id AND h.start_hour = r.start_hour
  GROUP BY h.station_id, h.start_hour, h.trips`);
  const tables = bikeShareTables(true);
  const mixed = execute(bikeShareTables(), false, queries);
  const baseline = execute(tables, false, queries);
  const plans = execute(tables, true, queries);
  for (const [i, run] of plans.entries()) {
    console.log(run.physicalPlan ?? run.diagnostics);
    assert.equal(run.status, "ok");
    assert.equal(run.engineVersion, "56.0.0");
    assert.equal(run.result.truncated, false);
    assert.deepEqual(run.result.rows.sort(), baseline[i].result.rows.sort());
    assert.deepEqual(run.result.rows, mixed[i].result.rows.sort());
    assert.match(mixed[i].physicalPlan, /partition_sizes=\[20, 20, 20, 20\]/);
    assert.match(baseline[i].physicalPlan, /RepartitionExec/);
    if (i === 2) {
      assert.match(
        run.physicalPlan,
        /HashJoinExec: mode=Partitioned[^]*RepartitionExec/,
      );
    } else {
      assert.equal(run.result.totalRows, 22);
      checkPlan(run.physicalPlan, i === 1);
    }
  }
  const rides = tables.rides.partitions;
  [rides[0], rides[1]] = [rides[1], rides[0]];
  assert.equal(execute(tables, true, [queries[0]])[0].status, "error");
}
