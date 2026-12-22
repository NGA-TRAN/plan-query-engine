import { bikeShareTables } from "../datasets/bikeShare.ts";
import type { DataFusionTable } from "../datasets/manifest.ts";
import { TINY_SHOP_TABLES } from "../datasets/tinyShop.ts";
import type { QueryRequest, QueryRun } from "./queryApi.ts";

/** Synchronous worker-side adapter, not a main-thread or cancellation API.
 * The binding validates the requested dataset and returns its own snapshot. */
export function queryExecutor(
  querySql: (request: string, tables: string) => string,
  bikeShare: (
    rangeLayout: boolean,
  ) => Record<string, DataFusionTable> = bikeShareTables,
) {
  const tinyShop = JSON.stringify(TINY_SHOP_TABLES);
  const bikes = new Map<boolean, string>();
  return (request: QueryRequest): QueryRun => {
    const { dataset } = request;
    let tables = tinyShop;
    if (dataset?.id === "bike-share" && dataset.version === "1") {
      const range = request.settings?.rangeLayout === true;
      tables = bikes.get(range) ?? JSON.stringify(bikeShare(range));
      bikes.set(range, tables);
    }
    // Unsupported IDs/versions fail the binding's independent dataset check.
    return JSON.parse(querySql(JSON.stringify(request), tables));
  };
}
