import { bikeShareManifest, bikeShareTables } from "./bikeShare.ts";
import builtins from "./builtins.json" with { type: "json" };
import {
  describeInlineTable,
  type DataFusionTable,
  type DatasetManifest,
} from "./manifest.ts";
import { mediumShopManifest, mediumShopTables } from "./mediumShop.ts";
import { TINY_SHOP_PRESETS, TINY_SHOP_TABLES } from "./tinyShop.ts";

const tinyShop: DatasetManifest = {
  manifestVersion: 1,
  dataset: builtins.tinyShop.dataset,
  label: "Tiny shop",
  learning: {
    order: 1,
    focus: "Individual operators",
    description: "Follow eight orders through a query plan, one row at a time.",
    objectives: [
      "Trace which rows a scan reads and a filter keeps.",
      "See how a projection selects and renames columns.",
      "Match orders to customers and check group totals by hand.",
    ],
  },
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

type Registration = {
  dataset: DatasetManifest["dataset"];
  manifest: () => DatasetManifest;
  load: (range: boolean) => Record<string, DataFusionTable>;
};

// Rust embeds the same version and table contracts independently of SQL.
export const registry: Record<keyof typeof builtins, Registration> = {
  tinyShop: {
    dataset: builtins.tinyShop.dataset,
    manifest: () => structuredClone(tinyShop),
    load: () => TINY_SHOP_TABLES,
  },
  bikeShare: {
    dataset: builtins.bikeShare.dataset,
    manifest: bikeShareManifest,
    load: bikeShareTables,
  },
  mediumShop: {
    dataset: builtins.mediumShop.dataset,
    manifest: mediumShopManifest,
    load: mediumShopTables,
  },
};

export function listDatasets(): DatasetManifest[] {
  return Object.values(registry).map(({ manifest }) => manifest());
}
