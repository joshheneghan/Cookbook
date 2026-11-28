// Drizzle schema for the Cookbook space.
//
// recipes: the saved recipes carried over from Josh's Facebook/Instagram
// saves plus meal-plan additions. ingredients/method are JSON arrays stored
// as text. lastAte is a plain calendar date (YYYY-MM-DD) or null when never
// logged — never invented.
//
// weekMeals: the "This week's food" plan, one row per planned meal.
// shoppingItems: the tick-off shopping list. pricePence is null until a real
// ASDA price is supplied (weekly price check or a manual edit); unpriced
// items are excluded from totals. ticked persists across devices.
// Partial ticks: qty/unit are the line's total amount in canonical units
// (null qty = the line carries no countable amount); haveQty is how much
// of it Josh already has. ticked means "fully have it" — for a counted
// line that is haveQty >= qty. priceCheckedAt is when the item's ASDA
// price was last set by a price check; priceCheckRequestedAt is set when
// Josh taps the per-item refresh button and cleared when the fresh price
// lands.
// meta: small key/value state (current week_of, the stored week total, and
// the last refreshed "what this week will actually cost" snapshot).

import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const recipes = sqliteTable("recipes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  category: text("category").notNull(),
  ingredients: text("ingredients").notNull().default("[]"),
  method: text("method").notNull().default("[]"),
  sourceName: text("source_name").notNull().default(""),
  sourceUrl: text("source_url").notNull().default(""),
  platform: text("platform").notNull().default(""),
  savedAt: text("saved_at").notNull().default(""),
  lastAte: text("last_ate"),
  notes: text("notes").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const weekMeals = sqliteTable("week_meals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  recipeId: integer("recipe_id"),
  title: text("title").notNull(),
  day: text("day").notNull().default(""),
  date: text("date"),
  sortOrder: integer("sort_order").notNull().default(0),
});

export const shoppingItems = sqliteTable("shopping_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  forDish: text("for_dish").notNull().default(""),
  detail: text("detail").notNull().default(""),
  pantry: integer("pantry").notNull().default(0),
  pricePence: integer("price_pence"),
  priceCheckedAt: integer("price_checked_at", { mode: "timestamp_ms" }),
  priceCheckRequestedAt: integer("price_check_requested_at", {
    mode: "timestamp_ms",
  }),
  ticked: integer("ticked").notNull().default(0),
  qty: real("qty"),
  unit: text("unit").notNull().default(""),
  haveQty: real("have_qty").notNull().default(0),
  manual: integer("manual").notNull().default(0),
  sortOrder: integer("sort_order").notNull().default(0),
});

// shops: one row per finished shop, written by finishShop when Josh taps
// "Shop finished": the estimated total of the ticked items he cleared
// (sum of their stored ASDA prices; pricedCount of itemCount had a price)
// against what he actually paid, so estimates vs reality stay on record.
export const shops = sqliteTable("shops", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  estimatedPence: integer("estimated_pence").notNull(),
  paidPence: integer("paid_pence").notNull(),
  itemCount: integer("item_count").notNull(),
  pricedCount: integer("priced_count").notNull(),
});

export const meta = sqliteTable("meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});
