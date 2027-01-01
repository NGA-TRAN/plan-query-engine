import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { expect, test, type Page } from "@playwright/test";
import {
  TINY_SHOP_PRESETS,
  TINY_SHOP_TABLES,
} from "../../src/datasets/tinyShop.ts";
import type { QueryRequest, QueryRun } from "../../src/core/queryApi.ts";

// Test the unpacked npm archive under a nested deployment path, not Vite's
// source loader. Only expose the four runtime files on a temporary port.
const wasm = "**/engine/plan_query_engine_bg.wasm";
const server = createServer((req, res) => {
  const path = req.url ?? "";
  if (path === "/") {
    res.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html>");
    return;
  }
  const file =
    /^\/app\/engine\/(index\.js|worker\.js|plan_query_engine\.js|plan_query_engine_bg\.wasm)$/.exec(
      path,
    )?.[1];
  if (!file) {
    res.writeHead(404).end();
    return;
  }
  res.setHeader(
    "Content-Type",
    file.endsWith(".wasm") ? "application/wasm" : "text/javascript",
  );
  createReadStream(`dist/package/${file}`)
    .on("error", () => res.destroy())
    .pipe(res);
});
let origin: string;
test.use({ channel: process.env.PLAYWRIGHT_CHANNEL });
test.beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No local test port");
  origin = `http://127.0.0.1:${address.port}/`;
});
test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function shop(
  id: string,
  action: QueryRequest["action"] = "run",
): QueryRequest {
  return {
    version: 1,
    id,
    action,
    sql: TINY_SHOP_PRESETS[0].sql,
    dataset: { id: "tiny-shop", version: "1" },
    settings: { targetPartitions: 2, batchSize: 3 },
    previewRows: 10,
  };
}

async function openEngine(page: Page) {
  await page.goto(origin);
  const engine = await page.evaluateHandle(async (url) => {
    const { createQueryEngine }: typeof import("../../src/browser/index.ts") =
      await import(url);
    return createQueryEngine();
  }, new URL("app/engine/index.js", page.url()).href);
  const execute = (request: QueryRequest) =>
    engine.evaluate((controller, input) => controller.execute(input), request);
  async function expectRecovery() {
    await expect.poll(() => page.workers().length).toBe(0);
    expect(await execute(shop("retry"))).toMatchObject({
      status: "ok",
      request: { id: "retry" },
      result: { totalRows: 2 },
    });
    expect(page.workers()).toHaveLength(1);
  }
  return { engine, execute, expectRecovery };
}

test("loads DataFusion lazily and reuses one worker for Tiny shop Run, Explain and Analyze", async ({
  page,
}) => {
  const assets: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/app/engine/plan_query_engine"))
      assets.push(pathname);
  });
  const { execute } = await openEngine(page);
  const selectivity = await page.evaluate(async (url) => {
    const {
      listOptimizerSettings,
    }: typeof import("../../src/browser/index.ts") = await import(url);
    return listOptimizerSettings().find(
      (item) => item.name === "default_filter_selectivity",
    )!;
  }, new URL("app/engine/index.js", page.url()).href);
  expect(selectivity).toMatchObject({
    type: "integer",
    default: 20,
    constraints: { min: 0, max: 100 },
  });
  expect(page.workers()).toHaveLength(0);
  expect(assets).toEqual([]);

  const run = await execute(shop("run"));
  expect(run).toMatchObject({
    status: "ok",
    engineVersion: "56.0.0",
    result: {
      rows: [
        ["pro", "5", "220"],
        ["free", "3", "55"],
      ],
      totalRows: 2,
      truncated: false,
    },
  });
  expect(page.workers()).toHaveLength(1);
  const [worker] = page.workers();

  const explain = await execute(shop("explain", "explain"));
  expect(explain.status).toBe("ok");
  expect(explain.logicalPlan).toContain("orders");
  expect(explain.physicalPlan).toContain("HashJoinExec");
  expect(explain.result).toBeUndefined();
  expect(explain.measuredPlan).toBeUndefined();

  const analyze = await execute(shop("analyze", "analyze"));
  expect(analyze.status).toBe("ok");
  expect(analyze.measuredPlan).toMatch(
    /HashJoinExec.*metrics=\[.*output_rows=8\b/,
  );
  expect(analyze.result).toBeUndefined();
  const invalid = await execute({
    ...shop("invalid"),
    settings: {
      targetPartitions: 2,
      batchSize: 3,
      optimizer: { [selectivity.key]: 101 },
    },
  });
  expect(invalid.status).toBe("error");
  expect(invalid.diagnostics[0]).toContain(selectivity.key);
  const unparsed = shop("unparsed");
  Object.assign(unparsed.settings, {
    optimizer: { prefer_hash_join: "false" },
  });
  expect((await execute(unparsed)).diagnostics[0]).toMatch(
    /prefer_hash_join must be a boolean/,
  );
  const retry = await execute({
    ...shop("retry"),
    sql: `SHOW ${selectivity.key}`,
    settings: {
      targetPartitions: 2,
      batchSize: 3,
      optimizer: { [selectivity.key]: 25 },
    },
  });
  expect(retry.result?.rows).toEqual([[selectivity.key, "25"]]);
  expect(page.workers()[0]).toBe(worker);
  expect(assets).toEqual([
    "/app/engine/plan_query_engine.js",
    "/app/engine/plan_query_engine_bg.wasm",
  ]);
});

