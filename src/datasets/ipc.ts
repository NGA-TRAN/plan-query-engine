import type { IpcDataset } from "../core/queryApi.ts";
import builtins from "./builtins.json" with { type: "json" };

export type IpcInput = { descriptor: string; bytes: Uint8Array };

/** Copy the caller's views once. Keep the files out of request snapshots,
 * and retain the bytes on the host so worker cancellation is recoverable. */
export function registerIpcDatasets(inputs: readonly IpcDataset[]) {
  const registered = new Map<string, IpcInput>();
  for (const {
    dataset: { id, version },
    tables,
  } of inputs) {
    if (
      typeof id !== "string" ||
      !id.trim() ||
      typeof version !== "string" ||
      !version.trim() ||
      Object.values(builtins).some((entry) => entry.dataset.id === id)
    ) {
      throw new Error("Invalid or reserved Arrow dataset reference");
    }
    const key = JSON.stringify([id, version]);
    if (registered.has(key))
      throw new Error("Duplicate Arrow dataset reference");
    const files: Uint8Array[] = [];
    let size = 0;
    const specs = Object.entries(tables).map(([name, partitions]) => {
      if (
        !/^[a-z_][a-z0-9_]*$/.test(name) ||
        !Array.isArray(partitions) ||
        !partitions.length
      ) {
        throw new Error("Expected a lowercase table name and IPC partitions");
      }
      const lengths = [];
      for (const file of partitions) {
        if (!(file instanceof Uint8Array) || !file.byteLength) {
          throw new Error("Expected nonempty Arrow IPC file bytes");
        }
        size += file.byteLength;
        if (size > 16 * 1024 * 1024 || files.length >= 128) {
          throw new RangeError("Arrow dataset exceeds 16 MiB or 128 files");
        }
        files.push(file);
        lengths.push(file.byteLength);
      }
      return { name, lengths };
    });
    if (!specs.length) throw new Error("Expected at least one Arrow table");
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const file of files) {
      bytes.set(file, offset);
      offset += file.byteLength;
    }
    registered.set(key, {
      descriptor: JSON.stringify({ dataset: { id, version }, tables: specs }),
      bytes,
    });
  }
  return registered;
}
