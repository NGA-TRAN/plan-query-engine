import type { DataFusionTable } from "./manifest.ts";

/** Small built-in tables so any SQL preset or edit runs immediately. */
export const TINY_SHOP_TABLES: Record<string, DataFusionTable> = {
  orders: {
    columns: [
      { name: "id", type: "int32", nullable: false },
      { name: "user_id", type: "int32", nullable: false },
      { name: "region", type: "utf8", nullable: false },
      { name: "amount", type: "int32", nullable: false },
    ],
    batches: [
      [
        { id: 101, user_id: 1, region: "east", amount: 40 },
        { id: 102, user_id: 2, region: "west", amount: 15 },
        { id: 103, user_id: 1, region: "east", amount: 25 },
      ],
      [
        { id: 104, user_id: 3, region: "north", amount: 60 },
        { id: 105, user_id: 2, region: "west", amount: 30 },
        { id: 106, user_id: 4, region: "east", amount: 10 },
      ],
      [
        { id: 107, user_id: 3, region: "north", amount: 45 },
        { id: 108, user_id: 1, region: "west", amount: 50 },
      ],
    ],
  },
  users: {
    columns: [
      { name: "id", type: "int32", nullable: false },
      { name: "name", type: "utf8", nullable: false },
      { name: "tier", type: "utf8", nullable: false },
    ],
    batches: [
      [
        { id: 1, name: "Alice", tier: "pro" },
        { id: 2, name: "Bob", tier: "free" },
      ],
      [
        { id: 3, name: "Cara", tier: "pro" },
        { id: 4, name: "Dan", tier: "free" },
      ],
    ],
  },
};

type ShopPreset = {
  id: string;
  label: string;
  sql: string;
};

export const SHOP_STARTERS: ShopPreset[] = [
  {
    id: "scan",
    label: "Scan",
    sql: "SELECT id, amount FROM orders",
  },
  {
    id: "scan-filter",
    label: "Scan → Filter",
    sql: "SELECT id, amount FROM orders WHERE amount >= 30",
  },
  {
    id: "scan-filter-project",
    label: "Scan → Filter → Project",
    sql: "SELECT id AS order_id, amount FROM orders WHERE amount >= 30",
  },
];

export const TINY_SHOP_PRESETS: ShopPreset[] = [
  {
    id: "join-agg-sort",
    label: "Join → Aggregate → Sort",
    sql: [
      "SELECT u.tier, COUNT(*) AS orders, SUM(o.amount) AS total",
      "FROM orders o",
      "INNER JOIN users u ON o.user_id = u.id",
      "GROUP BY u.tier",
      "ORDER BY total DESC",
    ].join("\n"),
  },
  {
    id: "filter-agg-sort",
    label: "Filter → Aggregate → Sort",
    sql: [
      "SELECT region, COUNT(*) AS n, AVG(amount) AS avg_amount",
      "FROM orders",
      "WHERE amount >= 20",
      "GROUP BY region",
      "ORDER BY region",
    ].join("\n"),
  },
  {
    id: "join-project",
    label: "Join → Project",
    sql: [
      "SELECT o.id, u.name, o.amount, o.amount * 2 AS doubled",
      "FROM orders o",
      "LEFT JOIN users u ON o.user_id = u.id",
    ].join("\n"),
  },
  {
    id: "join-misses",
    label: "Join → Key misses",
    sql: [
      "SELECT o.user_id, u.name, o.amount",
      "FROM orders o",
      "INNER JOIN users u ON o.user_id = u.id",
      "WHERE o.amount >= 40",
    ].join("\n"),
  },
  ...SHOP_STARTERS,
];