test("simulation binds the final physical tree for both actions and edited SQL", async ({
  page,
}) => {
  const { execute } = await openEngine(page);
  const wasmFingerprint = createHash("sha256")
    .update(readFileSync("dist/package/plan_query_engine_bg.wasm"))
    .digest("hex");
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(TINY_SHOP_TABLES))
    .digest("hex");
  const query = "SELECT id AS order_id, amount FROM orders WHERE amount >= 30";
  let id = 0;
  for (const [targetPartitions, batchSize] of [
    [1, 4],
    [2, 2],
    [4, 1024],
  ]) {
    const settings = { targetPartitions, batchSize };
    const groups = batchSize === 2 ? [[0, 1], [2]] : [[0, 1, 2]];
    const cases = [
      { sql: query, paths: [[0, 0]], columns: [[0, 3]] },
      { sql: query.replace("30", "45"), paths: [[0, 0]], columns: [[0, 3]] },
      { sql: "SELECT id FROM orders", paths: [[]], columns: [[0]] },
      { sql: "SELECT amount FROM orders", paths: [[]], columns: [[3]] },
      { sql: "SELECT amount, id FROM orders", paths: [[]], columns: [[3, 0]] },
      {
        sql: "SELECT o.id, p.amount FROM orders o JOIN orders p ON o.user_id=p.user_id",
        paths: batchSize === 2 ? [[0, 0], [1]] : [[0], [1]],
        columns: [
          [0, 1],
          [1, 3],
        ],
      },
    ];
    for (const { sql, paths, columns } of cases) {
      const plain = await execute({
        ...shop(String(++id), "explain"),
        sql,
        settings,
      });
      expect(plain.simulationInputs).toBeUndefined();
      for (const action of ["explain", "analyze"] as const) {
        const run = await execute({
          ...shop(String(++id), action),
          sql,
          settings,
          simulationInputs: { version: 1 },
        });
        expect(run.status).toBe("ok");
        expect(run.physicalPlan).toBe(plain.physicalPlan);
        expect(Boolean(run.measuredPlan)).toBe(action === "analyze");
        const manifest = run.simulationInputs;
        expect(manifest).toMatchObject({
          version: 1,
          status: "available",
          wasmFingerprint,
          planFingerprint: createHash("sha256")
            .update(plain.physicalPlan!)
            .digest("hex"),
          effectiveSettings: {
            ...settings,
            optimizer: { default_filter_selectivity: 20 },
          },
          dataset: {
            id: "tiny-shop",
            version: "1",
            layout: "default",
            fingerprint,
          },
        });
        if (manifest?.status !== "available")
          throw new Error("Missing scan metadata");
        expect(manifest).not.toHaveProperty("tables");
        expect(manifest.scans.map((scan) => scan.path)).toEqual(paths);
        expect(
          manifest.scans.map((scan) =>
            scan.outputSchema.map((f) => f.sourceIndex),
          ),
        ).toEqual(columns);
        for (const scan of manifest.scans) {
          expect(scan).toMatchObject({
            table: "orders",
            partitioning: { kind: "unknown", count: groups.length },
            ordering: null,
            fetch: null,
            partitions: groups.map((group, index) => ({
              index,
              batches: group.map((sourceBatch) => ({
                sourcePartition: 0,
                sourceBatch,
                rowCount: sourceBatch === 2 ? 2 : 3,
              })),
            })),
          });
        }
      }
    }
  }
});

