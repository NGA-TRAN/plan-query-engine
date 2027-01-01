import { registry } from "../datasets/catalog.ts";
import type {
  QueryRequest,
  QueryRun,
  SimulationManifestV1,
  SimulationUnavailableV1,
} from "./queryApi.ts";

// Only the worker can add package identity and Web Crypto fingerprints.
export type BindingRun = Omit<QueryRun, "simulationInputs"> & {
  simulationInputs?:
    | SimulationUnavailableV1
    | Pick<
        SimulationManifestV1,
        "version" | "status" | "scans" | "effectiveSettings"
      >;
};

/** Synchronous worker-side adapter, not a main-thread or cancellation API.
 * The binding validates the requested dataset and returns its own snapshot. */
export function queryExecutor(
  querySql: (request: string, tables: string) => string,
  datasets = registry,
) {
  const sources = Object.values(datasets).map(({ dataset, load }) => ({
    dataset,
    load,
    cache: new Map<boolean, string>(),
  }));
  function tablesFor(request: QueryRequest) {
    const { dataset } = request;
    const source = sources.find(
      (s) =>
        s.dataset.id === dataset?.id && s.dataset.version === dataset.version,
    );
    const range = request.settings?.rangeLayout === true;
    let tables = source?.cache.get(range);
    if (source && !tables) {
      tables = JSON.stringify(source.load(range));
      source.cache.set(range, tables);
    }
    // Unknown refs get no data; the binding returns a normal diagnostic.
    return tables ?? "{}";
  }
  function execute(request: QueryRequest): BindingRun {
    return JSON.parse(querySql(JSON.stringify(request), tablesFor(request)));
  }
  return Object.assign(execute, { tablesFor });
}
