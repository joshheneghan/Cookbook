// Actions for the Cookbook artifact.
//
// The cookbook is a saving app: recipes, the "This week's food" plan,
// last-ate logs and the tick-off shopping list all persist in ctx.db, so
// ticks and plans survive reloads and sync between Josh's phone and PC.
//
// Prices: shopping items carry pricePence, null until a real ASDA price is
// supplied by the weekly price check (set_item_prices) or a manual edit in
// the UI. Totals only ever sum priced items — prices are never guessed.
// The banner's week dinner-cost total (meta week_total_pence) is generated
// when the week plan is set and is then fixed for the week: it is only
// regenerated when the week plan itself changes (setWeekPlan, addToWeek,
// removeFromWeek), which marks it stale (meta week_total_stale) so the
// price writes that complete that plan's pricing settle it at the full
// priced sum. Ticking items off, finishing the shop, re-checking a single
// item's price and plain reads never move it, and there is no manual
// refresh. requestPriceCheck flags a single item and spawns a background
// task that re-checks it at ASDA and writes the new price back through
// setItemPrices.
//
// Summing: rebuildShoppingFromWeek parses each ingredient line into a
// quantity, a canonical unit and a base item (parseIngredient), so the
// same item arriving from several dishes is added together into one line
// ("1 onion" + "2 onions" -> "3 onions", "400 g chopped tomatoes" +
// "400 g tin of chopped tomatoes" -> "800 g chopped tomatoes") instead of
// one line per dish. The rebuild merges into the list as it stands —
// manual lines included: an existing line for an item absorbs the recipe
// rows for that item rather than the rows being recreated beside it.
// Wording variants canonicalise to one item: size words drop out ("2
// large onions" is onions), "extra virgin olive oil" is olive oil, and
// stock is stock whatever flavour the recipe names ("chicken or
// vegetable broth" and "pork or chicken stock" are the same line).
//
// Partial ticks: a counted line carries qty/unit (its total amount) and
// haveQty (how much Josh already has — set by setItemHaveQty when he
// ticks and says how many). ticked means "fully have it". When a recipe
// is added and more of an item lands on a line, the amount already had
// stays exactly as it was and only the new amount is still to buy, so
// the line drops back to partly ticked. The still-to-buy money for a
// partly ticked line is its price scaled by the fraction still to buy
// (the price covers the whole line as listed at ASDA).
//
// Cupboard tracking: the cookbook keeps a running guess at what is in
// Josh's cupboard (cupboard_items, keyed by parsed item). The evidence
// is his own actions, nothing else: removing a line via "Remove already
// in cupboard" records that he has it; ticking a line off records that
// he has it; recording an already-have amount ("Have some already?")
// moves that amount into the cupboard as its own evidence (source
// "have-some") — and in cupboard mode he can move just some of a line
// the same way, or all of it, which takes the line off the list; a
// finished shop
// records what he bought as now in the cupboard — and when he buys an
// item again on a later day, the lot he had before is taken as used up,
// which is the inference he asked for ("one week I click off pasta and
// then the next, I buy some, you can assume I had none"). Setting an
// already-have amount to none marks the item used up. Every entry shows
// its basis and can be corrected in the app (Used up / Still have it /
// Forget), and a shopping-list line whose item is believed to be in the
// cupboard carries a hint saying so.
//
// Receipts: Josh can upload a photo of a shop's receipt (uploadReceipt)
// before finishing the shop. Vision inference reads the lines off the
// photo — the only source of receipt data; nothing is invented — and
// each line is matched against the shopping list so the Shops page can
// show what was on the list and bought, what was on the list and not
// bought, what was bought but not on the list, and how the price
// actually paid compares with the app's ASDA price. finishShop
// snapshots the ticked items into shop_items and attaches the open
// receipt to the shop it creates, so the comparison survives the list
// being cleared. Receipt lines across shops are the price history:
// what Josh actually paid for an item, shop by shop.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, desc, eq, isNull } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import {
SEED_PRICES,
SEED_PRICES_NOTE,
SEED_RECIPES,
SEED_WEEK,
} from "./seedData";

const dateRe = /^\d{4}-\d{2}-\d{2}$/;

// A recipe's last-ate date records a meal that has actually been eaten,
// so it can never be in the future: it is only ever set when Josh taps
// "I ate this", which stamps today. A planned meal's date must never
// pre-fill it — the plan can change on the day. Dates are plain
// YYYY-MM-DD calendar dates in Europe/London.
function todayLondon(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function isFutureDate(date: string): boolean {
  return date > todayLondon();
}

// A last-ate value arriving from a source file or a caller: kept only
// when it is today or in the past. A future value is a planned date,
// not an eaten meal, and is dropped.
function pastOrNull(date: string | null): string | null {
  return date != null && !isFutureDate(date) ? date : null;
}

// The supermarket sections a shopping item can sit in, in walk order.
// Must match SHOP_GROUPS in the client, which renders the sections and
// offers them in the item edit form. "" on a stored item means the
// client groups it automatically by keyword matching.
const SHOP_GROUPS = [
  "Fruit & veg",
  "Meat & fish",
  "Dairy & eggs",
  "Bakery",
  "Frozen",
  "Store cupboard",
  "Drinks",
  "Household",
  "Everything else",
] as const;

const recipeOut = z.object({
  id: z.number(),
  title: z.string(),
  category: z.string(),
  ingredients: z.array(z.string()),
  method: z.array(z.string()),
  sourceName: z.string(),
  sourceUrl: z.string(),
  platform: z.string(),
  savedAt: z.string(),
  lastAte: z.string().nullable(),
  rating: z.enum(["", "liked", "disliked"]),
  notes: z.string(),
  completeness: z.enum(["full", "ingredients-only", "link-only"]),
});

const weekMealOut = z.object({
  id: z.number(),
  recipeId: z.number().nullable(),
  title: z.string(),
  day: z.string(),
  date: z.string().nullable(),
});

const shoppingItemOut = z.object({
  id: z.number(),
  name: z.string(),
  category: z.string(),
  forDish: z.string(),
  detail: z.string(),
  pantry: z.boolean(),
  pricePence: z.number().nullable(),
  priceCheckedAt: z.string().nullable(),
  priceCheckPending: z.boolean(),
  ticked: z.boolean(),
  qty: z.number().nullable(),
  unit: z.string(),
  haveQty: z.number(),
  remainingQty: z.number().nullable(),
  manual: z.boolean(),
  cupboardHint: z
    .object({ source: z.string(), updatedAt: z.string() })
    .nullable(),
});

const cupboardOut = z.object({
  id: z.number(),
  itemKey: z.string(),
  name: z.string(),
  qty: z.number().nullable(),
  unit: z.string(),
  status: z.enum(["have", "used_up"]),
  source: z.string(),
  note: z.string(),
  updatedAt: z.string(),
});

// One item of a shop as the comparison sees it: a snapshot row of a
// finished shop, or a live shopping-list line for the receipt of the
// shop still in progress. `id` is the id receipt lines match against.
const shopItemOut = z.object({
  id: z.number(),
  name: z.string(),
  detail: z.string(),
  pricePence: z.number().nullable(),
});

// One line read from a receipt, with its match against the list:
// matchedName / listPricePence describe the list item it was matched
// to, and priceDiffPence is what was actually paid minus the app's
// ASDA price for that item (null when either side has no price).
const receiptLineOut = z.object({
  id: z.number(),
  name: z.string(),
  qty: z.number(),
  pricePence: z.number(),
  matchedItemId: z.number().nullable(),
  matchedName: z.string().nullable(),
  listPricePence: z.number().nullable(),
  priceDiffPence: z.number().nullable(),
});

// A receipt and everything the comparison needs: the lines read from
// the photo and the list items they are compared against (the live
// list while the shop is in progress, the shop's snapshot after).
const receiptOut = z.object({
  id: z.number(),
  shopId: z.number().nullable(),
  shopName: z.string(),
  uploadedAt: z.string(),
  totalPence: z.number().nullable(),
  linesTotalPence: z.number(),
  imageUrl: z.string().nullable(),
  listItems: z.array(shopItemOut),
  lines: z.array(receiptLineOut),
});

const shopOut = z.object({
  id: z.number(),
  finishedAt: z.string(),
  estimatedPence: z.number(),
  paidPence: z.number(),
  itemCount: z.number(),
  pricedCount: z.number(),
  items: z.array(shopItemOut),
  receipt: receiptOut.nullable(),
});

const cookbookResponse = z.object({
  seeded: z.boolean(),
  weekOf: z.string().nullable(),
  weekTotalPence: z.number(),
  pricesNote: z.string().nullable(),
  recipes: z.array(recipeOut),
  weekMeals: z.array(weekMealOut),
  shoppingItems: z.array(shoppingItemOut),
  shops: z.array(shopOut),
  // The receipt uploaded for the shop still in progress, if any. It
  // attaches to the shop record when Josh finishes the shop.
  openReceipt: receiptOut.nullable(),
  cupboard: z.array(cupboardOut),
});

type CookbookResponse = z.infer<typeof cookbookResponse>;

function parseList(text: string): string[] {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value)
      ? value.filter((v): v is string => typeof v === "string")
      : [];
  } catch {
    return [];
  }
}

function completenessOf(ingredients: string[], method: string[]) {
  if (ingredients.length > 0 && method.length > 0) return "full" as const;
  if (ingredients.length > 0) return "ingredients-only" as const;
  return "link-only" as const;
}