test("resolution is lazy, immutable and independent of later edits, queries and disposal", async ({
  page,
}) => {
  const { engine } = await openEngine(page);
  const result = await engine.evaluate(
    async (controller, request) => {
      const run = await controller.execute(request);
      request.sql = "SELECT id FROM users";
      request.id = "new";
      request.settings.batchSize = 1024;
      const next = await controller.execute(request);
      const resolve = controller.resolveSimulationInputs!;
      const stale = await resolve(structuredClone(run));
      const payload = await resolve(run);
      const other = await resolve(next);
      controller.dispose();
      if (payload.status !== "available") throw new Error(payload.message);
      const frozen =
        Object.isFrozen(payload) &&
        Object.isFrozen(payload.scans[0].path) &&
        Object.isFrozen(payload.tables[0].partitions[0].batches[0][0]);
      return {
        frozen,
        stale,
        payload: structuredClone(payload),
        other,
        expired: await resolve(run),
      };
    },
    {
      ...shop("original", "analyze"),
      simulationInputs: { version: 1 },
      sql: "SELECT o.id, p.amount FROM orders o JOIN orders p ON o.user_id=p.user_id",
      settings: {
        targetPartitions: 1,
        batchSize: 4,
        optimizer: { enable_dynamic_filter_pushdown: false },
      },
    } satisfies QueryRequest,
  );
  expect(result.frozen).toBe(true);
  expect(result.stale).toMatchObject({
    status: "unavailable",
    reason: "STALE_BINDING",
  });
  expect(result.expired).toMatchObject({
    status: "unavailable",
    reason: "ENGINE_DISPOSED",
  });
  expect(result.other).toMatchObject({
    status: "available",
    tables: [{ name: "users" }],
  });
  expect(result.payload).toMatchObject({
    request: { id: "original", settings: { batchSize: 4 } },
    effectiveSettings: {
      optimizer: { enable_join_dynamic_filter_pushdown: false },
    },
    physicalPlan: expect.stringContaining("HashJoinExec"),
    scans: [{ path: [0] }, { path: [1] }],
  });
  expect(result.payload.tables).toHaveLength(1);
  const orders = result.payload.tables[0];
  expect(orders.fields.map((f) => f.name)).toEqual([
    "id",
    "user_id",
    "region",
    "amount",
  ]);
  expect(orders.partitions[0].batches.map((b) => b.length)).toEqual([3, 3, 2]);
  expect(orders.partitions[0].batches[2][1]).toEqual([108, 1, "west", 50]);
});

test("v2 Run resolves identical plan text to the original scan slots after later requests", async ({
  page,
}) => {
  const { engine } = await openEngine(page);
  const request: QueryRequest = {
    ...shop("first"),
    sql: "SELECT id FROM orders",
    settings: { targetPartitions: 1, batchSize: 4 },
    previewRows: 1,
    simulationInputs: { version: 2 },
  };
  const { first, second, stale, inputs } = await engine.evaluate(
    async (controller, input) => {
      const first = await controller.execute(input);
      input.sql = "SELECT amount FROM orders";
      input.id = "second";
      const second = await controller.execute(input);
      const resolve = controller.resolveSimulationInputs!;
      const stale = await resolve(structuredClone(first));
      const inputs = [await resolve(first), await resolve(second)];
      controller.dispose();
      return { first, second, stale, inputs: structuredClone(inputs) };
    },
    request,
  );
  expect(first.result).toMatchObject({
    rows: [["101"]],
    totalRows: 8,
    truncated: true,
  });
  expect(second.result?.rows).toEqual([["40"]]);
  expect(first.physicalPlan).toBe(second.physicalPlan);
  expect(stale).toMatchObject({
    status: "unavailable",
    reason: "STALE_BINDING",
  });
  for (const [i, run] of [first, second].entries()) {
    const binding = run.simulationInputs;
    if (binding?.status !== "available") throw new Error("Missing Run binding");
    expect(binding).not.toHaveProperty("tables");
    expect(inputs[i]).toMatchObject({
      version: 2,
      status: "available",
      bindingId: binding.bindingId,
      planFingerprint: createHash("sha256")
        .update(run.physicalPlan!)
        .digest("hex"),
      physicalPlan: run.physicalPlan,
      request: run.request,
      scans: [
        {
          path: [],
          table: "orders",
          outputSchema: [{ sourceIndex: i === 0 ? 0 : 3 }],
        },
      ],
    });
    expect(inputs[i]).not.toHaveProperty("result");
    const payload = inputs[i];
    if (payload.status !== "available") throw new Error(payload.message);
    expect(
      payload.tables[0].partitions[0].batches.map((b) => b.length),
    ).toEqual([3, 3, 2]);
  }
});

