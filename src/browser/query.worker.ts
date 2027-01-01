import { queryExecutor } from "../core/queryEngine.ts";
import type { QueryJob, QueryReply, ResolveJob } from "./queryEngine.ts";
import { bikeTables, completeRun } from "./simulation.ts";

// Dedicated module worker entry only. Never install an SQL handler on Window.
if (typeof document !== "undefined")
  throw new Error("Expected a query worker.");

async function initialize({ bindingsUrl, wasmUrl }: QueryJob) {
  const bindings = await import(/* @vite-ignore */ bindingsUrl);
  if (typeof bindings.query_sql !== "function") {
    throw new Error("Missing query binding.");
  }
  await bindings.default({ module_or_path: wasmUrl });
  const inline = queryExecutor(bindings.query_sql);
  const query = ({ request, ipc }: QueryJob) => {
    const result: ReturnType<typeof inline> = ipc
      ? JSON.parse(
          bindings.query_arrow(
            JSON.stringify(request),
            ipc.descriptor,
            ipc.bytes,
          ),
        )
      : inline(request);
    return completeRun(
      result,
      result.simulationInputs?.status === "available"
        ? inline.tablesFor(request)
        : "",
    );
  };
  return { query, tablesFor: inline.tablesFor };
}

let execute: Awaited<ReturnType<typeof initialize>> | undefined;
self.onmessage = async ({ data }: MessageEvent<QueryJob | ResolveJob>) => {
  // Resolution never initializes WASM, plans SQL or enters the query path.
  if ("resolveBike" in data) {
    const { resolveBike: inputs, port } = data;
    try {
      const cached = execute?.tablesFor({
        dataset: inputs.dataset,
        settings: inputs.effectiveSettings,
      });
      port.postMessage(await bikeTables(inputs, cached));
    } catch {
      port.postMessage(null);
    } finally {
      port.close();
    }
    return;
  }
  const { request } = data;
  try {
    if (!execute) {
      execute = await initialize(data);
      // Notify the controller before synchronous WASM can block this worker.
      self.postMessage({ id: request.id, ready: true } satisfies QueryReply);
    }
    const run = await execute.query(data);
    if (run.version !== 1 || run.request.id !== request.id) {
      throw new Error("Unexpected query response.");
    }
    self.postMessage(run);
  } catch {
    // Do not forward exceptions (which may include SQL, plans or asset URLs).
    // The controller retires this worker; normal SQL errors are QueryRuns.
    self.postMessage({
      id: request.id,
      failure: execute ? "execute" : "init",
    } satisfies QueryReply);
  }
};