function normaliseName(name: string): string {
  return name
    .toLowerCase()
    .replace(/^\s*(for the|for|to serve:?|to finish:?|garnish:?|optional:?)\s*/i, "")
    .replace(/^[\d\s/.,-]*\b(g|kg|ml|l|tbsp|tsp|cups?|whole)\b\s+/, "")
    .replace(/^[\d\s/.,-]+\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

// --- Ingredient quantity parsing --------------------------------------
// Ingredient lines are free text ("1 onion, diced", "2 onions",
// "1/2 tsp paprika", "400 g tin of chopped tomatoes", "5 garlic cloves,
// minced", "2 cloves garlic"). parseIngredient reads a quantity, a
// canonical unit and a base item out of a line so lines for the same item
// in the same unit family can be summed into one shopping-list line.
// Canonical units: weights in g (kg x 1000), volumes in ml (l x 1000),
// spoons in tsp (tbsp x 3, shown back as tbsp when the total divides by
// 3), counts either plain ("") or in a container unit (clove, tin, pack,
// handful, pinch, sprig, sheet, block, bunch, cup, cm).

const UNICODE_FRACTIONS: Record<string, number> = {
  "¼": 0.25,
  "½": 0.5,
  "¾": 0.75,
  "⅓": 1 / 3,
  "⅔": 2 / 3,
  "⅛": 0.125,
  "⅜": 0.375,
  "⅝": 0.625,
  "⅞": 0.875,
};

function parseQuantityToken(token: string): number | null {
  const t = token.trim();
  const unicode = UNICODE_FRACTIONS[t];
  if (unicode != null) return unicode;
  const mixed = /^(\d+)\s+(\d+)\s*\/\s*(\d+)$/.exec(t);
  if (mixed) {
    const den = Number(mixed[3] ?? 0);
    return den === 0
      ? null
      : Number(mixed[1] ?? 0) + Number(mixed[2] ?? 0) / den;
  }
  const frac = /^(\d+)\s*\/\s*(\d+)$/.exec(t);
  if (frac) {
    const den = Number(frac[2] ?? 0);
    return den === 0 ? null : Number(frac[1] ?? 0) / den;
  }
  const range = /^(\d+(?:\.\d+)?)\s*(?:[-–]|\bto\b)\s*(\d+(?:\.\d+)?)$/.exec(t);
  if (range) return Math.max(Number(range[1] ?? 0), Number(range[2] ?? 0));
  const num = Number(t);
  return t !== "" && !Number.isNaN(num) ? num : null;
}

const UNIT_ALIASES: [RegExp, string, number][] = [
  [/^(?:kg|kilograms?)$/, "g", 1000],
  [/^(?:g|grams?)$/, "g", 1],
  [/^(?:l|litres?|liters?)$/, "ml", 1000],
  [/^(?:ml|millilitres?|milliliters?)$/, "ml", 1],
  [/^(?:tbsp|tablespoons?)$/, "tsp", 3],
  [/^(?:tsp|teaspoons?)$/, "tsp", 1],
  [/^cups?$/, "cup", 1],
  [/^cloves?$/, "clove", 1],
  [/^(?:tins?|cans?)$/, "tin", 1],
  [/^(?:packs?|packets?)$/, "pack", 1],
  [/^handfuls?$/, "handful", 1],
  [/^pinch(?:es)?$/, "pinch", 1],
  [/^sprigs?$/, "sprig", 1],
  [/^sheets?$/, "sheet", 1],
  [/^blocks?$/, "block", 1],
  [/^bunch(?:es)?$/, "bunch", 1],
  [/^cm$/, "cm", 1],
  [/^whole$/, "", 1],
];

// Leading words that describe preparation, not the item itself, so
// "minced garlic" and "garlic" land on the same line.
const PREP_WORDS = new Set([
  "minced",
  "chopped",
  "diced",
  "grated",
  "crushed",
  "sliced",
  "peeled",
  "finely",
]);

function foldAccents(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "");
}

function singularWord(word: string): string {
  const w = word.toLowerCase();
  if (w.length <= 2) return w;
  if (w.endsWith("oes")) return w.slice(0, -2);
  if (w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (/(?:ches|shes|sses|xes|zes)$/.test(w)) return w.slice(0, -2);
  if (w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us"))
    return w.slice(0, -1);
  return w;
}

function pluralWord(word: string): string {
  const w = word.toLowerCase();
  if (/(?:tomato|potato)$/.test(w)) return `${w}es`;
  if (/[^aeiou]y$/.test(w)) return `${w.slice(0, -1)}ies`;
  if (/(?:s|x|z|ch|sh)$/.test(w)) return `${w}es`;
  return `${w}s`;
}

// Drops leading prep words ("minced", "diced", ...) from an item's word
// list. "Chopped tomatoes" is a product, not a prep note, so it stays.
function stripPrepWords(words: string[]): string[] {
  const out = [...words];
  while (out.length > 1 && PREP_WORDS.has((out[0] ?? "").toLowerCase())) {
    if (
      (out[0] ?? "").toLowerCase() === "chopped" &&
      (out[1] ?? "").toLowerCase().startsWith("tomato")
    )
      break;
    out.shift();
  }
  return out;
}

// Words that describe size, not identity: "2 large onions" is onions.
const SIZE_WORDS = new Set(["large", "small", "medium", "big"]);

// Qualifiers that do not change what a stock is: "chicken or vegetable
// broth", "pork or chicken stock" and plain "chicken stock" are all the
// same shopping item.
const STOCK_QUALIFIERS = new Set([
  "chicken",
  "pork",
  "beef",
  "vegetable",
  "veg",
  "or",
  "and",
]);

// Canonical form of an item's word list, shared by the grouping key and
// the display name so differently worded lines for the same thing land
// on one shopping-list line: size words drop out, "extra virgin olive
// oil" is olive oil, and a stock or broth with only flavour qualifiers
// beside it is just "stock".
function canonicalWords(words: string[]): string[] {
  const sized = words.filter((w) => !SIZE_WORDS.has(w.toLowerCase()));
  const unqualified = sized.filter(
    (w) => !STOCK_QUALIFIERS.has(w.toLowerCase()),
  );
  if (
    unqualified.length === 1 &&
    ["stock", "broth"].includes((unqualified[0] ?? "").toLowerCase())
  )
    return ["stock"];
  const lower = sized.map((w) => w.toLowerCase());
  if (lower.includes("olive") && lower.includes("oil")) {
    return sized.filter((w) => !["extra", "virgin"].includes(w.toLowerCase()));
  }
  return sized;
}

function itemKeyOf(item: string): string {
  const words = canonicalWords(
    stripPrepWords(
      foldAccents(item.toLowerCase())
        .replace(/[^a-z0-9\s'-]/g, " ")
        .split(/\s+/)
        .filter(Boolean),
    ),
  );
  const last = words.length - 1;
  if (last >= 0) words[last] = singularWord(words[last] ?? "");
  return words.join(" ");
}

function displayItemOf(item: string): string {
  const words = canonicalWords(
    stripPrepWords(item.trim().split(/\s+/).filter(Boolean)),
  );
  const last = words.length - 1;
  if (last >= 0) {
    const word = words[last] ?? "";
    // Singularise for display only when the word is written lowercase
    // (the usual case in the saved recipes); capitalised words are left
    // exactly as written.
    if (word === word.toLowerCase()) words[last] = singularWord(word);
  }
  return words.join(" ");
}

function pluraliseItem(item: string, qty: number): string {
  if (qty === 1) return item;
  const words = item.split(/\s+/);
  const last = words.length - 1;
  if (last < 0) return item;
  const word = words[last] ?? "";
  if (word === word.toLowerCase()) words[last] = pluralWord(word);
  return words.join(" ");
}

function fmtQty(n: number): string {
  const rounded = Math.round(n * 100) / 100;
  if (Number.isInteger(rounded)) return String(rounded);
  const whole = Math.floor(rounded);
  const frac = rounded - whole;
  const glyphs: [number, string][] = [
    [0.25, "¼"],
    [0.5, "½"],
    [0.75, "¾"],
    [1 / 3, "⅓"],
    [2 / 3, "⅔"],
  ];
  for (const [value, glyph] of glyphs) {
    if (Math.abs(frac - value) < 0.02)
      return whole > 0 ? `${whole}${glyph}` : glyph;
  }
  return String(Math.round(rounded * 10) / 10);
}

type ParsedIngredient = {
  // Lines share a key when they are the same item in the same unit
  // family; the prefix keeps quantified lines apart from quantity-less
  // ones, whose amounts cannot honestly be added.
  key: string;
  itemKey: string;
  item: string;
  qty: number | null;
  unit: string;
  fallbackName: string;
};

function parseIngredient(raw: string): ParsedIngredient {
  const trimmed = raw.trim();
  const noQty = (head: string): ParsedIngredient => ({
    key: `none|${itemKeyOf(head)}`,
    itemKey: itemKeyOf(head),
    item: head,
    qty: null,
    unit: "",
    fallbackName: head,
  });
  const rawFallback: ParsedIngredient = {
    key: `raw|${normaliseName(trimmed)}`,
    itemKey: normaliseName(trimmed),
    item: trimmed,
    qty: null,
    unit: "",
    fallbackName: trimmed,
  };
  const head = (
    trimmed
      .replace(/\([^)]*\)/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .split(",")[0] ?? ""
  ).trim();
  if (!head) return rawFallback;

  const qtyMatch =
    /^(\d+\s+\d+\s*\/\s*\d+|\d+\s*\/\s*\d+|\d+(?:\.\d+)?\s*(?:[-–]|\bto\b)\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?|[¼½¾⅓⅔⅛⅜⅝⅞])\s*/.exec(
      head,
    );
  if (!qtyMatch) return noQty(head);
  const qty0 = parseQuantityToken(qtyMatch[1] ?? "");
  if (qty0 == null) return noQty(head);
  let rest = head.slice(qtyMatch[0].length).trim();
  rest = rest.replace(/^x\s+/i, ""); // "4 x white pitta breads"
  rest = rest.replace(/^(?:heaping|heaped|level|rounded)\s+/i, "");

  let unit = "";
  let factor = 1;
  const unitMatch = /^([a-z]+)\b\s*/i.exec(rest);
  if (unitMatch) {
    const word = (unitMatch[1] ?? "").toLowerCase();
    for (const [re, canonical, f] of UNIT_ALIASES) {
      if (re.test(word)) {
        unit = canonical;
        factor = f;
        rest = rest.slice(unitMatch[0].length).trim();
        break;
      }
    }
  }
  // "2 x 400g cans chopped tomatoes": a pack size and a container word
  // sit between the quantity and the item — the line counts containers
  // of the item, so the container becomes the unit.
  if (unit === "") {
    const packMatch =
      /^\d+(?:\.\d+)?\s*(?:g|kg|ml|l)\s+(tins?|cans?|packs?|packets?|jars?|bottles?)\s+(?:of\s+)?(.+)$/i.exec(
        rest,
      );
    if (packMatch) {
      const container = (packMatch[1] ?? "").toLowerCase();
      unit =
        container.startsWith("tin") || container.startsWith("can")
          ? "tin"
          : container.startsWith("pack")
            ? "pack"
            : container.startsWith("jar")
              ? "jar"
              : "bottle";
      rest = (packMatch[2] ?? "").trim();
    }
  }
  // "400 g tin of chopped tomatoes": after a weight or volume, a
  // container word is packaging, not part of the item.
  if (unit === "g" || unit === "ml") {
    rest = rest.replace(/^(?:tin|can|pack|packet|jar|bottle)s?\s+of\s+/i, "");
  }
  rest = rest.replace(/^of\s+/i, "").trim();
  if (!rest) return rawFallback;

  // "5 garlic cloves": the unit trails the item.
  if (unit === "") {
    const trail = /^(.*?)\s+cloves?$/i.exec(rest);
    if (trail && /garlic/i.test(trail[1] ?? "")) {
      unit = "clove";
      rest = (trail[1] ?? rest).trim();
    }
  }
  const itemKey = itemKeyOf(rest);
  if (!itemKey) return rawFallback;
  return {
    key: `qty|${itemKey}|${unit}`,
    itemKey,
    item: displayItemOf(rest),
    qty: qty0 * factor,
    unit,
    fallbackName: trimmed,
  };
}

// The single line a summed group is shown as: "3 onions",
// "800 g chopped tomatoes", "2 tbsp olive oil", "3 tins chopped
// tomatoes". Quantity-less groups keep their first line as written.
function combinedName(g: {
  item: string;
  unit: string;
  qty: number | null;
  fallbackName: string;
}): string {
  if (g.qty == null) return g.fallbackName;
  const q = fmtQty(g.qty);
  switch (g.unit) {
    case "":
      return `${q} ${pluraliseItem(g.item, g.qty)}`;
    case "g":
      return `${q} g ${g.item}`;
    case "ml":
      return `${q} ml ${g.item}`;
    case "cm":
      return `${q} cm ${g.item}`;
    case "tsp": {
      const tbsp = g.qty / 3;
      if (Math.abs(tbsp - Math.round(tbsp)) < 1e-9)
        return `${fmtQty(Math.round(tbsp))} tbsp ${g.item}`;
      return `${q} tsp ${g.item}`;
    }
    default: {
      const unitLabel =
        g.qty === 1 ? g.unit : pluralWord(g.unit);
      return `${q} ${unitLabel} ${g.item}`;
    }
  }
}

// --- The week's dinner-cost total --------------------------------------
// The banner total is generated when the week's meals are agreed and is
// then fixed for the week. It lives in meta as week_total_pence and is
// only ever (re)generated by regenerateWeekTotal, which the week-plan
// actions call (setWeekPlan, addToWeek, removeFromWeek) after rebuilding
// the list, and by settleWeekTotal from the price-writing actions.
// The plan's pricing lands after the plan itself (the weekly ASDA check
// writes prices via setItemPrices, possibly in several batches), so a
// plan change whose rebuilt list still has unpriced items also sets
// week_total_stale to the plan-change time: while it is set, each price
// write re-settles the total at the full priced sum. Generation is
// complete — and the flag clears — once every item on the list is
// priced, or once the settling window (an hour from the plan change)
// has passed, whichever comes first; a list that is already fully
// priced when the plan changes never goes stale at all. Once settled,
// price writes — a per-item re-check, a manual price edit — leave the
// total exactly where it is, as do ticking, finishing the shop and
// plain reads.

const WEEK_TOTAL_SETTLE_MS = 60 * 60 * 1000;

async function regenerateWeekTotal(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const items = await db.select().from(schema.shoppingItems);
  const total = items.reduce((sum, i) => sum + (i.pricePence ?? 0), 0);
  const pricingIncomplete = items.some((i) => i.pricePence == null);
  const statements: BatchItem<"sqlite">[] = [
    db
      .insert(schema.meta)
      .values({ key: "week_total_pence", value: String(total) })
      .onConflictDoUpdate({
        target: schema.meta.key,
        set: { value: String(total) },
      }),
    ...(pricingIncomplete
      ? [
          db
            .insert(schema.meta)
            .values({
              key: "week_total_stale",
              value: new Date().toISOString(),
            })
            .onConflictDoUpdate({
              target: schema.meta.key,
              set: { value: new Date().toISOString() },
            }),
        ]
      : [
          db
            .delete(schema.meta)
            .where(eq(schema.meta.key, "week_total_stale")),
        ]),
    // The old price-refresh snapshot is retired: the banner shows the
    // week's fixed total only, so any snapshot left over from before
    // this change is cleared rather than left to resurface.
    db.delete(schema.meta).where(eq(schema.meta.key, "week_cost_pence")),
    db.delete(schema.meta).where(eq(schema.meta.key, "week_cost_at")),
    db.delete(schema.meta).where(eq(schema.meta.key, "week_cost_ids")),
  ];
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

// Called by the price-writing actions after their writes land. While
// the current plan's total is still settling (see above), re-settle it
// at the full priced sum, clearing the stale marker when generation
// completes; once settled, the week's total is fixed and this does
// nothing.
async function settleWeekTotal(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const metaRows = await db.select().from(schema.meta);
  const stale =
    metaRows.find((m) => m.key === "week_total_stale")?.value ?? null;
  if (stale == null) return;
  const items = await db.select().from(schema.shoppingItems);
  const total = items.reduce((sum, i) => sum + (i.pricePence ?? 0), 0);
  const staleSince = Date.parse(stale);
  const complete =
    items.every((i) => i.pricePence != null) ||
    Number.isNaN(staleSince) ||
    Date.now() - staleSince > WEEK_TOTAL_SETTLE_MS;
  const statements: BatchItem<"sqlite">[] = [
    db
      .insert(schema.meta)
      .values({ key: "week_total_pence", value: String(total) })
      .onConflictDoUpdate({
        target: schema.meta.key,
        set: { value: String(total) },
      }),
    ...(complete
      ? [db.delete(schema.meta).where(eq(schema.meta.key, "week_total_stale"))]
      : []),
  ];
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

// --- Cupboard tracking -------------------------------------------------
// Every update writes the item's display name with the amount the
// evidence covers folded in (combinedName), so the cupboard list reads
// like the shopping list does ("3 onions", "2 tbsp olive oil"); qty/unit
// are stored alongside for the client's quantity label.

type ShoppingRow = typeof schema.shoppingItems.$inferSelect;

function cupboardIdentity(row: { name: string }): {
  itemKey: string;
  item: string;
  qty: number | null;
  unit: string;
} {
  const parsed = parseIngredient(row.name);
  return {
    itemKey: parsed.itemKey,
    item: parsed.item,
    qty: parsed.qty,
    unit: parsed.unit,
  };
}

async function upsertCupboard(
  ctx: Ctx,
  entry: {
    itemKey: string;
    name: string;
    qty: number | null;
    unit: string;
    status: "have" | "used_up";
    source: string;
    note: string;
  },
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  await db
    .insert(schema.cupboardItems)
    .values({ ...entry, updatedAt: now })
    .onConflictDoUpdate({
      target: schema.cupboardItems.itemKey,
      set: {
        name: entry.name,
        qty: entry.qty,
        unit: entry.unit,
        status: entry.status,
        source: entry.source,
        note: entry.note,
        updatedAt: now,
      },
    });
}

async function cupboardEntryFor(
  ctx: Ctx,
  itemKey: string,
): Promise<typeof schema.cupboardItems.$inferSelect | undefined> {
  const db = ctx.db<typeof schema>();
  return (
    await db
      .select()
      .from(schema.cupboardItems)
      .where(eq(schema.cupboardItems.itemKey, itemKey))
  )[0];
}

function displayNameFor(item: string, qty: number | null, unit: string): string {
  return combinedName({ item, unit, qty, fallbackName: item });
}

// Ticking a line off in full is taken as "he has this" — the line's
// whole amount goes down as in the cupboard. An item already believed
// to be in the cupboard keeps its earlier evidence: ticking it in the
// shop on the way to "Shop finished" adds nothing new, and the older
// date is what the bought-again inference in finishShop compares
// against.
async function noteTickedOff(ctx: Ctx, row: ShoppingRow): Promise<void> {
  const identity = cupboardIdentity(row);
  const existing = await cupboardEntryFor(ctx, identity.itemKey);
  if (existing && existing.status === "have") return;
  const qty = row.qty ?? identity.qty;
  const unit = row.qty != null ? row.unit : identity.unit;
  await upsertCupboard(ctx, {
    itemKey: identity.itemKey,
    name: displayNameFor(identity.item, qty, unit),
    qty,
    unit,
    status: "have",
    source: "ticked-off",
    note: "",
  });
}

// An already-have amount recorded on a line moves that amount into
// the cupboard: more than none means that much is in the cupboard,
// filed under its own source ("have-some") so the entry reads as
// something he said he already had, not as a tick-off. Setting it back
// to none is an explicit "I haven't got any", so the item is taken as
// used up whatever the earlier evidence was.
async function noteHaveQty(
  ctx: Ctx,
  row: ShoppingRow,
  have: number,
): Promise<void> {
  const identity = cupboardIdentity(row);
  if (have > 0) {
    const partial = row.qty != null && have < row.qty;
    await upsertCupboard(ctx, {
      itemKey: identity.itemKey,
      name: displayNameFor(identity.item, have, row.unit),
      qty: have,
      unit: row.unit,
      status: "have",
      source: "have-some",
      note: partial
        ? `You said you already had ${displayNameFor(identity.item, have, row.unit)} of the ${displayNameFor(identity.item, row.qty, row.unit)} on the list.`
        : "",
    });
    return;
  }
  const existing = await cupboardEntryFor(ctx, identity.itemKey);
  if (!existing) return;
  await upsertCupboard(ctx, {
    itemKey: identity.itemKey,
    name: existing.name,
    qty: null,
    unit: existing.unit,
    status: "used_up",
    source: existing.source,
    note: "You set the amount you already have to none — taken as used up.",
  });
}

// A finished shop brings its ticked items home: each is recorded as in
// the cupboard with the amount bought. When the item was already
// believed to be in the cupboard from an earlier day, buying it again
// is taken as the earlier lot having run out first — the inference Josh
// described — and the note on the entry says so.
async function noteBought(ctx: Ctx, row: ShoppingRow): Promise<void> {
  const identity = cupboardIdentity(row);
  const existing = await cupboardEntryFor(ctx, identity.itemKey);
  const now = new Date();
  const earlierDay =
    existing != null &&
    existing.updatedAt.toDateString() !== now.toDateString();
  const note =
    existing && existing.status === "have" && earlierDay
      ? `Bought again — the lot noted on ${existing.updatedAt.toLocaleDateString(
          "en-GB",
          { day: "numeric", month: "short" },
        )} is taken as used up first, so this is a fresh lot.`
      : "";
  const qty = row.qty ?? identity.qty;
  const unit = row.qty != null ? row.unit : identity.unit;
  await upsertCupboard(ctx, {
    itemKey: identity.itemKey,
    name: displayNameFor(identity.item, qty, unit),
    qty,
    unit,
    status: "have",
    source: "bought",
    note,
  });
}

// --- Receipts -------------------------------------------------------
// Receipt lines are printed in till shorthand ("JE MOZZARELL",
// "GFY CFRAICHE", "EX ONIONS", "THIN CHILLIS") while the list carries
// full names ("250 g mozzarella ball", ASDA detail "ASDA Mozzarella ·
// 225g"), so exact-name matching misses almost everything. Both sides
// are normalised to their core ingredient words and compared on word
// overlap instead:
//
// - lower-cased, accents folded, pack sizes and bare numbers stripped
//   (splitting on non-letters removes them wholesale);
// - brand and store prefixes (ASDA, JE, GFY, EX …) and pack/quantity
//   words (bag, pack, tin, handful …) dropped, along with vague
//   descriptors that appear inconsistently (fresh, thin, deli);
// - every word singularised, till truncations matched by prefix
//   ("mozzarell" ~ "mozzarella"), and close synonyms folded together:
//   herbs are parsley, a baguette is a sub roll, crème fraîche
//   (CFRAICHE) is soured cream, a zinfandel is wine, pasta shapes
//   count as pasta, and any named cheese counts as "cheese", so a
//   bare CHEESE line can land on the mozzarella / Parmesan / cream
//   cheese lines by best fit.
//
// A bare PASTA line is settled on the item's ASDA product (its
// detail), never on its ingredient name: when the detail names a
// pasta shape (tagliatelle) or pasta itself, the line matches that
// item outright, because the product is what Josh actually bought.
// An item whose name and detail name no pasta and no pasta shape —
// a "Cooked rice" whose product is rice — scores nothing for a
// pasta line, however the words fall.
//
// A line is scored against the item's name and its ASDA detail
// separately (the detail counts a little less — it carries more
// noise, like the "Red" in "Warm & Fruity Red Chillies", which must
// not pull a RED BULL line onto the chillies). A pair matches at 0.5
// or better. Assignment is best-fit in two passes: the strongest
// pairings are settled first, spreading lines across distinct items
// where the words allow, and only then may a further line land on an
// item that already has one — the same receipt line twice (onions,
// gnocchi, mushrooms) is two packs bought, not a duplicate error.
// Where word scores tie, the closer price wins: a CHEESE line at
// £2.74 is the Parmesan whose app price is £2.74.

const RECEIPT_DROP_WORDS = new Set([
  // Store and brand prefixes printed on receipts and ASDA titles.
  "asda", "je", "gfy", "ex", "elmlea", "mission",
  // Grammar words that carry no identity.
  "a", "an", "the", "at", "by", "of", "or", "and", "for", "any",
  // Pack, container and quantity words.
  "pack", "pk", "bag", "can", "tin", "bottle", "box", "jar", "tub",
  "tray", "punnet", "carton", "pot", "handful",
  // Vague descriptors that come and go between the two sides.
  "fresh", "thin", "deli",
]);

// Till shorthand and near-synonyms, applied after singularising: each
// word is replaced by the core words it stands for.
const RECEIPT_WORD_ALIASES: Record<string, string[]> = {
  chilly: ["chilli"],
  herb: ["parsley"],
  cfraiche: ["soured", "cream"],
  fraiche: ["soured", "cream"],
  baguette: ["sub", "roll"],
};

// Pasta shapes: an item (or line) naming one of these also counts as
// "pasta", so a plain PASTA receipt line lands on the tagliatelle.
const PASTA_SHAPES = new Set([
  "tagliatelle", "spaghetti", "penne", "fusilli", "rigatoni",
  "macaroni", "linguine", "fettuccine", "orzo", "lasagne", "farfalle",
  "conchiglie", "bucatini", "pappardelle",
]);

// Whether a text names a pasta shape (tagliatelle, penne …),
// tokenised the same way receiptTokensOf tokenises. Used to settle
// bare PASTA lines on the item's ASDA product (see matchReceiptLines).
function namesPastaShape(text: string): boolean {
  const words = foldAccents(text.toLowerCase())
    .replace(/&/g, " and ")
    .split(/[^a-z]+/)
    .filter((w) => w.length >= 2);
  return words.some((w) => PASTA_SHAPES.has(singularWord(w)));
}

// Named cheeses: an item naming one also counts as "cheese", so a
// bare CHEESE receipt line can match the cheese lines by best fit.
const CHEESE_WORDS = new Set([
  "mozzarella", "parmesan", "parmigiano", "cheddar", "brie",
  "camembert", "feta", "halloumi", "mascarpone", "ricotta", "gouda",
  "edam", "emmental", "pecorino", "manchego", "stilton", "gruyere",
]);

// The core ingredient words of a receipt line, a list item's name, or
// its ASDA detail, normalised as described above.
function receiptTokensOf(text: string): Set<string> {
  const words = foldAccents(text.toLowerCase())
    .replace(/&/g, " and ")
    .split(/[^a-z]+/)
    .filter((w) => w.length >= 2);
  const tokens = new Set<string>();
  for (const raw of words) {
    const word = singularWord(raw);
    const alias = RECEIPT_WORD_ALIASES[word];
    for (const w of alias ?? [word]) {
      if (!RECEIPT_DROP_WORDS.has(w)) tokens.add(w);
    }
  }
  for (const t of [...tokens]) {
    if (PASTA_SHAPES.has(t)) tokens.add("pasta");
    if (t === "zinfandel" || t === "zinvandel") tokens.add("wine");
    if (CHEESE_WORDS.has(t)) tokens.add("cheese");
  }
  return tokens;
}

// Two core words are the same word when they are equal, or when one
// is the other with its tail cut off by the till (a truncation of at
// least five letters: "mozzarell" printed for "mozzarella").
function receiptWordsMatch(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length >= 5 && b.startsWith(a)) return true;
  if (b.length >= 5 && a.startsWith(b)) return true;
  return false;
}

// Word overlap between a receipt line's words and one side of a list
// item, as a Dice coefficient over the line's words that are found on
// the item side: 1 is every word of both sides matching.
function receiptDice(line: Set<string>, side: Set<string>): number {
  if (line.size === 0 || side.size === 0) return 0;
  let shared = 0;
  for (const t of line) {
    for (const u of side) {
      if (receiptWordsMatch(t, u)) {
        shared++;
        break;
      }
    }
  }
  if (shared === 0) return 0;
  return (2 * shared) / (line.size + side.size);
}

const RECEIPT_MATCH_THRESHOLD = 0.5;

type ReceiptLineInput = { name: string; pricePence: number };
type ReceiptItemInput = {
  id: number;
  name: string;
  detail: string;
  pricePence: number | null;
};

// Best-fit matching of receipt lines to list items, as described
// above. Returns receipt line index -> list item id.
function matchReceiptLines(
  lines: ReceiptLineInput[],
  listItems: ReceiptItemInput[],
): Map<number, number> {
  const items = listItems.map((i) => ({
    id: i.id,
    pricePence: i.pricePence,
    nameTokens: receiptTokensOf(i.name),
    detailTokens: receiptTokensOf(i.detail),
    // Whether the item's ASDA product (its detail) is a pasta
    // product: it names a pasta shape or pasta itself.
    detailIsPasta:
      namesPastaShape(i.detail) || receiptTokensOf(i.detail).has("pasta"),
  }));
  type Pair = {
    line: number;
    itemId: number;
    score: number;
    priceDiff: number;
  };
  const pairsByLine = new Map<number, Pair[]>();
  lines.forEach((line, li) => {
    const tokens = receiptTokensOf(line.name);
    for (const item of items) {
      let score = Math.max(
        receiptDice(tokens, item.nameTokens),
        receiptDice(tokens, item.detailTokens) * 0.85,
      );
      // A bare PASTA line (just "pasta" once the store prefix is
      // dropped) is the till's word for whatever pasta product was
      // bought. Settle it on the ASDA product: an item whose detail
      // is a pasta product matches outright, whatever its ingredient
      // name says — the tagliatelle line is named "Cooked rice", and
      // only its product ("ASDA Tagliatelle · 500g") says what it
      // is. The name side plays no part here, so an item that is
      // rice in name and product alike can never take a pasta line.
      if (tokens.size === 1 && tokens.has("pasta") && item.detailIsPasta) {
        score = Math.max(score, 1);
      }
      if (score < RECEIPT_MATCH_THRESHOLD) continue;
      const pair: Pair = {
        line: li,
        itemId: item.id,
        score,
        priceDiff:
          item.pricePence != null
            ? Math.abs(line.pricePence - item.pricePence)
            : Number.POSITIVE_INFINITY,
      };
      const arr = pairsByLine.get(li);
      if (arr) arr.push(pair);
      else pairsByLine.set(li, [pair]);
    }
  });
  const byBestFit = (a: Pair, b: Pair) =>
    b.score - a.score || a.priceDiff - b.priceDiff;
  const matches = new Map<number, number>();
  const claimedItems = new Set<number>();
  // First pass: settle the strongest pairings, one line per item, so
  // lines spread across the distinct items they could belong to.
  const allPairs = [...pairsByLine.values()].flat().sort(byBestFit);
  for (const p of allPairs) {
    if (matches.has(p.line) || claimedItems.has(p.itemId)) continue;
    matches.set(p.line, p.itemId);
    claimedItems.add(p.itemId);
  }
  // Second pass: a line whose items are all claimed already is a
  // second pack of one of them — match it to its best fit anyway.
  for (const [li, pairs] of pairsByLine) {
    if (matches.has(li)) continue;
    const best = [...pairs].sort(byBestFit)[0];
    if (best) matches.set(li, best.itemId);
  }
  return matches;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

type ReceiptRow = typeof schema.receipts.$inferSelect;
type ReceiptLineRow = typeof schema.receiptLines.$inferSelect;
type ListSideItem = {
  id: number;
  name: string;
  detail: string;
  pricePence: number | null;
  // Live shopping-list lines carry whether Josh has ticked them off;
  // a finished shop's snapshot rows leave this undefined — every
  // snapshot item was ticked when the shop was finished. An item only
  // counts as bought when it was ticked: Josh only ticks something
  // off if he got it, so a stored match against an item that is no
  // longer ticked is not shown as a match.
  ticked?: boolean;
};

// Shape one receipt for the client: its lines with their matches
// resolved against the list side they belong to.
async function receiptOutFor(
  ctx: Ctx,
  receipt: ReceiptRow,
  lines: ReceiptLineRow[],
  listItems: ListSideItem[],
): Promise<z.infer<typeof receiptOut>> {
  const byId = new Map(listItems.map((i) => [i.id, i]));
  return {
    id: receipt.id,
    shopId: receipt.shopId,
    shopName: receipt.shopName,
    uploadedAt: receipt.uploadedAt.toISOString(),
    totalPence: receipt.totalPence,
    linesTotalPence: lines.reduce((sum, l) => sum + l.pricePence, 0),
    imageUrl: receipt.imageKey
      ? await ctx.blobs.getUrl(receipt.imageKey)
      : null,
    listItems,
    lines: lines.map((l) => {
      const rawItem =
        l.matchedItemId != null ? byId.get(l.matchedItemId) : undefined;
      // Only a ticked item counts as bought (see ListSideItem): a
      // match against a live item Josh has since unticked is shown
      // as no match, so the line falls under "bought, not on the
      // list" and the item under "on the list, not bought".
      const item = rawItem?.ticked === false ? undefined : rawItem;
      return {
        id: l.id,
        name: l.name,
        qty: l.qty,
        pricePence: l.pricePence,
        matchedItemId: item != null ? l.matchedItemId : null,
        matchedName: item?.name ?? null,
        listPricePence: item?.pricePence ?? null,
        priceDiffPence:
          item != null && item.pricePence != null
            ? l.pricePence - item.pricePence
            : null,
      };
    }),
  };
}

async function loadCookbook(ctx: Ctx): Promise<CookbookResponse> {
  const db = ctx.db<typeof schema>();
  const [
    recipeRows,
    weekRows,
    itemRows,
    metaRows,
    shopRows,
    cupboardRows,
    shopItemRows,
    receiptRows,
    receiptLineRows,
  ] = await Promise.all([
    db.select().from(schema.recipes).orderBy(asc(schema.recipes.title)),
    db.select().from(schema.weekMeals).orderBy(asc(schema.weekMeals.sortOrder), asc(schema.weekMeals.id)),
    db.select().from(schema.shoppingItems).orderBy(asc(schema.shoppingItems.ticked), asc(schema.shoppingItems.sortOrder), asc(schema.shoppingItems.id)),
    db.select().from(schema.meta),
    db.select().from(schema.shops).orderBy(desc(schema.shops.finishedAt), desc(schema.shops.id)),
    db.select().from(schema.cupboardItems).orderBy(desc(schema.cupboardItems.updatedAt), desc(schema.cupboardItems.id)),
    db.select().from(schema.shopItems).orderBy(asc(schema.shopItems.id)),
    db.select().from(schema.receipts).orderBy(desc(schema.receipts.uploadedAt), desc(schema.receipts.id)),
    db.select().from(schema.receiptLines).orderBy(asc(schema.receiptLines.id)),
  ]);
  // Receipts grouped for the Shops page: each finished shop carries its
  // item snapshot and its receipt (compared against that snapshot);
  // the receipt with no shop yet is the open one, compared against the
  // live shopping list.
  const shopItemsByShop = new Map<number, ListSideItem[]>();
  for (const row of shopItemRows) {
    const item: ListSideItem = {
      id: row.id,
      name: row.name,
      detail: row.detail,
      pricePence: row.pricePence,
    };
    const arr = shopItemsByShop.get(row.shopId);
    if (arr) arr.push(item);
    else shopItemsByShop.set(row.shopId, [item]);
  }
  const linesByReceipt = new Map<number, ReceiptLineRow[]>();
  for (const line of receiptLineRows) {
    const arr = linesByReceipt.get(line.receiptId);
    if (arr) arr.push(line);
    else linesByReceipt.set(line.receiptId, [line]);
  }
  const liveListSide: ListSideItem[] = itemRows.map((i) => ({
    id: i.id,
    name: i.name,
    detail: i.detail,
    pricePence: i.pricePence,
    ticked: i.ticked === 1,
  }));
  const receiptByShop = new Map<number, z.infer<typeof receiptOut>>();
  let openReceipt: z.infer<typeof receiptOut> | null = null;
  for (const receipt of receiptRows) {
    const out = await receiptOutFor(
      ctx,
      receipt,
      linesByReceipt.get(receipt.id) ?? [],
      receipt.shopId != null
        ? (shopItemsByShop.get(receipt.shopId) ?? [])
        : liveListSide,
    );
    if (receipt.shopId != null) receiptByShop.set(receipt.shopId, out);
    else if (openReceipt == null) openReceipt = out;
  }
  // Cupboard hints: a still-to-buy line whose item is believed to be in
  // the cupboard (and for which no already-have amount has been recorded
  // on the line itself) carries the belief's basis, so Josh can check
  // the cupboard before buying a second lot.
  const cupboardHaveByKey = new Map(
    cupboardRows
      .filter((c) => c.status === "have")
      .map((c) => [c.itemKey, c]),
  );
  const weekOf = metaRows.find((m) => m.key === "week_of")?.value ?? null;
  const pricesNote = metaRows.find((m) => m.key === "prices_note")?.value ?? null;
  // The week's dinner cost: the stored week_total_pence, exactly as it
  // was generated when the week's meals were agreed. Reads never
  // recompute it — that is what keeps it fixed while Josh ticks items
  // off and after finishing the shop has cleared the list: the figure
  // only changes when the week plan itself changes (see
  // regenerateWeekTotal / settleWeekTotal). Missing or unreadable
  // stored values read as £0 — no total has been generated yet.
  const storedTotal =
    metaRows.find((m) => m.key === "week_total_pence")?.value ?? null;
  const parsedTotal =
    storedTotal != null ? Number.parseInt(storedTotal, 10) : NaN;
  const weekTotalPence = Number.isNaN(parsedTotal) ? 0 : parsedTotal;
  return {
    seeded: recipeRows.length > 0,
    weekOf,
    weekTotalPence,
    pricesNote,
    recipes: recipeRows.map((r) => {
      const ingredients = parseList(r.ingredients);
      const method = parseList(r.method);
      return {
        id: r.id,
        title: r.title,
        category: r.category,
        ingredients,
        method,
        sourceName: r.sourceName,
        sourceUrl: r.sourceUrl,
        platform: r.platform,
        savedAt: r.savedAt,
        lastAte: r.lastAte,
        rating: r.rating,
        notes: r.notes,
        completeness: completenessOf(ingredients, method),
      };
    }),
    weekMeals: weekRows.map((w) => ({
      id: w.id,
      recipeId: w.recipeId,
      title: w.title,
      day: w.day,
      date: w.date,
    })),
    shoppingItems: itemRows.map((i) => {
      const cupboardEntry =
        i.ticked === 0 && i.haveQty === 0
          ? cupboardHaveByKey.get(parseIngredient(i.name).itemKey)
          : undefined;
      return {
        id: i.id,
        name: i.name,
        category: i.category,
        forDish: i.forDish,
        detail: i.detail,
        pantry: i.pantry === 1,
        pricePence: i.pricePence,
        priceCheckedAt: i.priceCheckedAt ? i.priceCheckedAt.toISOString() : null,
        priceCheckPending: i.priceCheckRequestedAt != null,
        ticked: i.ticked === 1,
        qty: i.qty,
        unit: i.unit,
        haveQty: i.haveQty,
        remainingQty:
          i.qty != null ? Math.max(0, i.qty - Math.min(i.haveQty, i.qty)) : null,
        manual: i.manual === 1,
        cupboardHint: cupboardEntry
          ? {
              source: cupboardEntry.source,
              updatedAt: cupboardEntry.updatedAt.toISOString(),
            }
          : null,
      };
    }),
    shops: shopRows.map((s) => ({
      id: s.id,
      finishedAt: s.finishedAt.toISOString(),
      estimatedPence: s.estimatedPence,
      paidPence: s.paidPence,
      itemCount: s.itemCount,
      pricedCount: s.pricedCount,
      items: shopItemsByShop.get(s.id) ?? [],
      receipt: receiptByShop.get(s.id) ?? null,
    })),
    openReceipt,
    // Believed-in-the-cupboard first, then taken-as-used-up, each newest
    // first (the query already orders by updatedAt desc).
    cupboard: [
      ...cupboardRows.filter((c) => c.status === "have"),
      ...cupboardRows.filter((c) => c.status === "used_up"),
    ].map((c) => ({
      id: c.id,
      itemKey: c.itemKey,
      name: c.name,
      qty: c.qty,
      unit: c.unit,
      status: c.status,
      source: c.source,
      note: c.note,
      updatedAt: c.updatedAt.toISOString(),
    })),
  };
}

// Rebuild the shopping list from the current week plan's ingredients,
// summing the same item across dishes into one line with its quantities
// added together (see parseIngredient). The rebuild merges into the
// list as it stands — manual lines included — rather than deleting the
// auto rows and recreating them beside whatever is already there: an
// existing line whose parsed key matches a wanted group IS that group's
// line, so a manual grouped line absorbs the recipe rows it covers and
// keeps its own name, price, detail and price-check state, and several
// existing lines for one group collapse onto a single survivor (a
// manual line wins, then a priced line, then the oldest). The amount
// already had carries over unchanged: each merged line contributes the
// haveQty recorded against it (a fully ticked counted line counts as
// its whole old total), the merged total is the group's new quantity,
// and the survivor is fully ticked only if what he already has covers
// the new total — so adding a recipe that needs more of an item drops
// the line back to partly ticked, with only the new amount still to
// buy. A manual survivor's own written amount is a floor for the merged
// total, so his grouped line never shrinks below what it says. Only
// groups with no line yet are inserted; auto rows no planned recipe
// needs any more are removed; manual extras no recipe covers are left
// untouched (their stored qty is refreshed from their name when it
// parses, so a counted manual line can be partly ticked too).
async function rebuildShoppingFromWeek(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const [weekRows, recipeRows, itemRows] = await Promise.all([
    db.select().from(schema.weekMeals).orderBy(asc(schema.weekMeals.sortOrder), asc(schema.weekMeals.id)),
    db.select().from(schema.recipes),
    db.select().from(schema.shoppingItems),
  ]);
  const byId = new Map(recipeRows.map((r) => [r.id, r]));
  const byTitle = new Map(recipeRows.map((r) => [r.title.toLowerCase(), r]));

  type Group = {
    itemKey: string;
    item: string;
    unit: string;
    qty: number | null;
    fallbackName: string;
    dishes: Set<string>;
  };
  const quantified = new Map<string, Group>();
  const quantityLess = new Map<string, Group>();
  for (const meal of weekRows) {
    const recipe =
      (meal.recipeId != null ? byId.get(meal.recipeId) : undefined) ??
      byTitle.get(meal.title.toLowerCase());
    if (!recipe) continue;
    for (const raw of parseList(recipe.ingredients)) {
      const name = raw.trim();
      if (!name) continue;
      const parsed = parseIngredient(name);
      const map = parsed.qty != null ? quantified : quantityLess;
      const entry = map.get(parsed.key) ?? {
        itemKey: parsed.itemKey,
        item: parsed.item,
        unit: parsed.unit,
        qty: null,
        fallbackName: parsed.fallbackName,
        dishes: new Set<string>(),
      };
      if (parsed.qty != null) entry.qty = (entry.qty ?? 0) + parsed.qty;
      entry.dishes.add(recipe.title);
      map.set(parsed.key, entry);
    }
  }
  // A quantity-less mention of an item that is also bought in a measured
  // amount ("Extra virgin olive oil, for sautéing" alongside "1 tbsp
  // olive oil") folds into the measured line instead of standing as a
  // second line for the same thing.
  const wanted = new Map<string, Group>(quantified);
  for (const [key, entry] of quantityLess) {
    const target = [...quantified.values()].find(
      (g) => g.itemKey === entry.itemKey,
    );
    if (target) {
      for (const d of entry.dishes) target.dishes.add(d);
    } else {
      wanted.set(key, entry);
    }
  }

  type ItemRow = (typeof itemRows)[number];
  type Existing = { row: ItemRow; parsed: ParsedIngredient; claimed: boolean };
  const existing: Existing[] = itemRows.map((row) => ({
    row,
    parsed: parseIngredient(row.name),
    claimed: false,
  }));

  const statements: BatchItem<"sqlite">[] = [];
  let insertOrder =
    itemRows.reduce((max, r) => Math.max(max, r.sortOrder), 0) + 1;

  for (const [key, group] of wanted) {
    const noneKey = `none|${group.itemKey}`;
    const claimants = existing.filter(
      (e) =>
        !e.claimed &&
        (e.parsed.key === key ||
          (group.qty != null && e.parsed.key === noneKey)),
    );
    if (claimants.length === 0) {
      statements.push(
        db.insert(schema.shoppingItems).values({
          name: combinedName(group),
          forDish: [...group.dishes].join(", "),
          detail: "",
          pantry: 0,
          pricePence: null,
          priceCheckedAt: null,
          ticked: 0,
          qty: group.qty,
          unit: group.unit,
          haveQty: 0,
          manual: 0,
          sortOrder: insertOrder++,
        }),
      );
      continue;
    }
    for (const c of claimants) c.claimed = true;
    // The survivor keeps the line's identity: an exact key match wins
    // over a quantity-less fold-in, then a manual line over an auto one
    // (it is the grouped line already on the list), then a priced line
    // over an unpriced one, then the oldest.
    const ranked = [...claimants].sort(
      (a, b) =>
        Number(b.parsed.key === key) - Number(a.parsed.key === key) ||
        b.row.manual - a.row.manual ||
        Number(b.row.pricePence != null) - Number(a.row.pricePence != null) ||
        a.row.id - b.row.id,
    );
    const survivor = ranked[0];
    if (!survivor) continue;
    const priced =
      survivor.row.pricePence != null
        ? survivor
        : claimants.find((c) => c.row.pricePence != null);
    const dishes = new Set<string>(
      survivor.row.forDish
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    for (const d of group.dishes) dishes.add(d);
    // The line's total after the merge. A manual survivor's own written
    // amount is a floor: his grouped line may cover more than the
    // recipes' parsed total (a quantity-less "Chopped tomatoes (tins)"
    // for a sauce, counted in his "3 x 400g cans" line), and the merge
    // must not silently shrink his line below what it says.
    const effectiveQty =
      group.qty != null
        ? survivor.row.manual === 1 &&
          survivor.parsed.unit === group.unit &&
          survivor.parsed.qty != null
          ? Math.max(group.qty, survivor.parsed.qty)
          : group.qty
        : null;
    // The amount already had, carried across the merge unchanged: a
    // claimant contributes its recorded haveQty, except a fully ticked
    // counted line whose haveQty was never recorded (it predates
    // partial ticks) counts as the whole amount it stood for.
    const haveOf = (c: (typeof claimants)[number]): number => {
      if (c.row.haveQty > 0) return c.row.haveQty;
      if (c.row.ticked === 1) return c.parsed.qty ?? c.row.qty ?? 0;
      return 0;
    };
    const mergedHave =
      effectiveQty != null
        ? Math.min(
            effectiveQty,
            claimants.reduce((sum, c) => sum + haveOf(c), 0),
          )
        : 0;
    statements.push(
      db
        .update(schema.shoppingItems)
        .set({
          // A manual line keeps the name it was grouped under; an auto
          // line is renamed to the summed total.
          name:
            survivor.row.manual === 1 ? survivor.row.name : combinedName(group),
          forDish: [...dishes].join(", "),
          detail: survivor.row.detail || priced?.row.detail || "",
          pantry:
            survivor.row.pricePence != null || !priced
              ? survivor.row.pantry
              : priced.row.pantry,
          pricePence:
            survivor.row.pricePence ?? priced?.row.pricePence ?? null,
          priceCheckedAt:
            survivor.row.pricePence != null || !priced
              ? survivor.row.priceCheckedAt
              : priced.row.priceCheckedAt,
          priceCheckRequestedAt:
            survivor.row.priceCheckRequestedAt ??
            claimants.find((c) => c.row.priceCheckRequestedAt != null)?.row
              .priceCheckRequestedAt ??
            null,
          qty: effectiveQty,
          unit: group.unit,
          haveQty: mergedHave,
          // Fully ticked only when what he already has covers the whole
          // (possibly grown) total; a quantity-less line keeps the old
          // any-ticked rule, as it has no amounts to compare.
          ticked:
            effectiveQty != null
              ? mergedHave >= effectiveQty
                ? 1
                : 0
              : claimants.some((c) => c.row.ticked === 1)
                ? 1
                : 0,
        })
        .where(eq(schema.shoppingItems.id, survivor.row.id)),
    );
    for (const c of claimants) {
      if (c === survivor) continue;
      statements.push(
        db
          .delete(schema.shoppingItems)
          .where(eq(schema.shoppingItems.id, c.row.id)),
      );
    }
  }
  // Auto rows no planned recipe needs any more go; manual extras stay.
  for (const e of existing) {
    if (!e.claimed && e.row.manual === 0) {
      statements.push(
        db
          .delete(schema.shoppingItems)
          .where(eq(schema.shoppingItems.id, e.row.id)),
      );
    }
    // An untouched manual extra whose amount was never recorded (it
    // predates partial ticks) picks its qty/unit up from its own name,
    // so it can be partly ticked like any other counted line.
    if (!e.claimed && e.row.manual === 1 && e.row.qty == null && e.parsed.qty != null) {
      statements.push(
        db
          .update(schema.shoppingItems)
          .set({ qty: e.parsed.qty, unit: e.parsed.unit })
          .where(eq(schema.shoppingItems.id, e.row.id)),
      );
    }
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

// --- Cupboard build-out from Josh's photos (29 Nov 2026) --------------
// Josh sent six photos of his fridge and cupboards on 29 November 2026
// (workspace/user/files/27397_0_thnb.jpg fridge shelves,
// 27398_1_jinw.jpg fridge door, 27399_2_jv5n.jpg snacks cupboard,
// 27400_3_ndjq.jpg flour cupboard, 27401_4_qwgc.jpg pantry cupboard,
// 27402_5_5q38.jpg pasta and cereal cupboard) and asked for the food
// and drink items actually visible in them to be added to the cupboard
// tracker. Only items identified with reasonable confidence from a
// legible label or an unmistakable appearance are listed here.
// Deliberately left out: the takeaway bag, non-food items (the Body
// Shop face mask in the fridge, wooden skewers, bottles whose contents
// could not be identified), anything too obscured to name, and items
// already tracked (pesto, spaghetti, Dijon mustard, stock, garlic,
// sun-dried tomatoes, onion, salt, black pepper and caster sugar are
// already in the cupboard, so the mustard, stock cubes, red onions and
// sugar in the photos do not duplicate them — the classic mustard and
// Silver Spoon sugar below are different items from the Dijon mustard
// and caster sugar already tracked, keyed accordingly). Amounts are
// recorded only where the pack size is legible in a photo. itemKey is
// the canonical key the shopping-list hints match on (the same key
// parseIngredient would produce for the plain ingredient name), which
// is plainer than the display name for a few branded items (the
// Prymat classic mustard keys as "mustard", the UHT semi-skimmed milk
// as "milk", the strong white bread flour as "bread flour").
const PHOTO_CUPBOARD_ITEMS: {
  name: string;
  itemKey: string;
  qty: number | null;
  unit: string;
}[] = [
  // Fridge shelves (27397)
  { name: "Oyster sauce", itemKey: "oyster sauce", qty: null, unit: "" },
  { name: "Classic mustard", itemKey: "mustard", qty: null, unit: "" },
  { name: "270 g chipotle mayonnaise", itemKey: "chipotle mayonnaise", qty: 270, unit: "g" },
  { name: "Grated cheese", itemKey: "grated cheese", qty: null, unit: "" },
  { name: "Apple sauce", itemKey: "apple sauce", qty: null, unit: "" },
  { name: "Gochujang", itemKey: "gochujang", qty: null, unit: "" },
  { name: "125 g butter", itemKey: "butter", qty: 125, unit: "g" },
  { name: "Garlic & herb soft cheese", itemKey: "garlic herb soft cheese", qty: null, unit: "" },
  { name: "Coca-Cola", itemKey: "coca-cola", qty: null, unit: "" },
  // Fridge door (27398)
  { name: "150 ml soy sauce", itemKey: "soy sauce", qty: 150, unit: "ml" },
  { name: "350 g sweet chilli sauce", itemKey: "sweet chilli sauce", qty: 350, unit: "g" },
  { name: "Caesar dressing", itemKey: "caesar dressing", qty: null, unit: "" },
  { name: "Hot pepper sauce", itemKey: "hot pepper sauce", qty: null, unit: "" },
  { name: "UHT semi-skimmed milk", itemKey: "milk", qty: null, unit: "" },
  // Snacks cupboard (27399)
  { name: "Hot salsa", itemKey: "salsa", qty: null, unit: "" },
  { name: "120 g strawberry sweets", itemKey: "strawberry sweet", qty: 120, unit: "g" },
  { name: "Lettuce", itemKey: "lettuce", qty: null, unit: "" },
  { name: "Smarties", itemKey: "smarty", qty: null, unit: "" },
  // Flour cupboard (27400)
  { name: "Olive oil", itemKey: "olive oil", qty: null, unit: "" },
  { name: "Tomato purée", itemKey: "tomato puree", qty: null, unit: "" },
  { name: "Crispy fried onions", itemKey: "crispy fried onion", qty: null, unit: "" },
  { name: "568 ml vinegar", itemKey: "vinegar", qty: 568, unit: "ml" },
  { name: "Strong white bread flour", itemKey: "bread flour", qty: null, unit: "" },
  { name: "Plain flour", itemKey: "plain flour", qty: null, unit: "" },
  { name: "1500 g self-raising flour", itemKey: "self-raising flour", qty: 1500, unit: "g" },
  // Pantry cupboard (27401)
  { name: "Tuna", itemKey: "tuna", qty: null, unit: "" },
  { name: "Chopped ginger", itemKey: "ginger", qty: null, unit: "" },
  { name: "1000 g rice", itemKey: "rice", qty: 1000, unit: "g" },
  { name: "150 ml rice vinegar", itemKey: "rice vinegar", qty: 150, unit: "ml" },
  { name: "200 g gravy granules", itemKey: "gravy granule", qty: 200, unit: "g" },
  { name: "Croutons", itemKey: "crouton", qty: null, unit: "" },
  { name: "Sugar", itemKey: "sugar", qty: null, unit: "" },
  { name: "Cornflakes", itemKey: "cornflake", qty: null, unit: "" },
  { name: "Coco Pops", itemKey: "coco pop", qty: null, unit: "" },
  { name: "Love Corn snack packs", itemKey: "love corn snack pack", qty: null, unit: "" },
  { name: "Weetabix", itemKey: "weetabix", qty: null, unit: "" },
  // Pasta and cereal cupboard (27402)
  { name: "Lasagne sheets", itemKey: "lasagne sheet", qty: null, unit: "" },
  { name: "Pasta shells", itemKey: "pasta shell", qty: null, unit: "" },
  { name: "500 g rigatoni", itemKey: "rigatoni", qty: 500, unit: "g" },
  { name: "Porridge oats", itemKey: "porridge oat", qty: null, unit: "" },
  { name: "720 g wheat biscuits", itemKey: "wheat biscuit", qty: 720, unit: "g" },
  { name: "Kellogg's variety pack", itemKey: "kellogg's variety pack", qty: null, unit: "" },
];

const okResponse = z.object({ ok: z.literal(true) });
type OkResponse = z.infer<typeof okResponse>;
const OK: OkResponse = { ok: true };

export const Actions = {
  getCookbook: defineAction({
    description: "Returns all recipes, this week's food plan, and the shopping list with prices and tick states.",
    request: z.object({}),
    response: cookbookResponse,
    async handler(ctx): Promise<CookbookResponse> {
      return loadCookbook(ctx);
    },
  }),

  seedCookbook: defineAction({
    description: "Syncs the recipes from the cookbook source files (recipes.json: 127 recipes — British/metric measurements and UK ingredient names throughout, plus 69 link-only Pinterest meal-prep board recipes). Into an empty cookbook it also imports the week-of 2026-11-23 plan and the ASDA prices checked on 27 Nov 2026. On an already-seeded cookbook it refreshes each existing recipe's content in place (matching on title + source URL, falling back to the source URL alone when a title changed, and removing the stale pre-rename duplicate that would otherwise leave behind), inserts any new ones, applies any last-ate date the source file carries for a recipe (a null in the file never clears a logged date), and syncs the seeded week plan's days/dates from this_week.json. The shopping list is never touched. Idempotent.",
    request: z.object({}),
    response: z.object({
      imported: z.number(),
      updated: z.number(),
      removed: z.number(),
      alreadySeeded: z.boolean(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const existingRows = await db.select().from(schema.recipes);
      if (existingRows.length > 0) {
        // Refresh path: update recipe content from the source file and add
        // new recipes, but keep every existing row's lastAte exactly as it
        // is, and leave weekMeals and shoppingItems untouched.
        const byKey = new Map(
          existingRows.map((r) => [
            `${r.title.toLowerCase()}|${r.sourceUrl.toLowerCase()}`,
            r,
          ]),
        );
        // Source URLs are unique across the seed file, so a recipe whose
        // title changed in the source (e.g. a US->UK name swap renaming
        // "Cookies" to "Biscuits") can still be matched by its URL.
        const byUrl = new Map(
          existingRows
            .filter((r) => r.sourceUrl !== "")
            .map((r) => [r.sourceUrl.toLowerCase(), r]),
        );
        const claimed = new Set<number>();
        const statements: BatchItem<"sqlite">[] = [];
        let imported = 0;
        let updated = 0;
        for (const r of SEED_RECIPES) {
          let match = byKey.get(
            `${r.title.toLowerCase()}|${r.source_url.toLowerCase()}`,
          );
          if (!match && r.source_url !== "") {
            const urlMatch = byUrl.get(r.source_url.toLowerCase());
            if (urlMatch && !claimed.has(urlMatch.id)) match = urlMatch;
          }
          if (match) {
            claimed.add(match.id);
            statements.push(
              db
                .update(schema.recipes)
                .set({
                  title: r.title,
                  category: r.category,
                  ingredients: JSON.stringify(r.ingredients),
                  method: JSON.stringify(r.method),
                  sourceName: r.source_name,
                  sourceUrl: r.source_url,
                  platform: r.platform,
                  savedAt: r.saved_at,
                  notes: r.notes,
                  // The source file is authoritative for the last-ate dates
                  // it carries (that is how corrections to a logged date
                  // arrive); a null in the file never clears a date logged
                  // in the app, and a future date in the file is a planned
                  // date, not an eaten meal, so it is never applied.
                  ...(pastOrNull(r.last_ate) != null
                    ? { lastAte: pastOrNull(r.last_ate) }
                    : {}),
                })
                .where(eq(schema.recipes.id, match.id)),
            );
            updated++;
          } else {
            statements.push(
              db.insert(schema.recipes).values({
                title: r.title,
                category: r.category,
                ingredients: JSON.stringify(r.ingredients),
                method: JSON.stringify(r.method),
                sourceName: r.source_name,
                sourceUrl: r.source_url,
                platform: r.platform,
                savedAt: r.saved_at,
                lastAte: pastOrNull(r.last_ate),
                notes: r.notes,
              }),
            );
            imported++;
          }
        }
        const [first, ...rest] = statements;
        if (first) await db.batch([first, ...rest]);

        // Stale duplicates: an unclaimed row that shares its (non-empty)
        // source URL with a claimed row is the pre-rename copy of that
        // recipe, left behind when a title change outran the matcher.
        // Carry over its last-ate date if the surviving row has none,
        // then remove it so the recipe appears exactly once.
        const claimedUrls = new Set(
          existingRows
            .filter((r) => claimed.has(r.id) && r.sourceUrl !== "")
            .map((r) => r.sourceUrl.toLowerCase()),
        );
        const seedByUrl = new Map(
          SEED_RECIPES.filter((r) => r.source_url !== "").map((r) => [
            r.source_url.toLowerCase(),
            r,
          ]),
        );
        const existingById = new Map(existingRows.map((r) => [r.id, r]));
        const claimedByUrl = new Map(
          existingRows
            .filter((r) => claimed.has(r.id) && r.sourceUrl !== "")
            .map((r) => [r.sourceUrl.toLowerCase(), r]),
        );
        const cleanup: BatchItem<"sqlite">[] = [];
        let removed = 0;
        for (const row of existingRows) {
          if (claimed.has(row.id) || row.sourceUrl === "") continue;
          const url = row.sourceUrl.toLowerCase();
          if (!claimedUrls.has(url)) continue;
          const survivor = claimedByUrl.get(url);
          const seed = seedByUrl.get(url);
          if (
            row.lastAte != null &&
            !isFutureDate(row.lastAte) &&
            survivor &&
            existingById.get(survivor.id)?.lastAte == null &&
            (seed?.last_ate ?? null) == null
          ) {
            cleanup.push(
              db
                .update(schema.recipes)
                .set({ lastAte: row.lastAte })
                .where(eq(schema.recipes.id, survivor.id)),
            );
          }
          cleanup.push(
            db.delete(schema.recipes).where(eq(schema.recipes.id, row.id)),
          );
          removed++;
        }
        const [cFirst, ...cRest] = cleanup;
        if (cFirst) await db.batch([cFirst, ...cRest]);

        // Sync the seeded week plan's day/date from this_week.json, matched
        // by meal title (this is how a corrected day/date arrives). Meals
        // not in the seed file, and the shopping list, are left untouched.
        const weekRows = await db.select().from(schema.weekMeals);
        const recipeRows = await db.select().from(schema.recipes);
        const recipeByTitle = new Map(
          recipeRows.map((r) => [r.title.toLowerCase(), r.id]),
        );
        const weekStatements: BatchItem<"sqlite">[] = [];
        for (const m of SEED_WEEK.meals) {
          const row = weekRows.find(
            (w) => w.title.toLowerCase() === m.title.toLowerCase(),
          );
          if (!row) continue;
          weekStatements.push(
            db
              .update(schema.weekMeals)
              .set({
                day: m.day,
                date: m.date,
                recipeId:
                  recipeByTitle.get(m.recipe_title.toLowerCase()) ??
                  row.recipeId,
              })
              .where(eq(schema.weekMeals.id, row.id)),
          );
        }
        const [wFirst, ...wRest] = weekStatements;
        if (wFirst) await db.batch([wFirst, ...wRest]);

        if (imported > 0 || updated > 0 || removed > 0)
          ctx.invalidateQueries();
        return { imported, updated, removed, alreadySeeded: true };
      }

      const statements: BatchItem<"sqlite">[] = SEED_RECIPES.map((r) =>
        db.insert(schema.recipes).values({
          title: r.title,
          category: r.category,
          ingredients: JSON.stringify(r.ingredients),
          method: JSON.stringify(r.method),
          sourceName: r.source_name,
          sourceUrl: r.source_url,
          platform: r.platform,
          savedAt: r.saved_at,
          lastAte: pastOrNull(r.last_ate),
          notes: r.notes,
        }),
      );
      statements.push(
        db.insert(schema.meta).values({ key: "week_of", value: SEED_WEEK.week_of }),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);

      // Link the seeded week meals to their recipes by title.
      const recipeRows = await db.select().from(schema.recipes);
      const byTitle = new Map(recipeRows.map((r) => [r.title.toLowerCase(), r.id]));
      const weekStatements: BatchItem<"sqlite">[] = SEED_WEEK.meals.map((m, i) =>
        db.insert(schema.weekMeals).values({
          recipeId: byTitle.get(m.recipe_title.toLowerCase()) ?? null,
          title: m.title,
          day: m.day,
          date: m.date,
          sortOrder: i,
        }),
      );
      const [wFirst, ...wRest] = weekStatements;
      if (wFirst) await db.batch([wFirst, ...wRest]);

      // The shopping list always reflects the current week plan.
      await rebuildShoppingFromWeek(ctx);

      // Apply the ASDA prices checked on 27 Nov 2026 (prices.json) to the
      // freshly built list, matched by normalised ingredient name.
      const itemRows = await db.select().from(schema.shoppingItems);
      const priceStatements: BatchItem<"sqlite">[] = [];
      for (const item of itemRows) {
        const seed =
          SEED_PRICES[normaliseName(item.name)] ??
          SEED_PRICES[parseIngredient(item.name).itemKey] ??
          SEED_PRICES[item.name.toLowerCase()];
        if (!seed) continue;
        priceStatements.push(
          db
            .update(schema.shoppingItems)
            .set({
              pricePence: seed.pricePence,
              detail: `${seed.product} · ${seed.pack}`,
              pantry: seed.pantry ? 1 : 0,
            })
            .where(eq(schema.shoppingItems.id, item.id)),
        );
      }
      priceStatements.push(
        db
          .insert(schema.meta)
          .values({ key: "prices_note", value: SEED_PRICES_NOTE })
          .onConflictDoUpdate({
            target: schema.meta.key,
            set: { value: SEED_PRICES_NOTE },
          }),
      );
      const [pFirst, ...pRest] = priceStatements;
      if (pFirst) await db.batch([pFirst, ...pRest]);

      ctx.invalidateQueries();
      return {
        imported: SEED_RECIPES.length,
        updated: 0,
        removed: 0,
        alreadySeeded: false,
      };
    },
  }),

  regroupShoppingList: defineAction({
    description: "Rebuilds the shopping list from the current week plan, summing duplicate ingredients into single lines with their quantities added together (1 onion + 2 onions becomes 3 onions). The rebuild merges into the existing list, manual lines included — a manual grouped line absorbs the recipe rows it covers instead of the rows being recreated beside it — and wording variants of one item (large onions, extra virgin olive oil, chicken broth vs pork stock) land on one line. ASDA prices and price-check state are preserved, and so is the amount already had on each line: if the merged total has grown past it, the line drops back to partly ticked with only the new amount still to buy. Runs whenever the week plan changes; this action applies the same regrouping to the list as it stands now.",
    request: z.object({}),
    response: okResponse,
    async handler(ctx): Promise<OkResponse> {
      await rebuildShoppingFromWeek(ctx);
      ctx.invalidateQueries();
      return OK;
    },
  }),

  toggleShoppingItem: defineAction({
    description: "Ticks or unticks one shopping list item in full: ticking records that he already has the line's whole amount, unticking clears the amount he has back to none. The still-to-buy total updates from the returned state.",
    request: z.object({ id: z.number().int().positive(), ticked: z.boolean() }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const row = (
        await db
          .select()
          .from(schema.shoppingItems)
          .where(eq(schema.shoppingItems.id, args.id))
      )[0];
      await db
        .update(schema.shoppingItems)
        .set({
          ticked: args.ticked ? 1 : 0,
          haveQty: args.ticked ? (row?.qty ?? row?.haveQty ?? 0) : 0,
        })
        .where(eq(schema.shoppingItems.id, args.id));
      // Ticking a line off is cupboard evidence: he has this. Unticking
      // is not — it is too often just an undo — so it changes nothing.
      if (args.ticked && row) await noteTickedOff(ctx, row);
      ctx.invalidateQueries();
      return OK;
    },
  }),

  setItemHaveQty: defineAction({
    description: "Records how much of a counted shopping list item Josh already has (in the item's own unit — e.g. 3 of the 5 onions), moving that amount into the cupboard tracker as something he already has (source \"have-some\"). The line is fully ticked when the amount he has covers the whole line; otherwise it stays partly ticked and only the rest counts towards the still-to-buy total. The amount is clamped to the line's total.",
    request: z.object({
      id: z.number().int().positive(),
      haveQty: z.number().min(0).max(1000000),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const row = (
        await db
          .select()
          .from(schema.shoppingItems)
          .where(eq(schema.shoppingItems.id, args.id))
      )[0];
      if (!row) throw new Error("setItemHaveQty: item not found");
      const have =
        row.qty != null ? Math.min(args.haveQty, row.qty) : args.haveQty;
      await db
        .update(schema.shoppingItems)
        .set({
          haveQty: have,
          ticked: row.qty != null && have >= row.qty ? 1 : 0,
        })
        .where(eq(schema.shoppingItems.id, args.id));
      await noteHaveQty(ctx, row, have);
      ctx.invalidateQueries();
      return OK;
    },
  }),

  addShoppingItem: defineAction({
    description: "Adds a manual extra to the shopping list, optionally with an ASDA price in pence.",
    request: z.object({
      name: z.string().trim().min(1).max(200),
      pricePence: z.number().int().min(0).max(100000).nullable().default(null),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select({ id: schema.shoppingItems.id }).from(schema.shoppingItems);
      const result = await db
        .insert(schema.shoppingItems)
        .values({
          name: args.name,
          forDish: "",
          pricePence: args.pricePence,
          ticked: 0,
          manual: 1,
          sortOrder: rows.length + 1000,
        })
        .returning({ id: schema.shoppingItems.id });
      const inserted = result[0];
      if (!inserted) throw new Error("addShoppingItem: insert returned no rows");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  removeShoppingItem: defineAction({
    description: "Removes one item from the shopping list.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.shoppingItems).where(eq(schema.shoppingItems.id, args.id));
      ctx.invalidateQueries();
      return OK;
    },
  }),

  removeCupboardItems: defineAction({
    description: "Removes the selected shopping list items in one go because Josh already has them in the cupboard: each selected line is deleted from the list and recorded in the cupboard tracker as in the cupboard (source \"cupboard-remove\"), with the line's amount as the amount he has. Returns how many items were removed.",
    request: z.object({
      ids: z.array(z.number().int().positive()).min(1).max(200),
    }),
    response: z.object({ removed: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.shoppingItems);
      const byId = new Map(rows.map((r) => [r.id, r]));
      const selected = args.ids
        .map((id) => byId.get(id))
        .filter((r): r is ShoppingRow => r != null);
      for (const row of selected) {
        const identity = cupboardIdentity(row);
        const qty = row.qty ?? identity.qty;
        const unit = row.qty != null ? row.unit : identity.unit;
        await upsertCupboard(ctx, {
          itemKey: identity.itemKey,
          name: displayNameFor(identity.item, qty, unit),
          qty,
          unit,
          status: "have",
          source: "cupboard-remove",
          note: "",
        });
      }
      const statements: BatchItem<"sqlite">[] = selected.map((row) =>
        db
          .delete(schema.shoppingItems)
          .where(eq(schema.shoppingItems.id, row.id)),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { removed: selected.length };
    },
  }),

  moveSomeToCupboard: defineAction({
    description: "The \"Have some already?\" option inside \"Remove already in cupboard\" mode: moves the amount of one counted line that Josh says he already has into the cupboard tracker. Less than the whole line: the amount is recorded on the line as already had (only the rest stays to buy) and in the cupboard with source \"have-some\". The whole line (or an uncounted line): the line comes off the list entirely and is recorded in the cupboard with source \"cupboard-remove\", exactly like selecting it for removal. The amount is clamped to the line's total.",
    request: z.object({
      id: z.number().int().positive(),
      haveQty: z.number().min(0).max(1000000),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const row = (
        await db
          .select()
          .from(schema.shoppingItems)
          .where(eq(schema.shoppingItems.id, args.id))
      )[0];
      if (!row) throw new Error("moveSomeToCupboard: item not found");
      const have =
        row.qty != null ? Math.min(args.haveQty, row.qty) : args.haveQty;
      if (row.qty == null || have >= row.qty) {
        // He has all of it: the line moves to the cupboard whole, the
        // same end state as selecting it in cupboard mode and tapping
        // Remove.
        const identity = cupboardIdentity(row);
        const qty = row.qty ?? identity.qty;
        const unit = row.qty != null ? row.unit : identity.unit;
        await upsertCupboard(ctx, {
          itemKey: identity.itemKey,
          name: displayNameFor(identity.item, qty, unit),
          qty,
          unit,
          status: "have",
          source: "cupboard-remove",
          note: "",
        });
        await db
          .delete(schema.shoppingItems)
          .where(eq(schema.shoppingItems.id, row.id));
        ctx.invalidateQueries();
        return OK;
      }
      // He has some of it: that amount moves into the cupboard and the
      // line stays for the rest, partly ticked.
      await db
        .update(schema.shoppingItems)
        .set({ haveQty: have, ticked: 0 })
        .where(eq(schema.shoppingItems.id, row.id));
      await noteHaveQty(ctx, row, have);
      ctx.invalidateQueries();
      return OK;
    },
  }),

  setCupboardStatus: defineAction({
    description: "Corrects one cupboard entry by hand: marks an item as still in the cupboard (\"have\") or as used up (\"used_up\"). The correction is recorded with source \"manual\" so the entry shows it was set by Josh rather than guessed.",
    request: z.object({
      id: z.number().int().positive(),
      status: z.enum(["have", "used_up"]),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const row = (
        await db
          .select()
          .from(schema.cupboardItems)
          .where(eq(schema.cupboardItems.id, args.id))
      )[0];
      if (!row) throw new Error("setCupboardStatus: cupboard item not found");
      await db
        .update(schema.cupboardItems)
        .set({
          status: args.status,
          source: "manual",
          note:
            args.status === "used_up"
              ? "You marked this as used up."
              : "You marked this as still in the cupboard.",
          qty: args.status === "used_up" ? null : row.qty,
          updatedAt: new Date(),
        })
        .where(eq(schema.cupboardItems.id, args.id));
      ctx.invalidateQueries();
      return OK;
    },
  }),

  removeCupboardItem: defineAction({
    description: "Forgets one cupboard entry entirely, so the cookbook stops tracking that item until new evidence (a tick, a removal or a finished shop) records it again.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.cupboardItems)
        .where(eq(schema.cupboardItems.id, args.id));
      ctx.invalidateQueries();
      return OK;
    },
  }),

  seedCupboardFromPhotos: defineAction({
    description: "Adds the food and drink items identified in the six fridge and cupboard photos Josh sent on 29 November 2026 to the cupboard tracker, each recorded with source \"photos\" and a note saying it was seen in those photos, dated 29 November 2026. Only items not already tracked are inserted — existing cupboard entries (and any corrections Josh has made to them) are never overwritten, and the shopping list, week plan, recipes and prices are untouched. Idempotent.",
    request: z.object({}),
    response: z.object({
      added: z.number(),
      skipped: z.number(),
      total: z.number(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.cupboardItems);
      const known = new Set(existing.map((c) => c.itemKey));
      const missing = PHOTO_CUPBOARD_ITEMS.filter(
        (i) => !known.has(i.itemKey),
      );
      // The photos were taken and sent on 29 November 2026, so the
      // entries are dated then (midday, Europe/London) whatever day
      // this runs.
      const seenAt = new Date("2026-11-29T12:00:00.000Z");
      const statements: BatchItem<"sqlite">[] = missing.map((i) =>
        db.insert(schema.cupboardItems).values({
          itemKey: i.itemKey,
          name: i.name,
          qty: i.qty,
          unit: i.unit,
          status: "have",
          source: "photos",
          note: "Seen in the cupboard photos you sent on 29 November 2026.",
          updatedAt: seenAt,
        }),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      if (missing.length > 0) ctx.invalidateQueries();
      return {
        added: missing.length,
        skipped: PHOTO_CUPBOARD_ITEMS.length - missing.length,
        total: existing.length + missing.length,
      };
    },
  }),

  setItemPrice: defineAction({
    description: "Sets or clears the ASDA price (in pence) of one shopping list item.",
    request: z.object({
      id: z.number().int().positive(),
      pricePence: z.number().int().min(0).max(100000).nullable(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.shoppingItems)
        .set({
          pricePence: args.pricePence,
          priceCheckedAt: new Date(),
          priceCheckRequestedAt: null,
        })
        .where(eq(schema.shoppingItems.id, args.id));
      await settleWeekTotal(ctx);
      ctx.invalidateQueries();
      return OK;
    },
  }),

  updateShoppingItem: defineAction({
    description: "Edits one shopping list item in place: its ingredient name, its category (the supermarket section it sits in; blank means the client groups it automatically), its ASDA product detail, its quantity and unit, and its ASDA price in pence (null clears the price; a blank quantity makes the line uncounted). The amount already had is kept but clamped to the new quantity, and the line stays fully ticked only if that amount still covers the whole line. The shopping list's own still-to-buy figures update from the edited values; the banner's week dinner-cost total is fixed for the week and does not move for a price edit (it only re-settles while a new plan's pricing is still landing).",
    request: z.object({
      id: z.number().int().positive(),
      name: z.string().trim().min(1).max(200),
      category: z.enum(["", ...SHOP_GROUPS]),
      detail: z.string().trim().max(200),
      pricePence: z.number().int().min(0).max(100000).nullable(),
      qty: z.number().min(0).max(1000000).nullable(),
      unit: z.string().trim().max(20),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const row = (
        await db
          .select()
          .from(schema.shoppingItems)
          .where(eq(schema.shoppingItems.id, args.id))
      )[0];
      if (!row) throw new Error("updateShoppingItem: item not found");
      const qty = args.qty != null && args.qty > 0 ? args.qty : null;
      const unit = qty != null ? args.unit.toLowerCase() : "";
      const haveQty = qty != null ? Math.min(row.haveQty, qty) : 0;
      const ticked =
        qty != null ? (haveQty >= qty ? 1 : 0) : row.ticked;
      const priceChanged = args.pricePence !== row.pricePence;
      // A counted line's name carries its amount ("5 onions"). When the
      // amount changes and the submitted name still carries the OLD
      // amount as written, rebuild the name with the new amount so the
      // two don't disagree; a name he retyped himself is kept verbatim.
      let name = args.name;
      if (qty != null && (qty !== row.qty || unit !== row.unit)) {
        const parsedOld = parseIngredient(row.name);
        const parsedSubmitted = parseIngredient(args.name);
        if (
          parsedOld.qty != null &&
          parsedOld.qty === row.qty &&
          parsedOld.unit === row.unit &&
          parsedSubmitted.qty === row.qty &&
          parsedSubmitted.unit === row.unit
        ) {
          name = combinedName({
            item: parsedSubmitted.item,
            unit,
            qty,
            fallbackName: args.name,
          });
        }
      }
      await db
        .update(schema.shoppingItems)
        .set({
          name,
          category: args.category,
          detail: args.detail,
          pricePence: args.pricePence,
          qty,
          unit,
          haveQty,
          ticked,
          ...(priceChanged
            ? {
                priceCheckedAt:
                  args.pricePence != null ? new Date() : row.priceCheckedAt,
                priceCheckRequestedAt: null,
              }
            : {}),
        })
        .where(eq(schema.shoppingItems.id, args.id));
      await settleWeekTotal(ctx);
      ctx.invalidateQueries();
      return OK;
    },
  }),

  setItemPrices: defineAction({
    description: "Bulk-sets ASDA prices (in pence) on shopping items from the weekly ASDA price check, matched by item id when given, otherwise by name. Can also set the ASDA product/pack detail and pantry-staple flag. Items not listed keep their current price.",
    request: z.object({
      prices: z
        .array(
          z.object({
            id: z.number().int().positive().nullable().default(null),
            name: z.string().trim().max(200).default(""),
            pricePence: z.number().int().min(0).max(100000),
            product: z.string().trim().max(200).nullable().default(null),
            pack: z.string().trim().max(60).nullable().default(null),
            pantry: z.boolean().nullable().default(null),
          }),
        )
        .max(300),
    }),
    response: z.object({ updated: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const items = await db.select().from(schema.shoppingItems);
      const byKey = new Map(items.map((i) => [normaliseName(i.name), i]));
      const byId = new Map(items.map((i) => [i.id, i]));
      const statements: BatchItem<"sqlite">[] = [];
      let updated = 0;
      for (const p of args.prices) {
        const item =
          (p.id != null ? byId.get(p.id) : undefined) ??
          (p.name ? byKey.get(normaliseName(p.name)) : undefined);
        if (!item) continue;
        const detail =
          p.product != null
            ? p.pack
              ? `${p.product} · ${p.pack}`
              : p.product
            : item.detail;
        statements.push(
          db
            .update(schema.shoppingItems)
            .set({
              pricePence: p.pricePence,
              detail,
              pantry: p.pantry != null ? (p.pantry ? 1 : 0) : item.pantry,
              priceCheckedAt: new Date(),
              priceCheckRequestedAt: null,
            })
            .where(eq(schema.shoppingItems.id, item.id)),
        );
        updated++;
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      if (updated > 0) {
        await settleWeekTotal(ctx);
        ctx.invalidateQueries();
      }
      return { updated };
    },
  }),

  restoreWeekTotal: defineAction({
    description: "One-off repair for the finished-shop bug that wiped the banner's week total: when the shopping list is empty and the stored week dinner-cost total is missing or £0, restores it from the most recent finished shop — its estimated total is the sum of the ASDA prices of the items that were on the list — after checking the shop's item snapshot sums to the same figure, and clears any leftover price-refresh snapshot keys. Changes nothing when the list is non-empty, a non-zero total is already stored, or no finished shop checks out.",
    request: z.object({}),
    response: z.object({
      restored: z.boolean(),
      weekTotalPence: z.number(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const items = await db.select().from(schema.shoppingItems);
      const metaRows = await db.select().from(schema.meta);
      const stored =
        metaRows.find((m) => m.key === "week_total_pence")?.value ?? null;
      const parsedStored = stored != null ? Number.parseInt(stored, 10) : NaN;
      const currentTotal = Number.isNaN(parsedStored) ? 0 : parsedStored;
      if (items.length > 0 || currentTotal > 0) {
        return { restored: false, weekTotalPence: currentTotal };
      }
      const shopRows = await db
        .select()
        .from(schema.shops)
        .orderBy(desc(schema.shops.finishedAt), desc(schema.shops.id));
      const latest = shopRows[0];
      if (!latest || latest.estimatedPence <= 0) {
        return { restored: false, weekTotalPence: 0 };
      }
      // Only restore a figure the shop's own item snapshot backs up:
      // the snapshot's priced lines must sum to the shop's estimated
      // total, so the restored week total is the app's own record of
      // what the list came to, never a guess.
      const snapshot = await db
        .select()
        .from(schema.shopItems)
        .where(eq(schema.shopItems.shopId, latest.id));
      const snapshotTotal = snapshot.reduce(
        (sum, i) => sum + (i.pricePence ?? 0),
        0,
      );
      if (snapshot.length === 0 || snapshotTotal !== latest.estimatedPence) {
        return { restored: false, weekTotalPence: 0 };
      }
      const statements: BatchItem<"sqlite">[] = [
        db
          .insert(schema.meta)
          .values({
            key: "week_total_pence",
            value: String(latest.estimatedPence),
          })
          .onConflictDoUpdate({
            target: schema.meta.key,
            set: { value: String(latest.estimatedPence) },
          }),
        db.delete(schema.meta).where(eq(schema.meta.key, "week_cost_pence")),
        db.delete(schema.meta).where(eq(schema.meta.key, "week_cost_at")),
        db.delete(schema.meta).where(eq(schema.meta.key, "week_cost_ids")),
      ];
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { restored: true, weekTotalPence: latest.estimatedPence };
    },
  }),

  requestPriceCheck: defineAction({
    description: "Flags one shopping list item for a fresh ASDA price check and starts a background task that looks the item up at ASDA and writes the new price back via setItemPrices. The price lands shortly after, not instantly.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true), started: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; started: boolean }> {
      const db = ctx.db<typeof schema>();
      const item = (
        await db
          .select()
          .from(schema.shoppingItems)
          .where(eq(schema.shoppingItems.id, args.id))
      )[0];
      if (!item) throw new Error("requestPriceCheck: item not found");
      if (item.priceCheckRequestedAt != null) return { ok: true, started: false };
      await db
        .update(schema.shoppingItems)
        .set({ priceCheckRequestedAt: new Date() })
        .where(eq(schema.shoppingItems.id, args.id));
      const detail = item.detail ? ` Current listing on the list: ${item.detail}.` : "";
      const dish = item.forDish ? ` It is for: ${item.forDish}.` : "";
      const result = await ctx.agent.spawnTask(
        `Josh tapped the price-refresh button in his Cookbook app for one shopping list item and wants its current ASDA price. Item: "${item.name}".${detail}${dish} Find this item on ASDA's website (asda.com / groceries.asda.com) and note its current price, the exact product name and the pack size. Then save it to the Cookbook by calling the setItemPrices action with one entry: id ${item.id}, the price in pence, the product name, the pack size, and whether it is a pantry staple. Only use a price you actually saw on ASDA's site — if you cannot find the item or cannot confirm a price, do not change anything and just report that. Do not message Josh about this unless the check fails completely.`,
        { expectsAction: "setItemPrices", dedupeKey: `price-check-item-${item.id}` },
      );
      ctx.invalidateQueries();
      return { ok: true, started: result.ok };
    },
  }),

  untickAll: defineAction({
    description: "Unticks every shopping list item and clears every recorded already-have amount, e.g. at the start of a new shop.",
    request: z.object({}),
    response: okResponse,
    async handler(ctx): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      await db.update(schema.shoppingItems).set({ ticked: 0, haveQty: 0 });
      ctx.invalidateQueries();
      return OK;
    },
  }),

  finishShop: defineAction({
    description: "Finishes a shop: records it in the shop history — the estimated total being the sum of the stored ASDA prices of the items currently ticked off, against the amount Josh says he actually paid (paidPence) — snapshots the ticked items into the shop's item list, attaches any receipt uploaded for this shop (rematching its lines against the snapshot), then deletes every ticked item from the shopping list. Unticked and partly ticked items stay. Fails when nothing is ticked.",
    request: z.object({
      paidPence: z.number().int().min(0).max(100000),
    }),
    response: z.object({
      estimatedPence: z.number(),
      paidPence: z.number(),
      itemCount: z.number(),
      pricedCount: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const ticked = await db
        .select()
        .from(schema.shoppingItems)
        .where(eq(schema.shoppingItems.ticked, 1));
      if (ticked.length === 0)
        throw new Error("Nothing is ticked off yet, so there is no shop to finish.");
      const estimatedPence = ticked.reduce(
        (sum, i) => sum + (i.pricePence ?? 0),
        0,
      );
      const pricedCount = ticked.filter((i) => i.pricePence != null).length;
      // The ticked items are the ones he bought: each goes down as now
      // in the cupboard (see noteBought for the bought-again inference).
      for (const row of ticked) await noteBought(ctx, row);
      const inserted = await db
        .insert(schema.shops)
        .values({
          estimatedPence,
          paidPence: args.paidPence,
          itemCount: ticked.length,
          pricedCount,
        })
        .returning({ id: schema.shops.id });
      const shopRow = inserted[0];
      if (!shopRow) throw new Error("finishShop: shop insert returned no rows");
      // Snapshot the items this shop consisted of, so the Shops page
      // can list what was bought and compare a receipt against the list
      // as it stood — the live lines are about to be deleted.
      const snapshotIds = new Map<number, number>();
      for (const row of ticked) {
        const snap = await db
          .insert(schema.shopItems)
          .values({
            shopId: shopRow.id,
            name: row.name,
            detail: row.detail,
            pricePence: row.pricePence,
          })
          .returning({ id: schema.shopItems.id });
        const snapRow = snap[0];
        if (snapRow) snapshotIds.set(row.id, snapRow.id);
      }
      // A receipt uploaded for this shop attaches to it now. Its lines
      // were matched against the live list; re-match them against the
      // snapshot so the comparison keeps pointing at this shop's items.
      // Lines Josh matched by hand keep their match, translated to the
      // snapshot row for the same list item.
      const openReceipts = await db
        .select()
        .from(schema.receipts)
        .where(isNull(schema.receipts.shopId));
      for (const receipt of openReceipts) {
        const lines = await db
          .select()
          .from(schema.receiptLines)
          .where(eq(schema.receiptLines.receiptId, receipt.id))
          .orderBy(asc(schema.receiptLines.id));
        const auto = matchReceiptLines(
          lines.map((l) => ({ name: l.name, pricePence: l.pricePence })),
          ticked.map((row) => ({
            id: snapshotIds.get(row.id) ?? row.id,
            name: row.name,
            detail: row.detail,
            pricePence: row.pricePence,
          })),
        );
        const statements: BatchItem<"sqlite">[] = [
          db
            .update(schema.receipts)
            .set({ shopId: shopRow.id })
            .where(eq(schema.receipts.id, receipt.id)),
          ...lines.map((line, idx) => {
            const manual =
              line.matchedItemId != null
                ? snapshotIds.get(line.matchedItemId)
                : undefined;
            return db
              .update(schema.receiptLines)
              .set({ matchedItemId: manual ?? auto.get(idx) ?? null })
              .where(eq(schema.receiptLines.id, line.id));
          }),
        ];
        const [first, ...rest] = statements;
        if (first) await db.batch([first, ...rest]);
      }
      await db
        .delete(schema.shoppingItems)
        .where(eq(schema.shoppingItems.ticked, 1));
      ctx.invalidateQueries();
      return {
        estimatedPence,
        paidPence: args.paidPence,
        itemCount: ticked.length,
        pricedCount,
      };
    },
  }),

  uploadReceipt: defineAction({
    description: "Reads a receipt photo (JPEG or PNG) with vision inference and stores its lines as a receipt: with shopId null it becomes the receipt of the shop still in progress, matched against the ticked items of the live shopping list (only a ticked item counts as bought — Josh only ticks something off if he got it); with a shopId it attaches to that finished shop, matched against the shop's item snapshot. Replaces any receipt already stored for the same target. Nothing on the shopping list is changed — no ticks, no deletions.",
    request: z.object({
      dataBase64: z.string().min(1).max(12000000),
      mimeType: z.string().max(100),
      shopId: z.number().int().positive().nullable().default(null),
    }),
    response: z.object({
      linesRead: z.number(),
      matched: z.number(),
      notOnList: z.number(),
      notBought: z.number(),
    }),
    async handler(ctx, args) {
      if (args.mimeType !== "image/jpeg" && args.mimeType !== "image/png")
        throw new Error("Receipt photos need to be a JPEG or PNG image.");
      const db = ctx.db<typeof schema>();
      let listSide: ListSideItem[];
      if (args.shopId != null) {
        const shop = (
          await db
            .select()
            .from(schema.shops)
            .where(eq(schema.shops.id, args.shopId))
        )[0];
        if (!shop) throw new Error("That shop is no longer in the history.");
        listSide = await db
          .select()
          .from(schema.shopItems)
          .where(eq(schema.shopItems.shopId, args.shopId));
      } else {
        // The shop still in progress: only ticked items count as
        // bought, so only they are offered to the matcher. A receipt
        // line that merely resembles an unticked item stays unmatched
        // rather than marking that item bought.
        listSide = (await db.select().from(schema.shoppingItems))
          .filter((i) => i.ticked === 1)
          .map((i) => ({
            id: i.id,
            name: i.name,
            detail: i.detail,
            pricePence: i.pricePence,
            ticked: true,
          }));
      }
      const extracted = await ctx.inference.complete(
        "This is a photo of a supermarket receipt (ASDA, in the UK). Read every item line on it. For each line give the item name exactly as printed, the quantity bought (1 unless the line shows a quantity such as '2 x'), and the total price charged for that line in pence (£1.85 is 185). Skip discount, savings, coupon, VAT, loyalty-points, subtotal, payment and change lines — only actual items bought. Also give the shop's name if it is printed, and the final total paid in pence; if the total cannot be read, return null for it. If part of a line is hard to read, give your best reading of it rather than skipping the line.",
        {
          images: [
            { dataBase64: args.dataBase64, mimeType: args.mimeType },
          ],
          schema: z.object({
            shopName: z.string(),
            totalPence: z.number().int().nullable(),
            lines: z
              .array(
                z.object({
                  name: z.string(),
                  qty: z.number(),
                  pricePence: z.number().int(),
                }),
              )
              .max(200),
          }),
        },
      );
      if (extracted.lines.length === 0)
        throw new Error(
          "No items could be read from that photo — try a flatter, clearer shot of the whole receipt.",
        );
      const matches = matchReceiptLines(
        extracted.lines.map((l) => ({
          name: l.name,
          pricePence: l.pricePence,
        })),
        listSide,
      );
      // Keep the photo itself so Josh can look back at the receipt.
      let imageKey = "";
      try {
        imageKey = `receipts/${Date.now()}-${Math.random()
          .toString(36)
          .slice(2, 8)}${args.mimeType === "image/png" ? ".png" : ".jpg"}`;
        await ctx.blobs.put(imageKey, base64ToBytes(args.dataBase64), {
          contentType: args.mimeType,
        });
      } catch {
        imageKey = "";
      }
      // One receipt per target: uploading again replaces the old read.
      const existing =
        args.shopId != null
          ? await db
              .select()
              .from(schema.receipts)
              .where(eq(schema.receipts.shopId, args.shopId))
          : await db
              .select()
              .from(schema.receipts)
              .where(isNull(schema.receipts.shopId));
      for (const old of existing) {
        await db
          .delete(schema.receiptLines)
          .where(eq(schema.receiptLines.receiptId, old.id));
        await db.delete(schema.receipts).where(eq(schema.receipts.id, old.id));
      }
      const inserted = await db
        .insert(schema.receipts)
        .values({
          shopId: args.shopId,
          shopName: extracted.shopName.trim().slice(0, 120),
          imageKey,
          totalPence: extracted.totalPence,
        })
        .returning({ id: schema.receipts.id });
      const receiptRow = inserted[0];
      if (!receiptRow)
        throw new Error("uploadReceipt: receipt insert returned no rows");
      const statements: BatchItem<"sqlite">[] = extracted.lines.map(
        (line, idx) =>
          db.insert(schema.receiptLines).values({
            receiptId: receiptRow.id,
            name: line.name.trim().slice(0, 200) || "Item",
            qty: line.qty > 0 ? line.qty : 1,
            pricePence: line.pricePence,
            matchedItemId: matches.get(idx) ?? null,
          }),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      const matchedItemIds = new Set(matches.values());
      ctx.invalidateQueries();
      return {
        linesRead: extracted.lines.length,
        matched: matches.size,
        notOnList: extracted.lines.length - matches.size,
        notBought: listSide.filter((i) => !matchedItemIds.has(i.id)).length,
      };
    },
  }),

  setReceiptLineMatch: defineAction({
    description: "Sets (or clears, with itemId null) which list item a receipt line is matched against — Josh's correction of the automatic match. The item must be on the receipt's own list side (the live list for an open receipt, the shop's snapshot for a finished shop's). Several lines may match the same item: two lines for one item are two packs bought, not a duplicate.",
    request: z.object({
      lineId: z.number().int().positive(),
      itemId: z.number().int().positive().nullable(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const line = (
        await db
          .select()
          .from(schema.receiptLines)
          .where(eq(schema.receiptLines.id, args.lineId))
      )[0];
      if (!line) throw new Error("That receipt line no longer exists.");
      const receipt = (
        await db
          .select()
          .from(schema.receipts)
          .where(eq(schema.receipts.id, line.receiptId))
      )[0];
      if (!receipt) throw new Error("That receipt no longer exists.");
      if (args.itemId != null) {
        const side =
          receipt.shopId != null
            ? await db
                .select()
                .from(schema.shopItems)
                .where(eq(schema.shopItems.shopId, receipt.shopId))
            : await db.select().from(schema.shoppingItems);
        if (!side.some((i) => i.id === args.itemId))
          throw new Error("That item isn't on this receipt's list.");
        // No one-to-one rule to enforce: another line already matched
        // to this item is a second pack of it and keeps its match.
      }
      await db
        .update(schema.receiptLines)
        .set({ matchedItemId: args.itemId })
        .where(eq(schema.receiptLines.id, line.id));
      ctx.invalidateQueries();
      return OK;
    },
  }),

  rematchReceipt: defineAction({
    description: "Re-runs the automatic receipt matching for one stored receipt, overwriting every line's match with the current best fit: against the shop's item snapshot for a finished shop's receipt, or against the ticked items of the live shopping list for the receipt of the shop still in progress (an unticked item never counts as bought). Only the lines' matches change — shop totals, the shopping list, recipes, cupboard and stored prices are untouched.",
    request: z.object({ receiptId: z.number().int().positive() }),
    response: z.object({
      matched: z.number(),
      notOnList: z.number(),
      notBought: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const receipt = (
        await db
          .select()
          .from(schema.receipts)
          .where(eq(schema.receipts.id, args.receiptId))
      )[0];
      if (!receipt) throw new Error("That receipt no longer exists.");
      const lines = await db
        .select()
        .from(schema.receiptLines)
        .where(eq(schema.receiptLines.receiptId, receipt.id))
        .orderBy(asc(schema.receiptLines.id));
      let side: ReceiptItemInput[];
      if (receipt.shopId != null) {
        side = await db
          .select()
          .from(schema.shopItems)
          .where(eq(schema.shopItems.shopId, receipt.shopId));
      } else {
        side = (await db.select().from(schema.shoppingItems)).filter(
          (i) => i.ticked === 1,
        );
      }
      const matches = matchReceiptLines(
        lines.map((l) => ({ name: l.name, pricePence: l.pricePence })),
        side,
      );
      const statements: BatchItem<"sqlite">[] = lines.map((line, idx) =>
        db
          .update(schema.receiptLines)
          .set({ matchedItemId: matches.get(idx) ?? null })
          .where(eq(schema.receiptLines.id, line.id)),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      const matchedItemIds = new Set(matches.values());
      return {
        matched: matches.size,
        notOnList: lines.length - matches.size,
        notBought: side.filter((i) => !matchedItemIds.has(i.id)).length,
      };
    },
  }),

  removeReceipt: defineAction({
    description: "Removes a stored receipt and its lines (the shop itself and the shopping list are untouched).",
    request: z.object({ receiptId: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.receiptLines)
        .where(eq(schema.receiptLines.receiptId, args.receiptId));
      await db
        .delete(schema.receipts)
        .where(eq(schema.receipts.id, args.receiptId));
      ctx.invalidateQueries();
      return OK;
    },
  }),

  setLastAte: defineAction({
    description: "Sets (or clears, with null) the last-ate date of a recipe, matched by recipe id or exact title. A future date is refused: last-ate is only ever set by Josh himself — tapping 'I ate this' (stamps today) or picking a past date for a day he missed — never pre-filled from a plan, because the plan can change on the day.",
    request: z.object({
      recipeId: z.number().int().positive().nullable().default(null),
      title: z.string().trim().max(200).nullable().default(null),
      date: z.string().regex(dateRe).nullable(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      let id = args.recipeId;
      if (id == null && args.title) {
        const rows = await db.select().from(schema.recipes);
        id = rows.find((r) => r.title.toLowerCase() === args.title!.toLowerCase())?.id ?? null;
      }
      if (id == null) throw new Error("setLastAte: recipe not found");
      if (args.date != null && isFutureDate(args.date))
        throw new Error(
          "setLastAte: last-ate date can't be in the future — it is only set once a meal has actually been eaten",
        );
      await db
        .update(schema.recipes)
        .set({ lastAte: args.date })
        .where(eq(schema.recipes.id, id));
      ctx.invalidateQueries();
      return OK;
    },
  }),

  clearPrefilledLastAte: defineAction({
    description: "One-off repair for the week-of-30-Nov-2026 plan, whose meals had their planned dates pre-filled as last-ate dates before anyone had eaten them: clears the stored last-ate date on those five planned meals (Meatball Subs 1 Dec, Creamy Express Pasta 2 Dec, Macro-Friendly Cheesesteak Burritos 3 Dec, Pork stroganoff 5 Dec, Chorizo & mozzarella gnocchi bake 6 Dec) where the stored date is still that planned date, and clears any other recipe whose last-ate date is in the future. Genuine past last-ate dates are untouched. Idempotent.",
    request: z.object({}),
    response: z.object({ cleared: z.number() }),
    async handler(ctx, _args): Promise<{ cleared: number }> {
      const db = ctx.db<typeof schema>();
      // The five planned meals and the dates the 28 Nov meal-planning
      // flow pre-filled for them. Matched on a title fragment plus the
      // exact planned date, so a date Josh later logs himself by
      // tapping "I ate this" on one of these recipes is never cleared.
      const planned: Array<[string, string]> = [
        ["meatball subs", "2026-12-01"],
        ["creamy express pasta", "2026-12-02"],
        ["cheesesteak burritos", "2026-12-03"],
        ["stroganoff", "2026-12-05"],
        ["gnocchi bake", "2026-12-06"],
      ];
      const today = todayLondon();
      const rows = await db.select().from(schema.recipes);
      const toClear = rows.filter(
        (r) =>
          r.lastAte != null &&
          (r.lastAte > today ||
            planned.some(
              ([fragment, date]) =>
                r.title.toLowerCase().includes(fragment) &&
                r.lastAte === date,
            )),
      );
      if (toClear.length === 0) return { cleared: 0 };
      const statements: BatchItem<"sqlite">[] = toClear.map((r) =>
        db
          .update(schema.recipes)
          .set({ lastAte: null })
          .where(eq(schema.recipes.id, r.id)),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { cleared: toClear.length };
    },
  }),

  setRecipeRating: defineAction({
    description: "Records Josh's verdict on a recipe: 'liked', 'disliked', or '' to clear the rating. Disliked recipes are only rarely suggested again — the tonight picker weights them right down and meal planning should avoid them.",
    request: z.object({
      recipeId: z.number().int().positive(),
      rating: z.enum(["liked", "disliked", ""]),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({ id: schema.recipes.id })
        .from(schema.recipes)
        .where(eq(schema.recipes.id, args.recipeId));
      if (rows.length === 0) throw new Error("setRecipeRating: recipe not found");
      await db
        .update(schema.recipes)
        .set({ rating: args.rating })
        .where(eq(schema.recipes.id, args.recipeId));
      ctx.invalidateQueries();
      return OK;
    },
  }),

  addToWeek: defineAction({
    description: "Adds a recipe to this week's food plan on a given day, rebuilds the shopping list from the week's ingredients, and regenerates the week's dinner-cost total for the changed plan (it re-settles as the new meal's prices land).",
    request: z.object({
      recipeId: z.number().int().positive(),
      day: z.string().trim().max(20).default(""),
      date: z.string().regex(dateRe).nullable().default(null),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const recipe = (await db.select().from(schema.recipes).where(eq(schema.recipes.id, args.recipeId)))[0];
      if (!recipe) throw new Error("addToWeek: recipe not found");
      const existing = await db.select({ id: schema.weekMeals.id }).from(schema.weekMeals);
      await db.insert(schema.weekMeals).values({
        recipeId: recipe.id,
        title: recipe.title,
        day: args.day,
        date: args.date,
        sortOrder: existing.length,
      });
      await rebuildShoppingFromWeek(ctx);
      await regenerateWeekTotal(ctx);
      ctx.invalidateQueries();
      return OK;
    },
  }),

  removeFromWeek: defineAction({
    description: "Removes one meal from this week's food plan, rebuilds the shopping list, and regenerates the week's dinner-cost total for the changed plan.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.weekMeals).where(eq(schema.weekMeals.id, args.id));
      await rebuildShoppingFromWeek(ctx);
      await regenerateWeekTotal(ctx);
      ctx.invalidateQueries();
      return OK;
    },
  }),

  setWeekPlan: defineAction({
    description: "Replaces this week's food plan wholesale (used by the Sunday meal-planning check-in), sets the week_of label, rebuilds the shopping list from the planned dishes' ingredients, and generates the new week's dinner-cost total — the old week's figure is cleared and the new one is generated from the rebuilt list, then re-settles as the new week's ASDA prices land.",
    request: z.object({
      weekOf: z.string().regex(dateRe),
      meals: z
        .array(
          z.object({
            title: z.string().trim().min(1).max(200),
            day: z.string().trim().max(20).default(""),
            date: z.string().regex(dateRe).nullable().default(null),
          }),
        )
        .max(21),
    }),
    response: z.object({ meals: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const recipeRows = await db.select().from(schema.recipes);
      const byTitle = new Map(recipeRows.map((r) => [r.title.toLowerCase(), r.id]));
      const statements: BatchItem<"sqlite">[] = [
        db.delete(schema.weekMeals),
        db
          .insert(schema.meta)
          .values({ key: "week_of", value: args.weekOf })
          .onConflictDoUpdate({ target: schema.meta.key, set: { value: args.weekOf } }),
        // A wholesale new plan starts a new week's costing: clear the
        // stored dinner-cost total, so last week's figure can't carry
        // over while the new list is built. regenerateWeekTotal below
        // then generates the new week's total from the rebuilt list
        // (the rebuild preserves prices for lines that carry over).
        db.delete(schema.meta).where(eq(schema.meta.key, "week_total_pence")),
        ...args.meals.map((m, i) =>
          db.insert(schema.weekMeals).values({
            recipeId: byTitle.get(m.title.toLowerCase()) ?? null,
            title: m.title,
            day: m.day,
            date: m.date,
            sortOrder: i,
          }),
        ),
      ];
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      await rebuildShoppingFromWeek(ctx);
      await regenerateWeekTotal(ctx);
      ctx.invalidateQueries();
      return { meals: args.meals.length };
    },
  }),

  addRecipe: defineAction({
    description: "Adds a new recipe (from a newly saved post or a meal Josh names). Dedupes on title + source URL: an existing match is returned unchanged. A future lastAte is dropped rather than stored — last-ate is only ever set when Josh taps 'I ate this' after actually eating the meal, never pre-filled from a plan.",
    request: z.object({
      title: z.string().trim().min(1).max(200),
      category: z.string().trim().min(1).max(60).default("Other"),
      ingredients: z.array(z.string().max(500)).max(100).default([]),
      method: z.array(z.string().max(4000)).max(100).default([]),
      sourceName: z.string().trim().max(200).default(""),
      sourceUrl: z.string().trim().max(1000).default(""),
      platform: z.string().trim().max(40).default(""),
      savedAt: z.string().trim().max(40).default(""),
      lastAte: z.string().regex(dateRe).nullable().default(null),
      notes: z.string().max(4000).default(""),
    }),
    response: z.object({ id: z.number(), created: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.recipes);
      const dupe = rows.find(
        (r) =>
          r.title.toLowerCase() === args.title.toLowerCase() &&
          r.sourceUrl.toLowerCase() === args.sourceUrl.toLowerCase(),
      );
      if (dupe) return { id: dupe.id, created: false };
      const result = await db
        .insert(schema.recipes)
        .values({
          title: args.title,
          category: args.category,
          ingredients: JSON.stringify(args.ingredients),
          method: JSON.stringify(args.method),
          sourceName: args.sourceName,
          sourceUrl: args.sourceUrl,
          platform: args.platform,
          savedAt: args.savedAt,
          lastAte: pastOrNull(args.lastAte),
          notes: args.notes,
        })
        .returning({ id: schema.recipes.id });
      const inserted = result[0];
      if (!inserted) throw new Error("addRecipe: insert returned no rows");
      ctx.invalidateQueries();
      return { id: inserted.id, created: true };
    },
  }),

  updateRecipe: defineAction({
    description: "Updates one existing recipe in place, by recipe id, changing only the fields provided — ingredients, method, notes, and optionally title, category, source name, source URL, platform, or saved date. Leaves the recipe's last-ate date, rating and everything else untouched, and never touches the week plan, the shopping list, prices, or the cupboard. For completing or correcting individual recipes one at a time; do not use seedCookbook for that.",
    request: z.object({
      id: z.number().int().positive(),
      ingredients: z.array(z.string().max(500)).max(100).optional(),
      method: z.array(z.string().max(4000)).max(100).optional(),
      notes: z.string().max(4000).optional(),
      title: z.string().trim().min(1).max(200).optional(),
      category: z.string().trim().min(1).max(60).optional(),
      sourceName: z.string().trim().max(200).optional(),
      sourceUrl: z.string().trim().max(1000).optional(),
      platform: z.string().trim().max(40).optional(),
      savedAt: z.string().trim().max(40).optional(),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({ id: schema.recipes.id })
        .from(schema.recipes)
        .where(eq(schema.recipes.id, args.id));
      if (rows.length === 0) throw new Error("updateRecipe: recipe not found");
      const set: {
        ingredients?: string;
        method?: string;
        notes?: string;
        title?: string;
        category?: string;
        sourceName?: string;
        sourceUrl?: string;
        platform?: string;
        savedAt?: string;
      } = {};
      if (args.ingredients !== undefined)
        set.ingredients = JSON.stringify(args.ingredients);
      if (args.method !== undefined) set.method = JSON.stringify(args.method);
      if (args.notes !== undefined) set.notes = args.notes;
      if (args.title !== undefined) set.title = args.title;
      if (args.category !== undefined) set.category = args.category;
      if (args.sourceName !== undefined) set.sourceName = args.sourceName;
      if (args.sourceUrl !== undefined) set.sourceUrl = args.sourceUrl;
      if (args.platform !== undefined) set.platform = args.platform;
      if (args.savedAt !== undefined) set.savedAt = args.savedAt;
      if (Object.keys(set).length > 0) {
        await db
          .update(schema.recipes)
          .set(set)
          .where(eq(schema.recipes.id, args.id));
        ctx.invalidateQueries();
      }
      return { id: args.id };
    },
  }),
} satisfies ActionsModule;
