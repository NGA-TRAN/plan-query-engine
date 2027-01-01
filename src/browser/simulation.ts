import type {
  QueryRun,
  ResolvedSimulationInputsV1,
  SimulationTableV1,
  SimulationUnavailableV1,
} from "../core/queryApi.ts";
import type { BindingRun } from "../core/queryEngine.ts";
import { registry } from "../datasets/catalog.ts";
import { describeInlineTable } from "../datasets/manifest.ts";

declare const __QUERY_BUILD__: {
  packageVersion: string;
  wasmFingerprint: string;
};

export function unavailable(
  reason: SimulationUnavailableV1["reason"],
  message: string,
): SimulationUnavailableV1 {
  return { version: 1, status: "unavailable", reason, message };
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
      return {
        ...run,
        simulationInputs: {
          ...simulationInputs,
          ...__QUERY_BUILD__,
          bindingId: crypto.randomUUID(),
          planFingerprint,
          dataset: {
            ...run.request.dataset,
            layout: "default",
            fingerprint: sourceFingerprint,
          },
        },
      };
    } catch {
      // E.g. Web Crypto is unavailable. Preserve the successful query.
    }
  }
  return {
    ...run,
    simulationInputs: unavailable(
      "METADATA_UNAVAILABLE",
      "Simulation requires a packaged build, physical plan and Web Crypto.",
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

// Tiny shop is already bundled in the browser catalog. Resolve from the
// pinned copy, without messaging a (possibly busy or restarted) worker.
export async function resolveInputs(
  run: QueryRun,
): Promise<ResolvedSimulationInputsV1> {
  const inputs = run.simulationInputs;
  if (!inputs || !run.physicalPlan || inputs.status !== "available")
    return unavailable(
      "METADATA_UNAVAILABLE",
      "No completed simulation binding.",
    );
  const { dataset, load } = registry.tinyShop;
  const stale = unavailable(
    "STALE_BINDING",
    "The package or original Tiny shop inputs no longer match.",
  );
  if (
    typeof __QUERY_BUILD__ === "undefined" ||
    inputs.packageVersion !== __QUERY_BUILD__.packageVersion ||
    inputs.wasmFingerprint !== __QUERY_BUILD__.wasmFingerprint ||
    inputs.dataset.id !== dataset.id ||
    inputs.dataset.version !== dataset.version ||
    inputs.dataset.layout !== "default"
  )
    return stale;
  try {
    const source = structuredClone(load(false));
    if (
      (await fingerprint(JSON.stringify(source))) !== inputs.dataset.fingerprint
    )
      return stale;
    const tables: SimulationTableV1[] = [];
    for (const name of new Set(inputs.scans.map((scan) => scan.table))) {
      const table = source[name];
      const { fields } = describeInlineTable(name, table);
      const partitions =
        "partitions" in table ? table.partitions : [table.batches];
      tables.push({
        name,
        fields,
        partitions: partitions.map((batches) => ({
          batches: batches.map((batch) =>
            batch.map((row) => fields.map((field) => row[field.name] ?? null)),
          ),
        })),
      });
    }
    return freeze({
      ...inputs,
      request: run.request,
      engineVersion: run.engineVersion,
      physicalPlan: run.physicalPlan,
      tables,
    });
  } catch {
    return stale;
  }
}
