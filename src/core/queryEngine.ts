import { registry } from "../datasets/catalog.ts";
import type {
  QueryRequest,
  QueryRun,
  SimulationAggregateArgumentV2,
  SimulationManifestV1,
  SimulationManifestV2,
  SimulationUnavailableV1,
  SimulationUnavailableV2,
  SimulationValue,
} from "./queryApi.ts";
import { wideInteger } from "../datasets/manifest.ts";

// Only the worker can add package identity and Web Crypto fingerprints.
export type BindingRun = Omit<QueryRun, "simulationInputs"> & {
  simulationInputs?:
    | SimulationUnavailableV1
    | SimulationUnavailableV2
    | Pick<
        SimulationManifestV2,
        "version" | "status" | "scans" | "nodes" | "effectiveSettings"
      >
    | Pick<
        SimulationManifestV1,
        "version" | "status" | "scans" | "effectiveSettings"
      >;
};

// Decode only typed cuts and literals, never SQL text, field names or previews.
function decodeScalar(value: unknown): SimulationValue | undefined {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    typeof value === "number"
  )
    return value;
  if (typeof value !== "object") return undefined;
  if ("Int64" in value) return wideInteger("Int64", value.Int64);
  if ("UInt64" in value) return wideInteger("UInt64", value.UInt64);
  return undefined;
}

function reviveArgument(arg: SimulationAggregateArgumentV2): boolean {
  if (arg.kind === "column") return true;
  if (arg.kind === "cast") return reviveArgument(arg.input);
  if (arg.kind === "expression") return arg.children.every(reviveArgument);
  const value = decodeScalar(arg.value);
  if (value === undefined) return false;
  arg.value = value;
  return true;
}

function reviveScalars(run: BindingRun) {
  const inputs = run.simulationInputs;
  if (inputs?.version !== 2 || inputs.status !== "available") return;
  function unavailable(message: string) {
    run.simulationInputs = {
      version: 2,
      status: "unavailable",
      reason: "METADATA_UNAVAILABLE",
      message,
    };
  }
  for (const { aggregateArguments } of inputs.nodes) {
    if (aggregateArguments?.some((args) => !args.every(reviveArgument)))
      return unavailable("Unrepresentable aggregate literal.");
  }
  for (const { partitioning } of [...inputs.nodes, ...inputs.scans]) {
    if (partitioning.kind !== "range") continue;
    for (const point of partitioning.splitPoints) {
      for (const [index, raw] of point.entries()) {
        const decoded = decodeScalar(raw);
        if (decoded === undefined)
          return unavailable("Unrepresentable range cut.");
        point[index] = decoded;
      }
    }
  }
}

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
  function tablesFor(request: Pick<QueryRequest, "dataset" | "settings">) {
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
    const run: BindingRun = JSON.parse(
      querySql(JSON.stringify(request), tablesFor(request)),
    );
    reviveScalars(run);
    return run;
  }
  return Object.assign(execute, { tablesFor });
}
