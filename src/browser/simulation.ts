import type {
  QueryRun,
  ResolvedSimulationInputs,
  SimulationManifestV2,
  SimulationTableV2,
  SimulationValue,
  SimulationUnavailableV1,
  SimulationUnavailableV2,
} from "../core/queryApi.ts";
import type { BindingRun } from "../core/queryEngine.ts";
import { registry } from "../datasets/catalog.ts";
import {
  describeInlineTable,
  wideInteger,
  type DataFusionTable,
} from "../datasets/manifest.ts";

declare const __QUERY_BUILD__: {
  packageVersion: string;
  wasmFingerprint: string;
};

export function unavailable(
  reason: SimulationUnavailableV1["reason"],
  message: string,
  version: 1 | 2 = 1,
): SimulationUnavailableV1 | SimulationUnavailableV2 {
  return { version, status: "unavailable", reason, message };
}

async function fingerprint(text: string) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(hash), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

// Worker only: hash the very same serialized fixture passed to query_sql.
export async function completeRun(
  raw: BindingRun,
  source: string,
): Promise<QueryRun> {
  const { simulationInputs, ...run } = raw;
  if (!simulationInputs) {
    if (!run.request.simulationInputs || run.status !== "ok") return run;
    return {
      ...run,
      simulationInputs: unavailable(
        "METADATA_UNAVAILABLE",
        "The query binding did not supply simulation metadata.",
        run.request.simulationInputs.version,
      ),
    };
  }
  if (simulationInputs.status === "unavailable")
    return { ...run, simulationInputs };
  if (run.physicalPlan && typeof __QUERY_BUILD__ !== "undefined") {
    try {
      const [planFingerprint, sourceFingerprint] = await Promise.all([
        fingerprint(run.physicalPlan),
        fingerprint(source),
      ]);
      const identity = {
        ...__QUERY_BUILD__,
        bindingId: crypto.randomUUID(),
        planFingerprint,
        dataset: {
          ...run.request.dataset,
          layout: "default" as const,
          fingerprint: sourceFingerprint,
        },
      };
      if (
        simulationInputs.version === 2 &&
        run.request.dataset.id === registry.bikeShare.dataset.id
      ) {
        return {
          ...run,
          simulationInputs: {
            ...simulationInputs,
            ...identity,
            dataset: {
              ...identity.dataset,
              layout: simulationInputs.effectiveSettings.rangeLayout
                ? "sorted-ranges"
                : "mixed",
            },
          },
        };
      }
      return { ...run, simulationInputs: { ...simulationInputs, ...identity } };
    } catch {
      // E.g. Web Crypto is unavailable. Preserve the successful query.
    }
  }
  return {
    ...run,
    simulationInputs: unavailable(
      "METADATA_UNAVAILABLE",
      "Simulation requires a packaged build, physical plan and Web Crypto.",
      simulationInputs.version,
    ),
  };
}

export function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

type Cell = Exclude<SimulationValue, bigint>;
export function simulationCell(type: string, value: Cell): SimulationValue {
  if (value === null || (type !== "Int64" && type !== "UInt64")) return value;
  const integer = wideInteger(type, value);
  if (integer === undefined) throw new Error(`Invalid ${type} fixture cell`);
  return integer;
}

function tablesFor<T extends SimulationValue>(
  source: Record<string, DataFusionTable>,
  names: Set<string>,
  cell: (type: string, value: Cell) => T,
) {
  return Array.from(names, (name) => {
    const table = source[name];
    const { fields } = describeInlineTable(name, table);
    const partitions =
      "partitions" in table ? table.partitions : [table.batches];
    return {
      name,
      fields,
      partitions: partitions.map((batches) => ({
        batches: batches.map((batch) =>
          batch.map((row) =>
            fields.map((field) => cell(field.type, row[field.name] ?? null)),
          ),
        ),
      })),
    };
  });
}

// Only called in the worker. Reuse the exact query input, or regenerate it
// after worker retirement. Do not transfer the full object-row JSON.
export async function bikeTables(
  inputs: SimulationManifestV2,
  cached?: string,
) {
  const range = inputs.effectiveSettings.rangeLayout;
  if (
    inputs.packageVersion !== __QUERY_BUILD__.packageVersion ||
    inputs.wasmFingerprint !== __QUERY_BUILD__.wasmFingerprint
  )
    return null;
  if (inputs.dataset.layout !== (range ? "sorted-ranges" : "mixed"))
    return null;
  const json = cached ?? JSON.stringify(registry.bikeShare.load(range));
  if ((await fingerprint(json)) !== inputs.dataset.fingerprint) return null;
  const tables: SimulationTableV2[] = tablesFor(
    JSON.parse(json),
    new Set(inputs.scans.map((scan) => scan.table)),
    simulationCell,
  );
  if (range) {
    const supplied = registry.bikeShare.manifest().rangeTables;
    for (const table of tables) {
      const spec = supplied?.find((t) => t.name === table.name);
      if (spec?.range) {
        table.sourceRange = { ...spec.range, boundary: "equal-goes-right" };
        table.sourceOrdering = spec.ordering;
      }
    }
  }
  return tables;
}

export async function resolveInputs(
  run: QueryRun,
  loadBike: (
    inputs: SimulationManifestV2,
  ) => Promise<SimulationTableV2[] | null>,
): Promise<ResolvedSimulationInputs> {
  const inputs = run.simulationInputs;
  if (!inputs || !run.physicalPlan || inputs.status !== "available")
    return unavailable(
      "METADATA_UNAVAILABLE",
      "No completed simulation binding.",
      run.request.simulationInputs?.version,
    );
  const entry = Object.values(registry).find(
    ({ dataset }) =>
      dataset.id === inputs.dataset.id &&
      dataset.version === inputs.dataset.version,
  );
  const stale = unavailable(
    "STALE_BINDING",
    "The package or original built-in inputs no longer match.",
    inputs.version,
  );
  if (
    typeof __QUERY_BUILD__ === "undefined" ||
    inputs.packageVersion !== __QUERY_BUILD__.packageVersion ||
    inputs.wasmFingerprint !== __QUERY_BUILD__.wasmFingerprint ||
    !entry
  )
    return stale;
  try {
    const completion = {
      request: run.request,
      engineVersion: run.engineVersion,
      physicalPlan: run.physicalPlan,
    };
    if (entry === registry.bikeShare) {
      if (inputs.version !== 2) return stale;
      const tables = await loadBike(inputs);
      return tables ? freeze({ ...inputs, ...completion, tables }) : stale;
    }
    if (inputs.dataset.layout !== "default") return stale;
    const source = structuredClone(entry.load(false));
    if (
      (await fingerprint(JSON.stringify(source))) !== inputs.dataset.fingerprint
    )
      return stale;
    const names = new Set(inputs.scans.map((scan) => scan.table));
    return inputs.version === 2
      ? freeze({
          ...inputs,
          ...completion,
          tables: tablesFor(source, names, simulationCell),
        })
      : freeze({
          ...inputs,
          ...completion,
          tables: tablesFor(source, names, (_, v) => v),
        });
  } catch {
    return unavailable(
      "METADATA_UNAVAILABLE",
      "Could not resolve the original source batches.",
      inputs.version,
    );
  }
}
