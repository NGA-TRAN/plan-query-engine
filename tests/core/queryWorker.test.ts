import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  createQueryEngine,
  type QueryJob,
  type QueryReply,
  type QueryWorker,
} from "../../src/browser/queryEngine.ts";
import type { QueryRequest, QueryRun } from "../../src/core/queryApi.ts";

// No browser or WASM needed. Exercise a static-site subpath, not just `/`.
before(() => {
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: new URL("https://example.test/demo/?tool=query"),
  });
});
after(() => Reflect.deleteProperty(globalThis, "location"));

function request(id: string): QueryRequest {
  return {
    version: 1,
    id,
    action: "run",
    sql: "SELECT 1",
    dataset: { id: "tiny-shop", version: "1" },
    settings: { targetPartitions: 1, batchSize: 3 },
    previewRows: 50,
  };
}

function result(id: string): QueryRun {
  return {
    version: 1,
    request: request(id),
    engineVersion: "test",
    status: "ok",
    physicalPlan: "ProjectionExec",
    diagnostics: [],
  };
}

class FakeWorker implements QueryWorker {
  jobs: QueryJob[] = [];
  terminations = 0;
  onmessage: QueryWorker["onmessage"] = null;
  onerror: QueryWorker["onerror"] = null;
  onmessageerror: QueryWorker["onmessageerror"] = null;

  postMessage(job: QueryJob) {
    this.jobs.push(job);
  }
  reply(data: QueryReply) {
    this.onmessage?.(new MessageEvent("message", { data }));
  }
  terminate() {
    this.terminations++;
  }
}

