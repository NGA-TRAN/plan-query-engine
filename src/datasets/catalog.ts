import { bikeShareManifest } from "./bikeShare.ts";
import { describeInlineTable, type DatasetManifest } from "./manifest.ts";
import { TINY_SHOP_PRESETS, TINY_SHOP_TABLES } from "./tinyShop.ts";

const tinyShop: DatasetManifest = {
  manifestVersion: 1,
  dataset: { id: "tiny-shop", version: "1" },
  label: "Tiny shop",
  source: {
    kind: "inline",
    attribution: "Synthetic Tiny shop v1 (src/datasets/tinyShop.ts)",
    generator: null,
  },
  tables: Object.entries(TINY_SHOP_TABLES).map(([name, table]) =>
    describeInlineTable(name, table),
  ),
  relationships: [
    {
      from: { table: "orders", column: "user_id" },
      to: { table: "users", column: "id" },
    },
  ],
  presets: [
    ...TINY_SHOP_PRESETS,
    {
      id: "generated-series",
      label: "Generated series",
      sql: "SELECT value AS id, value % 3 AS g FROM generate_series(1, 20)",
    },
    {
      id: "values",
      label: "Inline values",
      sql: "VALUES (1, 'east'), (2, 'west')",
    },
  ],
};

export function listDatasets(): DatasetManifest[] {
  return [structuredClone(tinyShop), bikeShareManifest()];
}
