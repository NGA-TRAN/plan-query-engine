// Standalone data contract, also emitted as declarations for local consumers.
export type DatasetRef = { id: string; version: string };
/** Trusted Arrow IPC files in input partition order, one file per partition. */
export type IpcDataset = {
  dataset: DatasetRef;
  tables: Record<string, readonly Uint8Array[]>;
};
export type EngineOptions = {
  ipcDatasets?: readonly IpcDataset[];
  /** Worker startup, bindings and WASM loading. Default: 180,000 ms. */
  initializationTimeoutMs?: number;
  /** Per-request deadline after initialization. Default: 30,000 ms. */
  queryTimeoutMs?: number;
};
export type Field = { name: string; type: string; nullable: boolean };
export type OptimizerSetting = {
  /** Short request name and fully qualified DataFusion key. */
  name: string;
  key: string;
  description: string;
} & (
  | { type: "boolean"; default: boolean; constraints: Record<string, never> }
  | {
      type: "integer";
      default: number;
      constraints: { min: number; max: number };
    }
);

/** Use listOptimizerSettings() for the keys and value types in this build. */
export type OptimizerSettings = {
  [name: string]: number | boolean | undefined;
  hash_join_single_partition_threshold?: number;
  hash_join_single_partition_threshold_rows?: number;
  subset_repartition_threshold?: number;
  preserve_file_partitions?: number;
  enable_round_robin_repartition?: boolean;
};
export type QueryRequest = {
  version: 1;
  id: string;
  action: "run" | "explain" | "analyze";
  sql: string;
  dataset: DatasetRef;
  settings: {
    targetPartitions: number;
    batchSize: number;
    optimizer?: OptimizerSettings;
    rangeLayout?: boolean;
  };
  previewRows: number;
  /** Experimental: opt in when submitting Tiny shop Explain or Analyze. */
  simulationInputs?: { version: 1 };
};
export type ResultPreview = {
  fields: Field[];
  rows: (string | null)[][];
  totalRows: number | null;
  truncated: boolean;
};
export type QueryRun = {
  version: 1;
  request: QueryRequest;
  engineVersion: string;
  status: "ok" | "error" | "cancelled";
  result?: ResultPreview;
  logicalPlan?: string;
  physicalPlan?: string;
  measuredPlan?: string;
  simulationInputs?: SimulationInputsV1;
  diagnostics: string[];
};

export type SimulationUnavailableV1 = {
  version: 1;
  status: "unavailable";
  reason:
    | "UNSUPPORTED_REQUEST"
    | "UNSUPPORTED_SOURCE"
    | "AMBIGUOUS_PLAN"
    | "NO_PHYSICAL_SCAN"
    | "METADATA_UNAVAILABLE"
    | "STALE_BINDING"
    | "ENGINE_DISPOSED";
  message: string;
  path?: number[];
};

export type SimulationScanV1 = {
  /** Zero-based physical children from the unannotated root ([]). */
  path: number[];
  operator: "DataSourceExec";
  table: string;
  outputSchema: (Field & { sourceIndex: number })[];
  partitioning:
    | { kind: "unknown" | "roundRobin"; count: number }
    | { kind: "hash"; count: number; expressions: string[] };
  /** Per-partition Arrow sort keys. Null means no declared guarantee. */
  ordering:
    { expression: string; descending: boolean; nullsFirst: boolean }[] | null;
  /** Per-partition pushed-down row limit, before runtime batch splitting. */
  fetch: number | null;
  /** Planned groups of whole original batches, not runtime stream returns. */
  partitions: {
    index: number;
    batches: {
      sourcePartition: number;
      sourceBatch: number;
      rowCount: number;
    }[];
  }[];
};

export type SimulationManifestV1 = {
  version: 1;
  status: "available";
  bindingId: string;
  packageVersion: string;
  wasmFingerprint: string;
  dataset: DatasetRef & { layout: "default"; fingerprint: string };
  /** SHA-256 of the exact UTF-8 physicalPlan, including trailing newline. */
  planFingerprint: string;
  effectiveSettings: {
    targetPartitions: number;
    batchSize: number;
    optimizer: Record<string, boolean | number>;
    rangeLayout: false;
  };
  scans: SimulationScanV1[];
};

export type SimulationInputsV1 = SimulationManifestV1 | SimulationUnavailableV1;
export type SimulationTableV1 = {
  name: string;
  fields: Field[];
  /** Original, unprojected batches → rows → cells in fields order. */
  partitions: { batches: (number | string | boolean | null)[][][] }[];
};
type Immutable<T> = { readonly [K in keyof T]: Immutable<T[K]> };
/** Independent of the engine after resolution. Safe to structuredClone. */
export type ResolvedSimulationInputsV1 =
  | SimulationUnavailableV1
  | Immutable<
      SimulationManifestV1 & {
        request: QueryRequest;
        engineVersion: string;
        physicalPlan: string;
        tables: SimulationTableV1[];
      }
    >;

type ColumnRef = { table: string; column: string };
export type DatasetManifest = {
  manifestVersion: 1;
  dataset: DatasetRef;
  label: string;
  relationships: { from: ColumnRef; to: ColumnRef }[];
  presets: { id: string; label: string; sql: string; rangeLayout?: boolean }[];
  rangeTables?: TableManifest[];
  source: { kind: "inline"; attribution: string; generator: null };
  tables: TableManifest[];
};

/** Partitions describe supplied data, never engine settings or scan groups. */
export type TableManifest = {
  name: string;
  fields: Field[];
  rowCount: number;
  partitions: { batchRows: number[] }[];
  range?: { key: string; cuts: number[] };
  /** null means no known guarantee, even if the preview looks sorted. */
  ordering: {
    keys: { name: string; descending: boolean; nullsFirst: boolean }[];
    scope: "partition" | "global";
  } | null;
  /** Display values in field order, sampled from the supplied batches. */
  preview: (string | null)[][];
};

export type Engine = {
  execute(request: QueryRequest): Promise<QueryRun>;
  /** Pass the original completed run to the engine that issued it. */
  resolveSimulationInputs?(run: QueryRun): Promise<ResolvedSimulationInputsV1>;
  cancel(id: string): void;
  dispose(): void;
};