function setup(options: Parameters<typeof createQueryEngine>[0] = {}) {
  const workers: FakeWorker[] = [];
  const engine = createQueryEngine({
    createWorker() {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
    ...options,
  });
  return { engine, workers };
}

test("lazy, single-flight, base-relative; snapshots edits and reuses a healthy worker", async () => {
  const { workers, engine } = setup();
  engine.cancel("a");
  assert.equal(workers.length, 0);
  const draft = request("a");
  const pending = engine.execute(draft);
  draft.id = "b";
  draft.sql = "SELECT 2";
  draft.settings.batchSize = 10;
  draft.dataset.version = "2";
  const [worker] = workers;
  assert.deepEqual(worker.jobs, [
    {
      request: request("a"),
      bindingsUrl: "https://example.test/demo/datafusion/plan_query_engine.js",
      wasmUrl: "https://example.test/demo/datafusion/plan_query_engine_bg.wasm",
    },
  ]);
  const busy = await engine.execute(draft);
  assert.equal(busy.status, "error");
  assert.match(busy.diagnostics[0], /busy/i);
  assert.deepEqual(busy.request, draft);
  assert.equal(worker.jobs.length, 1);
  engine.cancel("b");
  worker.reply(result("a"));
  const completed = await pending;
  assert.deepEqual(completed, result("a"));
  assert.ok(Object.isFrozen(completed.request.settings));
  assert.ok(Object.isFrozen(completed.request.dataset));
  assert.ok(Object.isFrozen(completed.request));

  const next = engine.execute(request("c"));
  worker.reply(result("a"));
  const error = {
    ...result("c"),
    status: "error" as const,
    diagnostics: ["SQL error"],
  };
  worker.reply(error);
  assert.deepEqual(await next, error);
  assert.equal(workers.length, 1);
  assert.equal(worker.terminations, 0);
  engine.dispose();
  engine.dispose();
  assert.equal(worker.terminations, 1);
});

test("IPC registration validates references, partitions and byte limits before worker startup", () => {
  const dataset = { id: "ledger", version: "1" };
  const tables = { sales: [new Uint8Array([1])] };
  const input = { dataset, tables };
  for (const ipcDatasets of [
    [input, input],
    [{ dataset: { id: "tiny-shop", version: "2" }, tables }],
    [{ dataset: { id: " ", version: "1" }, tables }],
    [{ dataset, tables: {} }],
    [{ dataset, tables: { "db.sales": tables.sales } }],
    [{ dataset, tables: { sales: [] } }],
    [{ dataset, tables: { sales: [new Uint8Array()] } }],
    [{ dataset, tables: { sales: Array(129).fill(tables.sales[0]) } }],
    [{ dataset, tables: { sales: [new Uint8Array(16 * 1024 * 1024 + 1)] } }],
  ]) {
    assert.throws(() => setup({ ipcDatasets }), /Arrow|IPC/);
  }
});

test("IPC bytes are private to matching jobs and survive worker retirement", async () => {
  const file = new Uint8Array([0, 1, 2, 3]);
  const dataset = { id: "ledger", version: "1" };
  const { engine, workers } = setup({
    ipcDatasets: [{ dataset, tables: { sales: [file.subarray(1, 3)] } }],
  });
  file.fill(0);
  for (const id of ["first", "retry"]) {
    const pending = engine.execute({ ...request(id), dataset });
    const job = workers.at(-1)!.jobs[0];
    assert.deepEqual(job.ipc?.bytes, new Uint8Array([1, 2]));
    assert.deepEqual(JSON.parse(job.ipc!.descriptor), {
      dataset,
      tables: [{ name: "sales", lengths: [2] }],
    });
    engine.cancel(id);
    assert.deepEqual((await pending).request, { ...request(id), dataset });
  }
  const pending = engine.execute(request("shop"));
  assert.equal(workers.at(-1)!.jobs[0].ipc, undefined);
  engine.dispose();
  await pending;
});

test("reject optimizer inputs that would be lost in object spread or JSON", async () => {
  const { engine, workers } = setup();
  for (const optimizer of [null, false, [], "", new Map()]) {
    const input = request("invalid");
    Object.assign(input.settings, { optimizer });
    const run = await engine.execute(input);
    assert.equal(run.status, "error");
    assert.match(run.diagnostics[0], /optimizer must be a plain object/);
  }
  for (const max_passes of [undefined, NaN, Infinity, 1n]) {
    const input = request("invalid-value");
    Object.assign(input.settings, { optimizer: { max_passes } });
    const run = await engine.execute(input);
    assert.equal(run.status, "error");
    assert.match(run.diagnostics[0], /max_passes/);
  }
  assert.equal(workers.length, 0);
  engine.dispose();
});

test("snapshot passes the selected range layout and optimizer overrides to the worker", async () => {
  const { workers, engine } = setup();
  const input = request("range");
  input.dataset.id = "bike-share";
  const optimizer = {
    subset_repartition_threshold: 0,
    enable_round_robin_repartition: false,
    "datafusion.optimizer.repartition_joins": false,
  };
  input.settings = { ...input.settings, rangeLayout: true, optimizer };
  const expected = structuredClone(input.settings);
  const pending = engine.execute(input);
  optimizer.subset_repartition_threshold = 5;
  optimizer["datafusion.optimizer.repartition_joins"] = true;
  input.settings.rangeLayout = false;
  const [worker] = workers;
  worker.reply(result("range"));
  const run = await pending;
  assert.deepEqual(worker.jobs[0].request.settings, expected);
  assert.deepEqual(run.request.settings, expected);
  assert.ok(Object.isFrozen(run.request.settings.optimizer));
  engine.dispose();
});

test("cancel terminates only the matching job; late events cannot settle a fresh job", async () => {
  const { workers, engine } = setup();
  const bike: QueryRequest = {
    ...request("first"),
    dataset: { id: "bike-share", version: "1" },
    sql: "SELECT COUNT(*) FROM rides",
    settings: { targetPartitions: 2, batchSize: 1024 },
  };
  const draft = structuredClone(bike);
  const first = engine.execute(draft);
  const [old] = workers;
  const late = old.onmessage!;
  draft.id = "edited";
  engine.cancel("edited");
  assert.equal(old.terminations, 0);
  engine.cancel("first");
  engine.cancel("first");
  const cancelled = await first;
  assert.equal(cancelled.status, "cancelled");
  assert.deepEqual(cancelled.request, bike);
  assert.equal(old.terminations, 1);
  assert.equal(old.onmessage, null);
  assert.equal(old.onerror, null);
  assert.equal(old.onmessageerror, null);
  const next = engine.execute(request("next"));
  late(new MessageEvent("message", { data: { id: "next", failure: "init" } }));
  workers[1].reply(result("next"));
  assert.deepEqual(await next, result("next"));
  engine.dispose();
});

test("a slow cold start leaves the full query deadline; warm queries skip startup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { workers, engine } = setup();
  const first = engine.execute(request("cold"));
  const [worker] = workers;
  t.mock.timers.tick(96_000);
  assert.equal(worker.terminations, 0);
  worker.reply({ id: "cold", ready: true });
  t.mock.timers.tick(29_999);
  worker.reply(result("cold"));
  assert.deepEqual(await first, result("cold"));

  const warm = engine.execute(request("warm"));
  t.mock.timers.tick(29_999);
  assert.equal(worker.terminations, 0);
  worker.reply({ id: "warm", ready: true });
  t.mock.timers.tick(1);
  assert.deepEqual((await warm).diagnostics, ["Query timed out."]);
  assert.equal(worker.terminations, 1);
  engine.dispose();
});