test("v2 resolution keeps the original Explain and Analyze output separate from playback", async ({
  page,
}) => {
  const { engine } = await openEngine(page);
  const request: QueryRequest = {
    ...shop("original", "explain"),
    simulationInputs: { version: 2 },
  };
  const result = await engine.evaluate(async (controller, input) => {
    const explain = await controller.execute(input);
    const analyze = await controller.execute({
      ...input,
      id: "original-analyze",
      action: "analyze",
    });
    const before = structuredClone([explain, analyze]);
    const playback = [];
    for (const run of [explain, analyze]) {
      const resolved = await controller.resolveSimulationInputs!(run);
      if (resolved.status !== "available") throw new Error(resolved.message);
      playback.push(resolved);
    }
    controller.dispose();
    return { before, after: [explain, analyze], playback };
  }, request);
  expect(result.after).toEqual(result.before);
  const [explain, analyze] = result.before;
  expect(explain.logicalPlan).toContain("orders");
  expect(explain.physicalPlan).toContain("HashJoinExec");
  expect(analyze.measuredPlan).toMatch(/HashJoinExec.*metrics=\[/);
  for (const inputs of result.playback) {
    expect(inputs.physicalPlan).toBe(explain.physicalPlan);
    expect(inputs.physicalPlan).not.toContain("metrics=[");
    expect(inputs).not.toHaveProperty("measuredPlan");
    expect(inputs).not.toHaveProperty("logicalPlan");
  }
});

test("v2 carries ordered physical schemas and only original Medium shop rows", async ({
  page,
}) => {
  const { engine } = await openEngine(page);
  const request: QueryRequest = {
    ...shop("medium", "explain"),
    dataset: { id: "medium-shop", version: "1" },
    sql: "SELECT region, COUNT(*) AS n, SUM(amount) AS total, AVG(amount) AS mean FROM orders GROUP BY region ORDER BY total DESC NULLS FIRST",
    settings: { targetPartitions: 4, batchSize: 16 },
    simulationInputs: { version: 2 },
  };
  const result = await engine.evaluate(async (controller, input) => {
    const explained = await controller.execute(input);
    const analyzed = await controller.execute({
      ...input,
      id: "measured",
      action: "analyze",
    });
    const tiny = await controller.execute({
      ...input,
      id: "tiny",
      dataset: { id: "tiny-shop", version: "1" },
    });
    const payload = await controller.resolveSimulationInputs!(explained);
    controller.dispose();
    if (payload.status !== "available" || payload.version !== 2)
      throw new Error(JSON.stringify(payload));
    return {
      payload: structuredClone(payload),
      analyzed: analyzed.simulationInputs,
      tiny: tiny.simulationInputs,
    };
  }, request);
  const { payload } = result;
  expect(result.analyzed).toMatchObject({
    version: 2,
    nodes: payload.nodes,
    planFingerprint: payload.planFingerprint,
  });
  expect(result.tiny).toMatchObject({
    version: 2,
    status: "available",
    dataset: { id: "tiny-shop" },
  });
  expect(payload).not.toHaveProperty("measuredPlan");
  expect(payload).not.toHaveProperty("result");
  expect(payload.tables).toHaveLength(1);
  expect(
    payload.tables[0].partitions.map((p) => p.batches.flat().length),
  ).toEqual([251, 173, 109, 67]);
  expect(payload.nodes[0]).toMatchObject({
    path: [],
    ordering: {
      scope: "global",
      keys: [{ outputIndex: 2, descending: true, nullsFirst: true }],
    },
    outputSchema: [
      { name: "region" },
      { name: "n" },
      { name: "total" },
      { name: "mean" },
    ],
  });
  const partial = payload.nodes.find((n) => n.aggregateMode === "Partial")!;
  expect(partial.stateFieldIndices).toEqual([[1], [2], [3, 4]]);
  const amount = { kind: "column", inputIndex: 1 };
  expect(partial.aggregateArguments).toEqual([
    [{ kind: "literal", type: "Int64", value: 1n }],
    [{ kind: "cast", type: "Int64", input: amount }],
    [{ kind: "cast", type: "Float64", input: amount }],
  ]);
  const final = payload.nodes.find(
    (n) => n.aggregateMode === "FinalPartitioned",
  )!;
  expect(final.aggregateArguments).toEqual([
    [{ kind: "column", inputIndex: 1 }],
    [{ kind: "column", inputIndex: 2 }],
    [
      { kind: "column", inputIndex: 3 },
      { kind: "column", inputIndex: 4 },
    ],
  ]);
  expect(partial.outputSchema.map((f) => [f.name, f.type, f.nullable])).toEqual(
    [
      ["region", "Utf8", false],
      ["count(Int64(1))[count]", "Int64", false],
      ["sum(orders.amount)[sum]", "Int64", true],
      ["avg(orders.amount)[count]", "UInt64", true],
      ["avg(orders.amount)[sum]", "Float64", true],
    ],
  );
  expect(
    payload.nodes.find((n) => n.operator === "RepartitionExec"),
  ).toMatchObject({
    outputSchema: partial.outputSchema,
    partitioning: {
      kind: "hash",
      count: 4,
      keys: [{ expression: "region@0", outputIndex: 0 }],
    },
  });
  expect(payload.nodes.at(-1)?.path).toEqual(payload.scans[0].path);
});

test("Explain and resolution never evaluate expressions, and preserve fetch and empty projections", async ({
  page,
}) => {
  const { engine, execute } = await openEngine(page);
  const request: QueryRequest = {
    ...shop("no-execution", "explain"),
    settings: { targetPartitions: 1, batchSize: 4 },
    sql: "SELECT amount / (id - id) FROM orders",
    simulationInputs: { version: 1 },
  };
  const inputs = await engine.evaluate(
    async (controller, input) =>
      controller.resolveSimulationInputs!(await controller.execute(input)),
    request,
  );
  expect(inputs.status).toBe("available");
  const analyzed = await execute({
    ...request,
    id: "execution",
    action: "analyze",
  });
  expect(analyzed.status).toBe("error");
  expect(analyzed.diagnostics.join(" ")).toMatch(
    /divide by zero|division by zero/i,
  );
  expect(analyzed.simulationInputs).toBeUndefined();
  const limited = await execute({
    ...request,
    id: "fetch",
    sql: "SELECT amount, id FROM orders LIMIT 2",
  });
  expect(limited.simulationInputs).toMatchObject({
    scans: [
      {
        fetch: 2,
        outputSchema: [
          { name: "amount", sourceIndex: 3 },
          { name: "id", sourceIndex: 0 },
        ],
      },
    ],
  });
  const empty = await execute({
    ...request,
    id: "zero",
    sql: "SELECT 1 FROM orders",
  });
  expect(empty.simulationInputs).toMatchObject({
    scans: [
      {
        outputSchema: [],
        partitions: [
          { batches: [{ rowCount: 3 }, { rowCount: 3 }, { rowCount: 2 }] },
        ],
      },
    ],
  });
});

test("absent or unsupported inputs never produce a partial simulation", async ({
  page,
}) => {
  const { execute } = await openEngine(page);
  for (const [sql, reason] of [
    ["SELECT COUNT(*) FROM orders", "NO_PHYSICAL_SCAN"],
    ["SELECT * FROM generate_series(1,10)", "UNSUPPORTED_SOURCE"],
    ["VALUES (1),(2)", "UNSUPPORTED_SOURCE"],
    [
      "SELECT id FROM orders UNION ALL SELECT 1 FROM generate_series(1,2)",
      "UNSUPPORTED_SOURCE",
    ],
  ]) {
    const run = await execute({
      ...shop(sql, "explain"),
      sql,
      simulationInputs: { version: 1 },
    });
    expect(run.status).toBe("ok");
    expect(run.simulationInputs).toMatchObject({
      status: "unavailable",
      reason,
      message: expect.any(String),
    });
  }
});

test("registered IPC partitions match native DataFusion and stay local to their engine", async ({
  page,
}) => {
  const fixture: { sales: number[][]; shops: number[][]; native: QueryRun } =
    JSON.parse(
      execFileSync(
        "cargo",
        ["run", "--locked", "--quiet", "--example", "arrow"],
        {
          cwd: "datafusion-wasm",
          encoding: "utf8",
          env: { ...process.env, CARGO_PROFILE_DEV_DEBUG: "0" },
        },
      ),
    );
  const { native } = fixture;
  const { execute: builtinsOnly } = await openEngine(page);
  expect((await builtinsOnly(native.request)).status).toBe("error");
  const engine = await page.evaluateHandle(
    async ({ url, sales, shops, dataset }) => {
      const { createQueryEngine }: typeof import("../../src/browser/index.ts") =
        await import(url);
      const files = sales.map((data) => new Uint8Array(data));
      const ids = new Uint8Array(shops[0]);
      const controller = createQueryEngine({
        ipcDatasets: [
          { dataset, tables: { sales: files, shops: [ids] } },
          {
            dataset: { ...dataset, version: "2" },
            tables: { sales: [files[0], ids] },
          },
          {
            dataset: { ...dataset, version: "3" },
            tables: { sales: [ids.subarray(0, 5)] },
          },
        ],
      });
      files[0].fill(0);
      return controller;
    },
    {
      url: new URL("app/engine/index.js", page.url()).href,
      sales: fixture.sales,
      shops: fixture.shops,
      dataset: native.request.dataset,
    },
  );
  let id = 0;
  const run = (overrides: Partial<QueryRequest> = {}) =>
    engine.evaluate((controller, request) => controller.execute(request), {
      ...native.request,
      ...overrides,
      id: `ipc-${++id}`,
    });
  expect((await run()).result).toEqual(native.result);
  const key = "datafusion.optimizer.join_reordering";
  const configured = await run({
    sql: `SHOW ${key}`,
    settings: { ...native.request.settings, optimizer: { [key]: false } },
  });
  expect(configured.result?.rows).toEqual([[key, "false"]]);
  const explained = await run({ action: "explain" });
  expect(explained.logicalPlan).toContain("sales");
  expect(explained.physicalPlan).toContain(
    "DataSourceExec: partitions=2, partition_sizes=[1, 1]",
  );
  expect((await run({ action: "analyze" })).measuredPlan).toContain(
    "output_rows=",
  );
  for (const version of ["2", "3", "unknown"]) {
    const bad = await run({
      dataset: { id: "ledger", version },
      sql: "SELECT * FROM sales",
    });
    expect(bad.status).toBe("error");
    if (version === "2")
      expect(bad.diagnostics[0]).toContain("Mismatched Arrow schemas");
  }
  expect((await run({ sql: "DROP TABLE sales" })).status).toBe("error");
  expect((await run({ sql: "SELECT * FROM orders" })).status).toBe("error");
  expect(
    (await run({ settings: { ...native.request.settings, rangeLayout: true } }))
      .status,
  ).toBe("error");
  expect((await run(shop("switch"))).status).toBe("ok");
  expect((await run({ previewRows: 1 })).result).toMatchObject({
    totalRows: 2,
    truncated: true,
  });
  await engine.evaluate((controller) => controller.dispose());
});

test("v2 resolves both Bike layouts from one worker, including cuts and physical assignments", async ({
  page,
}) => {
  const { engine } = await openEngine(page);
  const preset = await page.evaluate(async (url) => {
    const { listDatasets }: typeof import("../../src/browser/index.ts") =
      await import(url);
    return listDatasets()
      .find((d) => d.dataset.id === "bike-share")!
      .presets.find((p) => p.id === "hourly-peak-join")!;
  }, new URL("app/engine/index.js", page.url()).href);
  const result = await engine.evaluate(async (controller, sql) => {
    const runs = [];
    for (const [action, rangeLayout] of [
      ["explain", false],
      ["analyze", true],
      ["run", false],
      ["run", true],
    ] as const) {
      const run = await controller.execute({
        version: 1,
        id: `${action}-${rangeLayout}`,
        dataset: { id: "bike-share", version: "1" },
        action,
        sql,
        previewRows: 0,
        settings: { rangeLayout, targetPartitions: 4, batchSize: 1024 },
        simulationInputs: { version: 2 },
      });
      runs.push(run);
    }
    const summaries = [];
    for (const run of runs) {
      const payload = await controller.resolveSimulationInputs!(run);
      if (payload.status !== "available" || payload.version !== 2)
        throw new Error(JSON.stringify(payload));
      const rides = payload.tables.find((t) => t.name === "rides")!;
      const scan = payload.scans.find((s) => s.table === "rides")!;
      const node = payload.nodes.find(
        (n) => JSON.stringify(n.path) === JSON.stringify(scan.path),
      )!;
      const refs = scan.partitions.flatMap((p) => p.batches);
      const rows = rides.partitions.flatMap((p) => p.batches.flat());
      summaries.push({
        layout: payload.dataset.layout,
        range: payload.effectiveSettings.rangeLayout,
        original: rides.partitions.map((p) => p.batches.length),
        planned: scan.partitions.map((p) => p.batches.length),
        assignments: new Set(
          refs.map((b) => `${b.sourcePartition}/${b.sourceBatch}`),
        ).size,
        valid: refs.every(
          (b) =>
            rides.partitions[b.sourcePartition].batches[b.sourceBatch]
              .length === b.rowCount,
        ),
        count: rows.length,
        nulls: rows.filter((r) => r[2] === null).length,
        tables: payload.tables.map((t) => t.name).sort(),
        sourceRange: rides.sourceRange,
        first: rides.partitions.map((p) => p.batches[0][0][1]),
        ordering: node.ordering,
        partitioning: node.partitioning,
        frozen: Object.isFrozen(rows[0]),
      });
    }
    return summaries;
  }, preset.sql);
  expect(page.workers()).toHaveLength(1);
  expect(result.slice(2)).toEqual(result.slice(0, 2));
  for (const summary of result)
    expect(summary).toMatchObject({
      valid: true,
      count: 81920,
      nulls: 4819,
      frozen: true,
      tables: ["rides", "stations"],
    });
  expect(result[0]).toMatchObject({
    layout: "mixed",
    range: false,
    original: [40, 40],
    planned: [20, 20, 20, 20],
    assignments: 80,
    ordering: null,
    partitioning: { kind: "unknown", count: 4 },
  });
  expect(result[1]).toMatchObject({
    layout: "sorted-ranges",
    range: true,
    original: [23, 18, 21, 20],
    planned: [23, 18, 21, 20],
    assignments: 82,
    first: [1, 3, 9, 16],
    sourceRange: {
      key: "station_id",
      cuts: [3, 9, 16],
      boundary: "equal-goes-right",
    },
    ordering: {
      scope: "partition",
      keys: [
        { outputIndex: 0, descending: false, nullsFirst: true },
        { outputIndex: 1, descending: false, nullsFirst: true },
      ],
    },
    partitioning: {
      kind: "range",
      count: 4,
      keys: [{ outputIndex: 0 }],
      splitPoints: [[3], [9], [16]],
      boundary: "equal-goes-right",
    },
  });
});

test("v2 resolves a completed Bike Explain after cancellation without loading WASM again", async ({
  page,
}) => {
  let downloads = 0;
  page.on("request", (req) => {
    if (req.url().endsWith("plan_query_engine_bg.wasm")) downloads++;
  });
  const { engine } = await openEngine(page);
  const result = await engine.evaluate(async (controller, next) => {
    const run = await controller.execute({
      ...next,
      id: "bike",
      action: "explain",
      dataset: { id: "bike-share", version: "1" },
      // Executing this expression would fail at runtime.
      sql: "SELECT id / (id - id) FROM stations",
      simulationInputs: { version: 2 },
      settings: { targetPartitions: 4, batchSize: 1024, rangeLayout: true },
    });
    const pending = controller.execute(next);
    controller.cancel(next.id);
    const cancelled = await pending;
    const payload = await controller.resolveSimulationInputs!(run);
    controller.dispose();
    if (payload.status !== "available") throw new Error(payload.message);
    return {
      cancelled: cancelled.status,
      names: payload.tables.map((table) => table.name),
      counts: payload.tables[0].partitions.map((p) => p.batches.flat().length),
    };
  }, shop("cancel"));
  expect(result).toEqual({
    cancelled: "cancelled",
    names: ["stations"],
    counts: [2, 6, 7, 9],
  });
  expect(downloads).toBe(1);
});

test("the packaged catalog can drive a range join after a Tiny shop query", async ({
  page,
}) => {
  const { engine, execute } = await openEngine(page);
  expect((await execute(shop("first"))).status).toBe("ok");
  const [worker] = page.workers();
  const bike = await page.evaluate(async (url) => {
    const { listDatasets }: typeof import("../../src/browser/index.ts") =
      await import(url);
    return listDatasets().find((data) => data.dataset.id === "bike-share")!;
  }, new URL("app/engine/index.js", page.url()).href);
  const preset = bike.presets.find((item) => item.id === "hourly-peak-join")!;
  const result = await execute({
    ...shop("range"),
    dataset: bike.dataset,
    sql: preset.sql,
    settings: {
      targetPartitions: 4,
      batchSize: 1024,
      rangeLayout: preset.rangeLayout,
      optimizer: {
        hash_join_single_partition_threshold: 0,
        hash_join_single_partition_threshold_rows: 0,
        preserve_file_partitions: 1,
        subset_repartition_threshold: 0,
        enable_round_robin_repartition: false,
      },
    },
  });
  expect(result.status).toBe("ok");
  expect(result.result).toMatchObject({ totalRows: 22, truncated: true });
  expect(result.physicalPlan).toContain("HashJoinExec: mode=Partitioned");
  expect(result.physicalPlan).not.toContain("RepartitionExec");
  expect(page.workers()[0]).toBe(worker);
  await engine.evaluate((controller) => controller.dispose());
  await expect.poll(() => page.workers().length).toBe(0);
});

test("cancels active SQL on a warm worker and recovers on a fresh worker", async ({
  page,
}) => {
  const { engine, execute, expectRecovery } = await openEngine(page);
  expect((await execute(shop("warm"))).status).toBe("ok");
  const [warm] = page.workers();

  // Worker listeners run in registration order. Put a one-shot delivery
  // signal ahead of the unchanged synchronous WASM handler, off its reply port.
  await warm.evaluate(() => {
    const execute = self.onmessage;
    self.onmessage = null;
    self.addEventListener(
      "message",
      ({ data }) => {
        const started = new BroadcastChannel("query-started");
        started.postMessage(data.request.id);
        started.close();
      },
      { once: true },
    );
    self.onmessage = execute;
  });
  const cancelled = await engine.evaluate(
    async (controller, request) => {
      const started = new BroadcastChannel("query-started");
      started.onmessage = ({ data }) => controller.cancel(data);
      try {
        return await controller.execute(request);
      } finally {
        started.close();
      }
    },
    {
      ...shop("expensive"),
      // Finite streaming input, one accumulator, no sort or materialized join.
      sql: "SELECT SUM(value % 97) FROM generate_series(1, 10000000)",
      settings: { targetPartitions: 1, batchSize: 128 },
    },
  );
  expect(cancelled).toMatchObject({
    status: "cancelled",
    request: { id: "expensive" },
  });
  await expectRecovery();
  expect(page.workers()[0]).not.toBe(warm);
});

test("missing WASM reports an initialization error and the next run retries", async ({
  page,
}) => {
  const { execute, expectRecovery } = await openEngine(page);
  await page.route(wasm, (route) => route.fulfill({ status: 404 }), {
    times: 1,
  });
  const failed = await execute(shop("missing"));
  expect(failed.status).toBe("error");
  expect(failed.diagnostics[0]).toContain("Could not initialize DataFusion");
  await expectRecovery();
});

test("a 96-second WASM download does not consume the query deadline", async ({
  page,
}) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  const { execute } = await openEngine(page);
  await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
  await page.route(
    wasm,
    async (route) => {
      await page.clock.fastForward(96_000);
      await route.continue();
    },
    { times: 1 },
  );
  expect(await execute(shop("cold"))).toMatchObject({
    status: "ok",
    result: { totalRows: 2 },
  });
  const [worker] = page.workers();
  await page.clock.fastForward(180_000);
  expect((await execute(shop("warm", "explain"))).status).toBe("ok");
  expect(page.workers()[0]).toBe(worker);
});

test("a stalled WASM download reports an initialization timeout and can retry", async ({
  page,
}) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  const { execute, expectRecovery } = await openEngine(page);
  await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
  await page.route(
    wasm,
    async (route) => {
      // Advance only once the real worker is waiting for its WASM response.
      await page.clock.fastForward(180_000);
      await route.abort();
    },
    { times: 1 },
  );
  expect(await execute(shop("deadline"))).toMatchObject({
    status: "error",
    diagnostics: ["DataFusion initialization timed out."],
  });
  await expectRecovery();
});
