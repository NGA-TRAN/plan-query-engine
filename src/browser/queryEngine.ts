import type {
  Engine,
  EngineOptions,
  QueryRequest,
  QueryRun,
  SimulationManifestV2,
  SimulationTableV2,
} from "../core/queryApi.ts";
import { registerIpcDatasets, type IpcInput } from "../datasets/ipc.ts";
import { freeze, resolveInputs, unavailable } from "./simulation.ts";

export type QueryJob = {
  request: QueryRequest;
  ipc?: IpcInput;
  bindingsUrl: string;
  wasmUrl: string;
};
export type ResolveJob = {
  resolveBike: SimulationManifestV2;
  port: MessagePort;
};
export type QueryReply =
  | { id: string; ready: true }
  | QueryRun
  | { id: string; failure: "init" | "execute" };

/** Small port for tests and hosts supplying a separately packaged worker. */
export type QueryWorker = {
  onmessage: ((event: MessageEvent<QueryReply>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  onmessageerror: ((event: MessageEvent) => void) | null;
  postMessage(job: QueryJob | ResolveJob, transfer?: Transferable[]): void;
  terminate(): void;
};

type Options = EngineOptions & {
  /** Trusted deployment configuration only, never query or URL parameters. */
  bindingsUrl?: string;
  wasmUrl?: string;
  /** Legacy controller option for the query deadline. */
  timeoutMs?: number;
  createWorker?: () => QueryWorker;
};

function browserWorker() {
  return new Worker(new URL("./query.worker.ts", import.meta.url), {
    type: "module",
  });
}

function asset(path: string) {
  const url = new URL(path, location.href);
  if (
    url.origin !== location.origin ||
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw new Error("Expected a same-origin query engine asset.");
  }
  return url.href;
}

function snapshot(input: QueryRequest): QueryRequest {
  const { version, id, action, sql, dataset, settings, previewRows } = input;
  const { optimizer } = settings;
  return Object.freeze({
    version,
    id,
    action,
    sql,
    previewRows,
    ...(input.simulationInputs !== undefined && {
      simulationInputs: Object.freeze({
        version: input.simulationInputs?.version,
      }),
    }),
    dataset: Object.freeze({ id: dataset.id, version: dataset.version }),
    settings: Object.freeze({
      targetPartitions: settings.targetPartitions,
      batchSize: settings.batchSize,
      ...(settings.rangeLayout !== undefined && {
        rangeLayout: settings.rangeLayout,
      }),
      ...(optimizer !== undefined && {
        optimizer: Object.freeze({ ...optimizer }),
      }),
    }),
  });
}

function failure(
  request: QueryRequest,
  message: string,
  status: "error" | "cancelled" = "error",
): QueryRun {
  return {
    version: 1,
    request,
    engineVersion: "unknown",
    status,
    diagnostics: [message],
  };
}

/**
 * One active request per engine. Concurrent calls resolve with a busy error;
 * nothing is queued or implicitly cancelled. IDs must be unique per invocation.
 * Only a new worker needs an initialization deadline.
 */
export function createQueryEngine({
  bindingsUrl = "datafusion/plan_query_engine.js",
  wasmUrl = "datafusion/plan_query_engine_bg.wasm",
  timeoutMs = 30_000,
  initializationTimeoutMs = 180_000,
  queryTimeoutMs = timeoutMs,
  createWorker = browserWorker,
  ipcDatasets = [],
}: Options = {}): Engine {
  for (const [name, ms] of Object.entries({
    initializationTimeoutMs,
    queryTimeoutMs,
  })) {
    if (!Number.isInteger(ms) || ms < 1 || ms > 2_147_483_647) {
      throw new RangeError(
        `${name} must be a positive 32-bit integer in milliseconds.`,
      );
    }
  }

  const registered = registerIpcDatasets(ipcDatasets);
  const bindings = new WeakSet<QueryRun>();
  const resolutions = new Set<() => void>();
  let worker: QueryWorker | undefined;
  let disposed = false;
  let active:
    | {
        request: QueryRequest;
        initializing: boolean;
        timer: ReturnType<typeof setTimeout>;
        resolve: (run: QueryRun) => void;
      }
    | undefined;

  function finish(run: QueryRun) {
    if (!active) return;
    clearTimeout(active.timer);
    if (
      run.status === "ok" &&
      run.request.simulationInputs &&
      run.simulationInputs
    ) {
      // Object identity, not a caller-controlled request ID or plan string.
      bindings.add(freeze(run));
    }
    active.resolve(run);
    active = undefined;
  }

  // Synchronous WASM cannot handle a cancel message while executing.
  function stop(message: string, status: "error" | "cancelled" = "error") {
    for (const abort of resolutions) abort();
    if (worker) {
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      worker.terminate();
      worker = undefined;
    }
    if (active) finish(failure(active.request, message, status));
  }

  function queryTimer() {
    return setTimeout(() => stop("Query timed out."), queryTimeoutMs);
  }

  // A separate reply port keeps fixture responses out of the SQL lifecycle.
  // If cancellation retired the worker, a temporary worker needs only JS.
  function loadBike(inputs: SimulationManifestV2) {
    return new Promise<SimulationTableV2[] | null>((resolve, reject) => {
      const temporary = !worker || !!active;
      const instance = temporary ? createWorker() : worker!;
      const { port1, port2 } = new MessageChannel();
      function finish(tables?: SimulationTableV2[] | null) {
        if (!resolutions.delete(abort)) return;
        clearTimeout(timer);
        port1.close();
        if (temporary) instance.terminate();
        if (tables === undefined)
          reject(new Error("Source resolution interrupted"));
        else resolve(tables);
      }
      const abort = () => finish();
      const timer = setTimeout(abort, queryTimeoutMs);
      resolutions.add(abort);
      port1.onmessage = ({ data }) => finish(data);
      port1.onmessageerror = abort;
      if (temporary) instance.onerror = abort;
      try {
        instance.postMessage({ resolveBike: inputs, port: port2 }, [port2]);
      } catch {
        abort();
      }
    });
  }

  function start() {
    const instance = createWorker();
    const invalidReply = () => {
      if (worker === instance)
        stop("Could not read the query worker response.");
    };
    instance.onmessage = ({ data }) => {
      if (worker !== instance || !active) return;
      if (!data || typeof data !== "object") return invalidReply();
      const { request } = active;
      if ("ready" in data) {
        if (data.id !== request.id || !active.initializing) return;
        if (data.ready !== true) return invalidReply();
        clearTimeout(active.timer);
        active.initializing = false;
        active.timer = queryTimer();
      } else if ("failure" in data) {
        if (data.id !== request.id) return;
        stop(
          data.failure === "init"
            ? "Could not initialize DataFusion. Check the bindings and WASM assets."
            : "DataFusion execution failed in the query worker.",
        );
      } else if (
        data.version !== 1 ||
        typeof data.request?.id !== "string" ||
        typeof data.engineVersion !== "string" ||
        !["ok", "error", "cancelled"].includes(data.status) ||
        !Array.isArray(data.diagnostics)
      ) {
        invalidReply();
      } else if (data.request.id === request.id) {
        finish({ ...data, request });
      }
    };
    instance.onerror = (event) => {
      event.preventDefault();
      if (worker === instance) stop("The query worker failed.");
    };
    instance.onmessageerror = invalidReply;
    return instance;
  }

  return {
    async execute(input) {
      // Object spread would silently turn e.g. [] into {}.
      const { optimizer } = input.settings;
      if (
        optimizer !== undefined &&
        (!optimizer ||
          typeof optimizer !== "object" ||
          ![null, Object.prototype].includes(Object.getPrototypeOf(optimizer)))
      )
        return failure(input, "settings.optimizer must be a plain object");
      const request = snapshot(input);
      if (disposed) return failure(request, "Query engine is disposed.");
      if (active)
        return failure(
          request,
          "Query engine is busy. Wait or cancel the active query.",
        );

      // Leave JSON scalars (even invalid strings/null) to the binding for
      // setting-specific diagnostics. Reject values lost in transit here.
      for (const [name, value] of Object.entries(
        request.settings.optimizer ?? {},
      )) {
        if (
          value !== null &&
          typeof value !== "boolean" &&
          typeof value !== "string" &&
          !Number.isFinite(value)
        )
          return failure(
            request,
            `Optimizer setting ${name} must be a boolean or finite integer`,
          );
      }

      return new Promise<QueryRun>((resolve) => {
        const initializing = !worker;
        const timer = initializing
          ? setTimeout(
              () => stop("DataFusion initialization timed out."),
              initializationTimeoutMs,
            )
          : queryTimer();
        active = { request, resolve, initializing, timer };
        try {
          const { id, version } = request.dataset;
          const ipc = registered.get(JSON.stringify([id, version]));
          const job = {
            request,
            ...(ipc && { ipc }),
            bindingsUrl: asset(bindingsUrl),
            wasmUrl: asset(wasmUrl),
          };
          worker ??= start();
          worker.postMessage(job);
        } catch {
          stop(
            "Could not start the query. Check worker access and same-origin assets.",
          );
        }
      });
    },
    async resolveSimulationInputs(run) {
      const version = run.request.simulationInputs?.version;
      if (disposed)
        return unavailable(
          "ENGINE_DISPOSED",
          "The issuing query engine has been disposed.",
          version,
        );
      if (!run.simulationInputs)
        return unavailable(
          "METADATA_UNAVAILABLE",
          "Request simulation inputs v2 when submitting Run, Explain or Analyze.",
          version,
        );
      if (!bindings.has(run))
        return unavailable(
          "STALE_BINDING",
          "Pass the original completed run to the engine that issued it.",
          version,
        );
      if (run.simulationInputs.status === "unavailable")
        return run.simulationInputs;
      return resolveInputs(run, loadBike);
    },
    cancel(id) {
      if (active?.request.id === id) stop("Query cancelled.", "cancelled");
    },
    dispose() {
      disposed = true;
      registered.clear();
      stop("Query engine disposed.", "cancelled");
    },
  };
}