test("only a matching first ready signal switches deadlines", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { workers, engine } = setup({
    initializationTimeoutMs: 100,
    queryTimeoutMs: 20,
  });
  const first = engine.execute(request("slow"));
  const [worker] = workers;
  worker.reply({ id: "other", ready: true });
  t.mock.timers.tick(99);
  assert.equal(worker.terminations, 0);
  worker.reply({ id: "slow", ready: true });
  t.mock.timers.tick(19);
  assert.equal(worker.terminations, 0);
  worker.reply({ id: "slow", ready: true });
  t.mock.timers.tick(1);
  assert.deepEqual((await first).diagnostics, ["Query timed out."]);
  assert.equal(worker.terminations, 1);
  engine.dispose();
});

test("startup timeout retires the worker; completion clears both deadlines", async (t) => {
  for (const timeout of [0, Infinity, 1.5, 2 ** 31]) {
    assert.throws(() => setup({ timeoutMs: timeout }), RangeError);
    assert.throws(
      () => setup({ initializationTimeoutMs: timeout }),
      RangeError,
    );
    assert.throws(() => setup({ queryTimeoutMs: timeout }), RangeError);
  }
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { workers, engine } = setup({
    initializationTimeoutMs: 100,
    queryTimeoutMs: 20,
  });
  const first = engine.execute(request("slow"));
  t.mock.timers.tick(100);
  const timeout = await first;
  assert.equal(timeout.status, "error");
  assert.deepEqual(timeout.diagnostics, [
    "DataFusion initialization timed out.",
  ]);
  assert.equal(workers[0].terminations, 1);
  const next = engine.execute(request("fast"));
  workers[1].reply({ id: "fast", ready: true });
  workers[1].reply(result("fast"));
  assert.deepEqual(await next, result("fast"));
  t.mock.timers.tick(100);
  assert.equal(workers[1].terminations, 0);
  const final = engine.execute(request("final"));
  engine.dispose();
  assert.equal((await final).status, "cancelled");
  assert.equal(workers[1].terminations, 1);
  assert.equal((await engine.execute(request("closed"))).status, "error");
  assert.equal(workers.length, 2);
});

test("failed startup, dispatch, initialization and worker faults are local and recoverable", async () => {
  let attempts = 0;
  const workers: FakeWorker[] = [];
  const engine = createQueryEngine({
    createWorker() {
      if (++attempts === 1) throw new Error("sensitive");
      const worker = new FakeWorker();
      if (attempts === 2)
        worker.postMessage = () => {
          throw new Error("sensitive");
        };
      workers.push(worker);
      return worker;
    },
  });
  for (const id of [
    "create",
    "dispatch",
    "init",
    "execute",
    "error",
    "messageerror",
    "malformed",
  ]) {
    const pending = engine.execute(request(id));
    const worker = workers.at(-1)!;
    if (id === "init" || id === "execute") worker.reply({ id, failure: id });
    if (id === "error") {
      const event = new Event("error", { cancelable: true });
      worker.onerror!(event as ErrorEvent);
      assert.ok(event.defaultPrevented);
    }
    if (id === "messageerror")
      worker.onmessageerror!(new MessageEvent("messageerror"));
    if (id === "malformed") worker.onmessage!(new MessageEvent("message"));
    const run = await pending;
    assert.equal(run.status, "error");
    assert.deepEqual(run.request, request(id));
    assert.doesNotMatch(run.diagnostics[0], /sensitive/);
    if (id === "init") assert.match(run.diagnostics[0], /initializ/i);
    if (worker) assert.equal(worker.terminations, 1);
  }
  const next = engine.execute(request("ok"));
  workers.at(-1)!.reply(result("ok"));
  assert.deepEqual(await next, result("ok"));
  engine.dispose();
});

test("only same-origin configured assets are sent to the worker", async () => {
  const { workers, engine } = setup({
    bindingsUrl: "v1/engine.js",
    wasmUrl: "https://example.test/v1/engine.wasm",
  });
  const pending = engine.execute(request("custom"));
  assert.deepEqual(workers[0].jobs[0], {
    request: request("custom"),
    bindingsUrl: "https://example.test/demo/v1/engine.js",
    wasmUrl: "https://example.test/v1/engine.wasm",
  });
  workers[0].reply(result("custom"));
  await pending;
  engine.dispose();
  for (const options of [
    { bindingsUrl: "https://elsewhere.test/engine.js" },
    { wasmUrl: "data:text/plain,not-wasm" },
  ]) {
    const blocked = setup(options);
    assert.equal(
      (await blocked.engine.execute(request("bad"))).status,
      "error",
    );
    assert.equal(blocked.workers.length, 0);
  }
});
