import builtins from "./builtins.json" with { type: "json" };
import {
  describeInlineTable,
  type DataFusionTable,
  type DatasetManifest,
} from "./manifest.ts";
import { SHOP_STARTERS, TINY_SHOP_TABLES } from "./tinyShop.ts";

// Source batches are independent of the execution batch size. Keep a short
// last batch in each partition so the four streams finish at different times.
const batchSize = 32;
const fixtures = {
  orders: {
    sizes: [251, 173, 109, 67],
    row: (i: number) => ({
      id: 101 + i,
      // One in five goes to user 1. Cycle among 2..44; 45..48 have no orders.
      user_id: i % 5 === 0 ? 1 : 2 + ((i * 13) % 43),
      region: ["east", "west", "north", "south"][Math.floor(i / 3) % 4],
      amount: 10 + ((i * 37) % 191),
    }),
  },
  users: {
    sizes: [48],
    row: (i: number) => ({
      id: i + 1,
      name: `User ${i + 1}`,
      tier: ["pro", "free", "plus"][i % 3],
    }),
  },
};

function batchRows(size: number) {
  return Array.from({ length: Math.ceil(size / batchSize) }, (_, b) =>
    Math.min(batchSize, size - b * batchSize),
  );
}

export function mediumShopTables(): Record<string, DataFusionTable> {
  return Object.fromEntries(
    Object.entries(fixtures).map(([name, { sizes, row }]) => {
      let index = 0;
      return [
        name,
        {
          columns: structuredClone(TINY_SHOP_TABLES[name].columns),
          partitions: sizes.map((size) =>
            batchRows(size).map((length) =>
              Array.from({ length }, () => row(index++)),
            ),
          ),
        },
      ];
    }),
  );
}

export function mediumShopManifest(): DatasetManifest {
  return {
    manifestVersion: 1,
    dataset: { ...builtins.mediumShop.dataset },
    label: "Medium shop",
    learning: {
      order: 2,
      focus: "Parallel execution",
      description:
        "Follow batches from four uneven order partitions and see how work is shared.",
      objectives: [
        "Compare how many batches each partition processes.",
        "Trace how hash repartitioning brings rows with the same key together.",
        "See how a final aggregate combines partial results.",
        "Use a left join to find customers with no orders.",
      ],
    },
    source: {
      kind: "inline",
      attribution: "Synthetic Medium shop v1 (src/datasets/mediumShop.ts)",
      generator: null,
    },
    tables: Object.entries(fixtures).map(([name, { sizes, row }]) => ({
      ...describeInlineTable(name, {
        columns: TINY_SHOP_TABLES[name].columns,
        batches: [[row(0), row(1), row(2)]],
      }),
      rowCount: sizes.reduce((n, size) => n + size, 0),
      partitions: sizes.map((size) => ({ batchRows: batchRows(size) })),
    })),
    relationships: [
      {
        from: { table: "orders", column: "user_id" },
        to: { table: "users", column: "id" },
      },
    ],
    presets: [
      ...structuredClone(SHOP_STARTERS),
      {
        id: "region-totals",
        label: "Order totals by region",
        sql: `SELECT region, COUNT(*) AS orders, SUM(amount) AS total
FROM orders
GROUP BY region`,
      },
      {
        id: "tier-totals",
        label: "Join → Order totals by tier",
        sql: `SELECT u.tier, COUNT(*) AS orders, SUM(o.amount) AS total
FROM orders o
JOIN users u ON o.user_id = u.id
GROUP BY u.tier`,
      },
      {
        id: "customer-orders",
        label: "Left join → All customers, including those without orders",
        sql: `SELECT u.id, COUNT(o.id) AS orders
FROM users u
LEFT JOIN orders o ON u.id = o.user_id
GROUP BY u.id`,
      },
    ],
  };
}
