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
// category is Josh's own override of the supermarket section the line
// sits in (one of the client's SHOP_GROUPS names); "" means automatic —
// the client groups it by keyword matching on the name/detail instead.
// Partial ticks: qty/unit are the line's total amount in canonical units
// (null qty = the line carries no countable amount); haveQty is how much
// of it Josh already has. ticked means "fully have it" — for a counted
// line that is haveQty >= qty. priceCheckedAt is when the item's ASDA
// price was last set by a price check; priceCheckRequestedAt is set when
// Josh taps the per-item refresh button and cleared when the fresh price
// lands.
// meta: small key/value state (current week_of, and the week's dinner-cost
// total: week_total_pence, generated when the week plan is set and fixed
// for the week, with week_total_stale marking that the current plan's
// pricing is still landing and price writes should re-settle it).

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
  // Josh's verdict on the dish: "" = not rated yet, "liked", "disliked".
  // Disliked recipes are only rarely suggested again (the tonight picker
  // weights them right down, and meal planning avoids them).
  rating: text("rating", { enum: ["", "liked", "disliked"] })
    .notNull()
    .default(""),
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
  category: text("category").notNull().default(""),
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

// cupboardItems: what the cookbook believes is in Josh's cupboard, one
// row per item (keyed by the parsed item key, so wording variants of one
// item share a row). status "have" = believed in the cupboard, "used_up"
// = believed gone. source records how the belief arose: "cupboard-remove"
// (he removed the line via "Remove already in cupboard"), "ticked-off"
// (ticked off the list), "have-some" (an already-have amount recorded
// via "Have some already?", on the list or in cupboard mode), "bought"
// (came home in a finished shop), "manual" (he corrected it in the
// cupboard section). note carries the latest inference in plain words
// (e.g. a re-bought item's earlier lot taken as used up). These are
// guesses from his own actions, never invented stock: qty is the amount
// the evidence covers, null when no amount is known.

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

// shopItems: the items a finished shop actually consisted of — a
// snapshot of the ticked shopping-list lines taken by finishShop at the
// moment the shop is finished (name, ASDA product detail, and the app's
// stored ASDA price). Shops finished before this table existed have no
// snapshot rows; their history entry shows counts and totals only.
export const shopItems = sqliteTable("shop_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  shopId: integer("shop_id").notNull(),
  name: text("name").notNull(),
  detail: text("detail").notNull().default(""),
  pricePence: integer("price_pence"),
});

// receipts: a receipt photo Josh uploaded, read line by line by vision
// inference in the uploadReceipt action. shopId is null while the shop
// is still in progress (he uploads the receipt before tapping "Shop
// finished"); finishShop then attaches the open receipt to the shop it
// creates. imageKey is the receipt photo's blob key ("" if the photo
// could not be stored). totalPence is the receipt's own printed total,
// null when it could not be read — never derived or guessed.
export const receipts = sqliteTable("receipts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  shopId: integer("shop_id"),
  shopName: text("shop_name").notNull().default(""),
  imageKey: text("image_key").notNull().default(""),
  totalPence: integer("total_pence"),
  uploadedAt: integer("uploaded_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// receiptLines: one row per item line read from a receipt — the name as
// printed, the quantity bought, and the total price charged for that
// line, all as read from the photo. matchedItemId links the line to the
// shopping-list item it was matched against: a live shopping_items id
// while the receipt is open (shopId null), a shop_items snapshot id
// once attached to a finished shop. The match is automatic on upload
// and Josh can correct it in the app (setReceiptLineMatch).
export const receiptLines = sqliteTable("receipt_lines", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  receiptId: integer("receipt_id").notNull(),
  name: text("name").notNull(),
  qty: real("qty").notNull().default(1),
  pricePence: integer("price_pence").notNull(),
  matchedItemId: integer("matched_item_id"),
});

export const cupboardItems = sqliteTable("cupboard_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  itemKey: text("item_key").notNull().unique(),
  name: text("name").notNull(),
  qty: real("qty"),
  unit: text("unit").notNull().default(""),
  status: text("status", { enum: ["have", "used_up"] })
    .notNull()
    .default("have"),
  source: text("source").notNull().default(""),
  note: text("note").notNull().default(""),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const meta = sqliteTable("meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});
