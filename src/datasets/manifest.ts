import type { TableManifest } from "../core/queryApi.ts";
export type { DatasetManifest } from "../core/queryApi.ts";

type TableRow = Record<string, string | number | boolean | null>;

/** A memory table: typed columns and rows in batches (one or more partitions). */
export type DataFusionTable = {
  columns: {
    name: string;
    type: "int32" | "int64" | "float64" | "utf8" | "boolean";
    nullable?: boolean;
  }[];
} & ({ batches: TableRow[][] } | { partitions: TableRow[][][] });

// Match memory_table in datafusion-wasm: JSON type names differ from Arrow's.
const arrowTypes = {
  int32: "Int32",
  int64: "Int64",
  float64: "Float64",
  utf8: "Utf8",
  boolean: "Boolean",
};

// Reject bad fixtures before the JSON reader can turn a type mismatch into
// NULL, narrow an out-of-range integer, or receive an already rounded Int64.
function validValue(
  column: DataFusionTable["columns"][number],
  value: unknown,
) {
  if (value == null) return column.nullable !== false;
  switch (column.type) {
    case "int32":
      return (
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= -2147483648 &&
        value <= 2147483647
      );
    case "int64":
      return Number.isSafeInteger(value);
    case "float64":
      return Number.isFinite(value);
    case "utf8":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
  }
}

export function describeInlineTable(
  name: string,
  table: DataFusionTable,
): TableManifest {
  const fields = table.columns.map(({ name, type, nullable = true }) => ({
    name,
    type: arrowTypes[type],
    nullable,
  }));
  const supplied = "partitions" in table ? table.partitions : [table.batches];
  const preview: TableManifest["preview"] = [];
  let rowCount = 0;
  const partitions: TableManifest["partitions"] = [];
  for (const batches of supplied) {
    const batchRows = [];
    for (const batch of batches) {
      batchRows.push(batch.length);
      rowCount += batch.length;
      for (const row of batch) {
        for (const column of table.columns) {
          if (!validValue(column, row[column.name])) {
            throw new Error(`Invalid ${column.type} in ${name}.${column.name}`);
          }
        }
        if (preview.length < 3) {
          preview.push(
            fields.map(({ name }) =>
              row[name] == null ? null : String(row[name]),
            ),
          );
        }
      }
    }
    partitions.push({ batchRows });
  }
  return { name, fields, rowCount, partitions, ordering: null, preview };
}
