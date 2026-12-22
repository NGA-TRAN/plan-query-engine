import { once } from "node:events";
import { createReadStream } from "node:fs";
import { createServer } from "node:http";
import { expect, test, type Page } from "@playwright/test";
import { TINY_SHOP_PRESETS } from "../../src/datasets/tinyShop.ts";
import type { QueryRequest } from "../../src/core/queryApi.ts";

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
  expect(page.workers()[0]).toBe(worker);
  expect(assets).toEqual([
    "/app/engine/plan_query_engine.js",
    "/app/engine/plan_query_engine_bg.wasm",
  ]);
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

test("the deadline covers WASM startup and the next run can recover", async ({
  page,
}) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  const { execute, expectRecovery } = await openEngine(page);
  await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
  await page.route(
    wasm,
    async (route) => {
      // Advance only once the real worker is waiting for its WASM response.
      await page.clock.fastForward(30_000);
      await route.abort();
    },
    { times: 1 },
  );
  expect(await execute(shop("deadline"))).toMatchObject({
    status: "error",
    diagnostics: ["Query timed out."],
  });
  await expectRecovery();
});
