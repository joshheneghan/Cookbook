import { useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim, fileToBase64 } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { thumbFor } from "./images";

const FIELDS = actionFields<typeof Actions>();

type Cookbook = ApiResponse<typeof api, "getCookbook">;
type Recipe = Cookbook["recipes"][number];
type ShoppingItem = Cookbook["shoppingItems"][number];
type Shop = Cookbook["shops"][number];
type ReceiptData = NonNullable<Cookbook["openReceipt"]>;
type ReceiptLine = ReceiptData["lines"][number];
type CupboardEntry = Cookbook["cupboard"][number];

const CATEGORIES = [
  "All",
  "Pasta & noodles",
  "Pizza, bread & snacks",
  "Chicken & mains",
  "Beef & lamb",
  "Fish & seafood",
  "Salads & bowls",
  "Snacks & sides",
  "Desserts & baking",
  "Baking & desserts",
  "Soup",
  "Soups & stews",
  "Other",
] as const;

type SortKey =
  | "az"
  | "za"
  | "recent"
  | "oldest"
  | "least-eaten"
  | "most-eaten"
  | "liked-first";

type Rating = "" | "liked" | "disliked";

// The cookbook's pages. Home is the landing screen; the others are the
// sections Josh asked for, in his order — Shops sits with the shopping
// list, since it holds the shop history and the receipt comparisons.
// Every page carries the same navigation bar, so any page is reachable
// from any other. `label` is the short form the nav bar shows; `full`
// is the page's own name, used for the home-screen menu and the nav
// buttons' accessible names.
type Page = "home" | "week" | "shopping" | "shops" | "cupboard" | "recipes";

const PAGES: { key: Page; label: string; full: string }[] = [
  { key: "home", label: "Home", full: "Home" },
  { key: "week", label: "This week", full: "What we're eating this week" },
  { key: "shopping", label: "Shopping list", full: "Shopping list" },
  { key: "shops", label: "Shops", full: "Shops" },
  { key: "cupboard", label: "Cupboard", full: "Your cupboard" },
  { key: "recipes", label: "Recipes", full: "Recipes" },
];

function fmtDate(iso: string | null): string {
  if (!iso) return "Not logged yet";
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function fmtShort(iso: string): string {
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

function fmtDateTime(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

function fmtDay(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

// How a cupboard belief arose, in plain words — the entries are guesses
// from Josh's own actions, so each one shows its basis.
function cupboardBasis(source: string): string {
  switch (source) {
    case "cupboard-remove":
      return "You removed it from the list as already in the cupboard";
    case "have-some":
      return "You said you already had some";
    case "ticked-off":
      return "Ticked off the shopping list";
    case "bought":
      return "Bought in a finished shop";
    case "manual":
      return "You set this";
    case "photos":
      return "Seen in your cupboard photos on 29 November 2026";
    default:
      return "Noted";
  }
}

function cupboardHintText(hint: { source: string; updatedAt: string }): string {
  const day = fmtDay(hint.updatedAt);
  switch (hint.source) {
    case "bought":
      return `You bought this on ${day} — you may still have some in the cupboard.`;
    case "cupboard-remove":
      return `You marked this as in the cupboard on ${day}.`;
    case "have-some":
      return `You said on ${day} that you already had some of this — it may still be in the cupboard.`;
    case "manual":
      return `You marked this as in the cupboard on ${day}.`;
    case "photos":
      return `Seen in your cupboard photos on ${day} — you may still have some in the cupboard.`;
    default:
      return `You ticked this off on ${day} — taken as already in the cupboard.`;
  }
}

function todayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function money(pence: number): string {
  return `£${(pence / 100).toFixed(2)}`;
}

// Mirrors the server's quantity formatting: whole numbers plain,
// common fractions as glyphs, spoons back in tbsp when they divide by 3.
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

function qtyLabel(qty: number, unit: string): string {
  const q = fmtQty(qty);
  if (!unit) return q;
  if (unit === "tsp") {
    const tbsp = qty / 3;
    if (Math.abs(tbsp - Math.round(tbsp)) < 1e-9)
      return `${fmtQty(Math.round(tbsp))} tbsp`;
    return `${q} tsp`;
  }
  if (unit === "g" || unit === "ml" || unit === "cm") return `${q} ${unit}`;
  return `${q} ${qty === 1 ? unit : `${unit}s`}`;
}

// The share of a line's price still to buy — mirrors the server: a
// partly ticked counted line costs the fraction of it still to buy.
function remainingPence(item: ShoppingItem): number {
  if (item.pricePence == null) return 0;
  if (item.ticked) return 0;
  if (item.qty != null && item.qty > 0 && item.haveQty > 0) {
    const fraction = Math.min(item.haveQty, item.qty) / item.qty;
    return Math.round(item.pricePence * (1 - fraction));
  }
  return item.pricePence;
}

function isPartial(item: ShoppingItem): boolean {
  return (
    !item.ticked &&
    item.qty != null &&
    item.haveQty > 0 &&
    item.remainingQty != null &&
    item.remainingQty > 0
  );
}

// Shopping list groups, in the order you'd walk a supermarket. Items are
// sorted into a group by keyword matching on the ingredient name and the
// ASDA product title — unless Josh has set the item's category himself in
// its Edit form, in which case that stored choice wins. Keyword grouping
// itself is display-only — prices and ticks are untouched. Earlier
// groups win, so "chicken stock" lands in Store cupboard (stock) rather
// than Meat & fish, "chopped tomatoes" (tinned) in Store cupboard rather
// than Fruit & veg, and anything frozen in Frozen.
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

type ShopGroup = (typeof SHOP_GROUPS)[number];

const GROUP_KEYWORDS: [ShopGroup, string[]][] = [
  [
    "Frozen",
    ["frozen", "ice cream", "ice lolly", "ice lollies", "fish fingers"],
  ],
  [
    "Store cupboard",
    [
      "chopped tomatoes", "tinned", "passata", "tomato puree",
      "tomato purée", "tomato paste", "stock", "olive oil", "vegetable oil",
      "sunflower oil", "rapeseed oil", "sesame oil", "oil", "pasta",
      "spaghetti", "penne", "fusilli", "macaroni", "tagliatelle", "rice",
      "noodles", "flour", "cornflour", "sugar", "black pepper",
      "peppercorns", "paprika", "cumin", "turmeric", "cinnamon", "nutmeg",
      "curry powder", "curry paste", "chilli powder", "chilli flakes",
      "garam masala", "mixed herbs", "oregano", "bay leaves", "vinegar",
      "soy sauce", "worcestershire sauce", "hot sauce", "sriracha",
      "pesto", "honey", "mustard", "ketchup", "lentils", "chickpeas",
      "kidney beans", "baked beans", "cannellini beans", "butter beans",
      "coconut milk", "coconut cream", "peanut butter", "breadcrumbs",
      "couscous", "quinoa", "oats", "jam", "marmalade", "bicarbonate",
      "baking powder", "cocoa", "chocolate", "salt", "gravy granules",
      "stuffing mix", "gnocchi", "garlic powder", "onion powder",
      "spices", "spice", "seasoning",
    ],
  ],
  [
    "Drinks",
    [
      "juice", "wine", "beer", "lager", "ale", "cider", "cola", "lemonade",
      "fruit squash", "cordial", "coffee", "tea bags", "herbal tea",
      "tonic water", "sparkling water", "gin", "vodka", "whisky", "prosecco",
    ],
  ],
  [
    "Bakery",
    [
      "bread", "rolls", "roll", "buns", "bun", "baguette", "pitta", "naan",
      "wraps", "wrap", "tortillas", "tortilla", "brioche", "croissant",
      "crumpets", "crumpet", "muffins", "muffin", "pizza base",
      "pizza dough", "dough", "pastry", "ciabatta", "focaccia", "sourdough",
      "bagels", "bagel", "flatbreads", "flatbread", "sub rolls",
    ],
  ],
  [
    "Dairy & eggs",
    [
      "milk", "cheese", "mozzarella", "cheddar", "parmesan", "cream",
      "creme fraiche", "yoghurt", "yogurt", "butter", "eggs", "egg",
      "mascarpone", "ricotta", "halloumi", "feta", "gruyere", "brie",
      "camembert", "custard", "mayonnaise", "sour cream", "fromage frais",
      "creme caramel",
    ],
  ],
  [
    "Meat & fish",
    [
      "chicken", "beef", "pork", "lamb", "mince", "sausages", "sausage",
      "bacon", "ham", "gammon", "chorizo", "salami", "pepperoni",
      "prosciutto", "pancetta", "meatballs", "meatball", "steak", "turkey",
      "duck", "salmon", "cod", "haddock", "tuna", "prawns", "prawn",
      "fish", "mackerel", "sardines", "anchovies", "trout", "sea bass",
      "crab", "mussels", "squid", "hake", "plaice",
    ],
  ],
  [
    "Fruit & veg",
    [
      "onions", "onion", "spring onions", "garlic", "tomatoes", "tomato",
      "potatoes", "potato", "sweet potatoes", "carrots", "carrot",
      "peppers", "pepper", "courgettes", "courgette", "aubergines",
      "aubergine", "mushrooms", "mushroom", "spinach", "lettuce",
      "cucumber", "broccoli", "cauliflower", "leeks", "leek", "celery",
      "cabbage", "kale", "avocado", "lemons", "lemon", "limes", "lime",
      "oranges", "orange", "apples", "apple", "bananas", "banana",
      "grapes", "strawberries", "raspberries", "blueberries", "berries",
      "mango", "pineapple", "melon", "pears", "pear", "peaches", "plums",
      "ginger", "chillies", "chilli", "salad", "sweetcorn", "peas",
      "green beans", "butternut squash", "shallots", "shallot", "radishes",
      "beetroot", "parsnips", "parsnip", "swede", "asparagus", "fennel",
      "mangetout", "rocket", "watercress", "basil", "coriander", "parsley",
      "mint", "dill", "chives", "rosemary", "thyme", "sage", "tarragon",
      "fresh herbs", "herbs",
    ],
  ],
  [
    "Household",
    [
      "kitchen roll", "toilet roll", "bin bags", "bin liners",
      "washing up liquid", "dishwasher tablets", "bleach", "cleaning",
      "surface spray", "foil", "cling film", "baking paper", "parchment",
      "soap", "shampoo", "conditioner", "toothpaste", "deodorant",
      "batteries", "detergent", "fabric softener", "sponges", "hand wash",
      "shower gel", "nappies", "cat food", "dog food", "pet food",
    ],
  ],
];

function itemGroup(item: ShoppingItem): ShopGroup {
  // A category Josh set himself in the Edit form always wins; a blank
  // one falls through to the keyword matching below.
  if ((SHOP_GROUPS as readonly string[]).includes(item.category)) {
    return item.category as ShopGroup;
  }
  const hay = ` ${`${item.name} ${item.detail}`
    .toLowerCase()
    .replace(/[^a-zà-ÿ0-9]+/g, " ")} `;
  for (const [group, keywords] of GROUP_KEYWORDS) {
    for (const kw of keywords) {
      if (hay.includes(` ${kw} `)) return group;
    }
  }
  return "Everything else";
}

// Resolve a dish title to a recipe: exact title first, then the title as
// a whole word inside the recipe title ("Subs" finds "Meatball Subs").
function recipeForTitle(recipes: Recipe[], title: string): Recipe | undefined {
  const t = title.trim().toLowerCase();
  if (!t) return undefined;
  return (
    recipes.find((r) => r.title.toLowerCase() === t) ??
    recipes.find((r) =>
      r.title
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .includes(t),
    )
  );
}

// A receipt price against the app's ASDA price for the same item, in
// words: "5p more than the app price", "spot on"…
function diffLabel(diffPence: number): string {
  if (diffPence === 0) return "same as the app price";
  return diffPence > 0
    ? `${money(diffPence)} more than the app price`
    : `${money(-diffPence)} less than the app price`;
}

// An actual spend against a shop's estimate, in words: "£5.12 over
// the estimate", "spot on"…
function estimateDiffLabel(diffPence: number): string {
  if (diffPence === 0) return "spot on";
  return diffPence > 0
    ? `${money(diffPence)} over the estimate`
    : `${money(-diffPence)} under the estimate`;
}

// The list-only totals of one receipt: what its lines matched to
// list items came to, and what the extras (bought but not on the
// list) came to. Derived from the lines as displayed, so correcting
// a match moves the figures — nothing stored changes.
function receiptListOnlyTotals(receipt: ReceiptData): {
  matchedTotalPence: number;
  extrasTotalPence: number;
} {
  let matchedTotalPence = 0;
  let extrasTotalPence = 0;
  for (const l of receipt.lines) {
    if (l.matchedItemId != null) matchedTotalPence += l.pricePence;
    else extrasTotalPence += l.pricePence;
  }
  return { matchedTotalPence, extrasTotalPence };
}

// What Josh paid for one shop's list items only: the total he paid
// with the receipt's extras taken back off. Null when the shop has
// no receipt to take the extras from.
function listOnlyPaidPence(shop: Shop): number | null {
  if (!shop.receipt) return null;
  return (
    shop.paidPence - receiptListOnlyTotals(shop.receipt).extrasTotalPence
  );
}

// One receipt line with its match control. The select lists the
// receipt's own list side; choosing an item (re)matches the line to
// it, choosing "Not on the list" unmatches it.
function ReceiptLineRow({
  line,
  listItems,
  onMatch,
  disabled,
}: {
  line: ReceiptLine;
  listItems: ReceiptData["listItems"];
  onMatch: (lineId: number, itemId: number | null) => void;
  disabled: boolean;
}) {
  return (
    <li className="py-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="min-w-0 font-medium">
          {line.name}
          {line.qty !== 1 && (
            <span className="text-[var(--dim)]"> × {fmtQty(line.qty)}</span>
          )}
        </p>
        <p className="font-medium">{money(line.pricePence)}</p>
      </div>
      {line.matchedName != null ? (
        <p className="mt-0.5 text-sm text-[var(--dim)]">
          On the list as “{line.matchedName}”
          {line.listPricePence != null && (
            <>
              {" "}
              · app price {money(line.listPricePence)}
              {line.priceDiffPence != null && (
                <span className="font-medium text-[var(--gold)]">
                  {" "}
                  · {diffLabel(line.priceDiffPence)}
                </span>
              )}
            </>
          )}
        </p>
      ) : (
        <p className="mt-0.5 text-sm text-[var(--dim)]">Not on the list</p>
      )}
      <label className="mt-1 flex items-center gap-2 text-sm text-[var(--dim)]">
        Matched to
        <select
          aria-label={`List item matched to ${line.name}`}
          value={line.matchedItemId != null ? String(line.matchedItemId) : ""}
          disabled={disabled}
          onChange={(e) =>
            onMatch(
              line.id,
              e.target.value === "" ? null : Number(e.target.value),
            )
          }
          className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-[var(--text)]"
        >
          <option value="">Not on the list</option>
          {listItems.map((i) => (
            <option key={i.id} value={String(i.id)}>
              {i.name}
              {i.detail ? ` — ${i.detail}` : ""}
            </option>
          ))}
        </select>
      </label>
    </li>
  );
}

// The line-by-line comparison of one receipt against its list: what
// was on the list and bought (with the price actually paid against
// the app's ASDA price), and what was bought that was never on the
// list.
function ReceiptComparison({
  receipt,
  onMatch,
  matchDisabled,
  onRematch,
  rematchDisabled,
  estimatedPence,
  paidPence,
}: {
  receipt: ReceiptData;
  onMatch: (lineId: number, itemId: number | null) => void;
  matchDisabled: boolean;
  onRematch: () => void;
  rematchDisabled: boolean;
  // A finished shop's estimate and paid total, when this receipt
  // belongs to one — they drive the list-only accuracy figures.
  estimatedPence?: number;
  paidPence?: number;
}) {
  const matched = receipt.lines.filter((l) => l.matchedItemId != null);
  const notOnList = receipt.lines.filter((l) => l.matchedItemId == null);
  const { matchedTotalPence, extrasTotalPence } =
    receiptListOnlyTotals(receipt);
  const listOnlyPaid =
    paidPence != null ? paidPence - extrasTotalPence : null;
  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-sm text-[var(--dim)]">
          {receipt.shopName ? `${receipt.shopName} · ` : ""}uploaded{" "}
          {fmtDateTime(receipt.uploadedAt)} · receipt total{" "}
          {money(receipt.totalPence ?? receipt.linesTotalPence)}
          {receipt.totalPence != null &&
            receipt.totalPence !== receipt.linesTotalPence &&
            ` (lines add up to ${money(receipt.linesTotalPence)})`}
        </p>
        {receipt.imageUrl && (
          <a
            href={receipt.imageUrl}
            target="_blank"
            rel="noreferrer"
            className="text-sm font-medium text-[var(--accent)] underline"
          >
            View the receipt photo
          </a>
        )}
      </div>
      <div className="mt-2">
        <button
          type="button"
          onClick={onRematch}
          disabled={rematchDisabled}
          className="rounded-full border border-[var(--border)] px-4 py-1.5 text-sm font-medium disabled:opacity-60"
        >
          {rematchDisabled ? "Re-running matching…" : "Re-run matching"}
        </button>
      </div>

      {estimatedPence != null && paidPence != null && listOnlyPaid != null && (
        <div className="mt-4 rounded-lg bg-[var(--surface-alt)] p-3">
          <h4 className="font-serif text-lg font-semibold">
            Estimate vs actual — list items only
          </h4>
          <ul className="mt-1 space-y-1 text-sm">
            <li className="flex flex-wrap items-baseline justify-between gap-2">
              <span>Estimated for the list</span>
              <span className="font-medium">{money(estimatedPence)}</span>
            </li>
            <li className="flex flex-wrap items-baseline justify-between gap-2">
              <span>
                List items on the receipt ({matched.length}{" "}
                {matched.length === 1 ? "line" : "lines"})
              </span>
              <span className="font-medium">
                {money(matchedTotalPence)} ·{" "}
                {estimateDiffLabel(matchedTotalPence - estimatedPence)}
              </span>
            </li>
            <li className="flex flex-wrap items-baseline justify-between gap-2">
              <span>Paid for list items (paid total, less the extras)</span>
              <span className="font-medium">
                {money(listOnlyPaid)} ·{" "}
                {estimateDiffLabel(listOnlyPaid - estimatedPence)}
              </span>
            </li>
            <li className="flex flex-wrap items-baseline justify-between gap-2">
              <span>
                Extras not on the list ({notOnList.length}) — left out
                above
              </span>
              <span className="font-medium">{money(extrasTotalPence)}</span>
            </li>
            <li className="flex flex-wrap items-baseline justify-between gap-2">
              <span>Whole shop, extras included: paid vs estimated</span>
              <span className="font-medium">
                {money(paidPence)} ·{" "}
                {estimateDiffLabel(paidPence - estimatedPence)}
              </span>
            </li>
          </ul>
          {receipt.totalPence != null &&
            receipt.totalPence !== receipt.linesTotalPence && (
              <p className="mt-2 text-sm text-[var(--dim)]">
                The receipt itself doesn't fully add up: its lines
                total {money(receipt.linesTotalPence)} but its printed
                total is {money(receipt.totalPence)} — a{" "}
                {money(
                  Math.abs(receipt.linesTotalPence - receipt.totalPence),
                )}{" "}
                gap — which is part of why the two list-only figures
                above differ.
              </p>
            )}
        </div>
      )}

      <h4 className="mt-4 font-serif text-lg font-semibold">
        On the list and bought ({matched.length})
      </h4>
      {matched.length === 0 ? (
        <p className="mt-1 text-sm text-[var(--dim)]">
          Nothing on the receipt matched the list — use the “Matched to”
          menus to link lines up by hand.
        </p>
      ) : (
        <ul className="divide-y divide-[var(--border)]">
          {matched.map((line) => (
            <ReceiptLineRow
              key={line.id}
              line={line}
              listItems={receipt.listItems}
              onMatch={onMatch}
              disabled={matchDisabled}
            />
          ))}
        </ul>
      )}

      <h4 className="mt-4 font-serif text-lg font-semibold">
        Bought, but not on the list ({notOnList.length})
      </h4>
      {notOnList.length === 0 ? (
        <p className="mt-1 text-sm text-[var(--dim)]">
          Nothing extra — everything bought was on the list.
        </p>
      ) : (
        <ul className="divide-y divide-[var(--border)]">
          {notOnList.map((line) => (
            <ReceiptLineRow
              key={line.id}
              line={line}
              listItems={receipt.listItems}
              onMatch={onMatch}
              disabled={matchDisabled}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function completenessLabel(r: Recipe): string {
  if (r.completeness === "full") return "Full recipe";
  if (r.completeness === "ingredients-only") return "Ingredients only";
  return "Link only";
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function App() {
  const queryClient = useQueryClient();
  const cookbook = useQuery({
    queryKey: ["cookbook"],
    queryFn: () => api.getCookbook({}),
  });

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["cookbook"] });

  const toggleItem = useMutation({
    mutationFn: async (v: { id: number; ticked: boolean }) =>
      await api.toggleShoppingItem(v),
    onSuccess: invalidate,
  });
  const setHave = useMutation({
    mutationFn: async (v: { id: number; haveQty: number }) =>
      await api.setItemHaveQty(v),
    onSuccess: invalidate,
  });
  const addItem = useMutation({
    mutationFn: async (v: { name: string; pricePence: number | null }) =>
      await api.addShoppingItem(v),
    onSuccess: invalidate,
  });
  const removeItem = useMutation({
    mutationFn: async (id: number) => await api.removeShoppingItem({ id }),
    onSuccess: invalidate,
  });
  const removeCupboard = useMutation({
    mutationFn: async (ids: number[]) =>
      await api.removeCupboardItems({ ids }),
    onSuccess: () => {
      setCupboardMode(false);
      setCupboardSel([]);
      setCupboardError("");
      invalidate();
    },
    onError: (e) => setCupboardError(e.message),
  });
  // "Have some already?" inside cupboard mode: moves just that amount
  // into the cupboard (the whole amount takes the line off the list)
  // without leaving the mode.
  const moveSome = useMutation({
    mutationFn: async (v: { id: number; haveQty: number }) =>
      await api.moveSomeToCupboard(v),
    onSuccess: invalidate,
    onError: (e) => setCupboardError(e.message),
  });
  const setCupboard = useMutation({
    mutationFn: async (v: { id: number; status: "have" | "used_up" }) =>
      await api.setCupboardStatus(v),
    onSuccess: invalidate,
  });
  const forgetCupboard = useMutation({
    mutationFn: async (id: number) => await api.removeCupboardItem({ id }),
    onSuccess: invalidate,
  });
  const setPrice = useMutation({
    mutationFn: async (v: { id: number; pricePence: number | null }) =>
      await api.setItemPrice(v),
    onSuccess: invalidate,
  });
  const updateItem = useMutation({
    mutationFn: async (v: {
      id: number;
      name: string;
      category: (typeof SHOP_GROUPS)[number] | "";
      detail: string;
      pricePence: number | null;
      qty: number | null;
      unit: string;
    }) => await api.updateShoppingItem(v),
    onSuccess: invalidate,
  });
  const finishShop = useMutation({
    mutationFn: async (v: { paidPence: number }) =>
      await api.finishShop(v),
    onSuccess: () => {
      setShopStage("idle");
      setShopPaid("");
      setShopError("");
      invalidate();
    },
    onError: (e) => setShopError(e.message),
  });
  const uploadReceipt = useMutation({
    mutationFn: async (v: {
      dataBase64: string;
      mimeType: string;
      shopId: number | null;
    }) => await api.uploadReceipt(v),
    onSuccess: (r) => {
      setReceiptNotice(
        `Receipt read: ${r.linesRead} ${r.linesRead === 1 ? "item" : "items"} — ${r.matched} matched the list, ${r.notOnList} not on the list, ${r.notBought} on the list but not bought.`,
      );
      setReceiptTarget(null);
      invalidate();
    },
    onError: (e) => setReceiptError(e.message),
    onSettled: () => setReceiptReading(false),
  });
  const setMatch = useMutation({
    mutationFn: async (v: { lineId: number; itemId: number | null }) =>
      await api.setReceiptLineMatch(v),
    onSuccess: invalidate,
    onError: (e) => setReceiptError(e.message),
  });
  const rematchReceipt = useMutation({
    mutationFn: async (receiptId: number) =>
      await api.rematchReceipt({ receiptId }),
    onSuccess: (r) => {
      setReceiptNotice(
        `Matching re-run: ${r.matched} receipt ${r.matched === 1 ? "line" : "lines"} matched the list, ${r.notOnList} not on the list, ${r.notBought} on the list but not bought.`,
      );
      invalidate();
    },
    onError: (e) => setReceiptError(e.message),
  });
  const removeReceipt = useMutation({
    mutationFn: async (receiptId: number) =>
      await api.removeReceipt({ receiptId }),
    onSuccess: invalidate,
    onError: (e) => setReceiptError(e.message),
  });
  const requestCheck = useMutation({
    mutationFn: async (id: number) => await api.requestPriceCheck({ id }),
    onSuccess: invalidate,
  });
  const untickAll = useMutation({
    mutationFn: async () => await api.untickAll({}),
    onSuccess: invalidate,
  });
  const setLastAte = useMutation({
    mutationFn: async (v: { recipeId: number; date: string | null }) =>
      await api.setLastAte({ recipeId: v.recipeId, title: null, date: v.date }),
    onSuccess: invalidate,
  });
  const setRating = useMutation({
    mutationFn: async (v: { recipeId: number; rating: Rating }) =>
      await api.setRecipeRating({ recipeId: v.recipeId, rating: v.rating }),
    onSuccess: invalidate,
  });
  const addToWeek = useMutation({
    mutationFn: async (v: { recipeId: number; day: string }) =>
      await api.addToWeek({ recipeId: v.recipeId, day: v.day, date: null }),
    onSuccess: invalidate,
  });
  const removeFromWeek = useMutation({
    mutationFn: async (id: number) => await api.removeFromWeek({ id }),
    onSuccess: invalidate,
  });

  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<string>("All");
  const [platform, setPlatform] = useState<string>("All");
  const [completeness, setCompleteness] = useState<string>("All");
  const [sort, setSort] = useState<SortKey>("az");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [page, setPage] = useState<Page>("home");
  const [pick, setPick] = useState<Recipe | null>(null);
  const [extraName, setExtraName] = useState("");
  const [extraPrice, setExtraPrice] = useState("");
  const [extraError, setExtraError] = useState("");
  const [copied, setCopied] = useState("");
  // "Shop finished" flow: confirm the clear-out first (it can't be
  // undone), then ask what the shop actually cost before anything is
  // deleted or recorded.
  const [shopStage, setShopStage] = useState<"idle" | "confirm" | "amount">(
    "idle",
  );
  const [shopPaid, setShopPaid] = useState("");
  const [shopError, setShopError] = useState("");
  // "Remove already in cupboard" mode: the list's checkboxes become a
  // selection for the items he already has, removed in one go.
  const [cupboardMode, setCupboardMode] = useState(false);
  const [cupboardSel, setCupboardSel] = useState<number[]>([]);
  const [cupboardError, setCupboardError] = useState("");
  // Shops page: receipt upload (for the current shop, or targeted at a
  // finished shop from its history entry), and which history entries
  // are expanded to show their items / receipt comparison.
  const receiptFileRef = useRef<HTMLInputElement>(null);
  const [receiptTarget, setReceiptTarget] = useState<number | null>(null);
  const [receiptReading, setReceiptReading] = useState(false);
  const [receiptError, setReceiptError] = useState("");
  const [receiptNotice, setReceiptNotice] = useState("");
  const [expandedShops, setExpandedShops] = useState<number[]>([]);

  const data = cookbook.data;
  const recipes = useMemo(() => data?.recipes ?? [], [data]);
  const weekMeals = data?.weekMeals ?? [];
  const items = data?.shoppingItems ?? [];
  const shops = data?.shops ?? [];
  const openReceipt = data?.openReceipt ?? null;
  const cupboard = data?.cupboard ?? [];

  // Price tracking: what Josh actually paid for each item, gathered
  // from every receipt line (matched lines under their list name,
  // unmatched ones under the name as printed), oldest shop first.
  const priceHistory = useMemo(() => {
    const byKey = new Map<
      string,
      { name: string; entries: { date: string; pricePence: number }[] }
    >();
    const sources: { receipt: ReceiptData; date: string }[] = [];
    for (const s of shops) {
      if (s.receipt) sources.push({ receipt: s.receipt, date: s.finishedAt });
    }
    if (openReceipt)
      sources.push({ receipt: openReceipt, date: openReceipt.uploadedAt });
    sources.sort((a, b) => a.date.localeCompare(b.date));
    for (const { receipt, date } of sources) {
      for (const line of receipt.lines) {
        const name = line.matchedName ?? line.name;
        const key = name.toLowerCase();
        const entry = { date, pricePence: line.pricePence };
        const group = byKey.get(key);
        if (group) group.entries.push(entry);
        else byKey.set(key, { name, entries: [entry] });
      }
    }
    return [...byKey.values()].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }, [shops, openReceipt]);

  // List-only estimate accuracy across the shops that have a
  // receipt: each shop's list-only paid (paid total with the
  // receipt's extras taken off) against its estimate, and the
  // running average difference per shop.
  const listOnlyAccuracy = useMemo(() => {
    const diffs: number[] = [];
    for (const s of shops) {
      const paid = listOnlyPaidPence(s);
      if (paid != null) diffs.push(paid - s.estimatedPence);
    }
    if (diffs.length === 0) return null;
    const total = diffs.reduce((a, b) => a + b, 0);
    return {
      shopCount: diffs.length,
      totalDiffPence: total,
      averageDiffPence: Math.round(total / diffs.length),
    };
  }, [shops]);

  const weekTitles = useMemo(
    () => new Set(weekMeals.map((m) => m.title.toLowerCase())),
    [weekMeals],
  );

  const totals = useMemo(() => {
    let total = 0;
    let remaining = 0;
    let priced = 0;
    let fresh = 0;
    let pantry = 0;
    for (const i of items) {
      if (i.pricePence != null) {
        priced++;
        total += i.pricePence;
        const left = remainingPence(i);
        remaining += left;
        if (i.pantry) pantry += left;
        else fresh += left;
      }
    }
    return {
      total,
      remaining,
      priced,
      fresh,
      pantry,
      tickedCount: items.filter((i) => i.ticked).length,
      partialCount: items.filter((i) => isPartial(i)).length,
    };
  }, [items]);

  // Ticked-off items collect in their own "Ticked" section at the bottom
  // of the list; everything still to buy stays on top, grouped into
  // supermarket sections. Partly ticked items are not ticked, so they
  // stay on top.
  const tickedItems = useMemo(() => items.filter((i) => i.ticked), [items]);

  // The still-to-buy list grouped into supermarket sections for display.
  // Items keep the server's order inside each group.
  const groupedItems = useMemo(() => {
    const byGroup = new Map<ShopGroup, ShoppingItem[]>();
    for (const item of items) {
      if (item.ticked) continue;
      const g = itemGroup(item);
      const arr = byGroup.get(g);
      if (arr) arr.push(item);
      else byGroup.set(g, [item]);
    }
    return SHOP_GROUPS.flatMap((name) => {
      const groupItems = byGroup.get(name);
      return groupItems && groupItems.length > 0
        ? [{ name, items: groupItems }]
        : [];
    });
  }, [items]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    let list = recipes.filter((r) => {
      if (category !== "All" && r.category !== category) return false;
      if (platform !== "All" && r.platform !== platform) return false;
      if (completeness !== "All" && r.completeness !== completeness)
        return false;
      if (!q) return true;
      return (
        r.title.toLowerCase().includes(q) ||
        r.ingredients.some((ing) => ing.toLowerCase().includes(q))
      );
    });
    list = [...list];
    if (sort === "az") list.sort((a, b) => a.title.localeCompare(b.title));
    if (sort === "za") list.sort((a, b) => b.title.localeCompare(a.title));
    if (sort === "recent")
      list.sort((a, b) => (b.savedAt || "").localeCompare(a.savedAt || ""));
    if (sort === "oldest")
      list.sort((a, b) => {
        // Recipes with no saved date sort last, after the genuinely oldest.
        if (!a.savedAt && !b.savedAt) return 0;
        if (!a.savedAt) return 1;
        if (!b.savedAt) return -1;
        return a.savedAt.localeCompare(b.savedAt);
      });
    if (sort === "least-eaten")
      list.sort((a, b) => (a.lastAte ?? "").localeCompare(b.lastAte ?? ""));
    if (sort === "most-eaten")
      list.sort((a, b) => (b.lastAte ?? "").localeCompare(a.lastAte ?? ""));
    if (sort === "liked-first") {
      // Liked first, unrated next, disliked last; A–Z within each group.
      const rank = (r: Recipe) =>
        r.rating === "liked" ? 0 : r.rating === "disliked" ? 2 : 1;
      list.sort(
        (a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title),
      );
    }
    return list;
  }, [recipes, search, category, platform, completeness, sort]);

  const selected = recipes.find((r) => r.id === selectedId) ?? null;

  const pickTonight = () => {
    const pool = recipes.filter(
      (r) =>
        r.completeness === "full" && !weekTitles.has(r.title.toLowerCase()),
    );
    if (pool.length === 0) return;
    // Weighted pick: liked recipes are favoured, and ones Josh didn't
    // like carry a tenth of the weight, so they only rarely come up.
    const weight = (r: Recipe) =>
      r.rating === "liked" ? 3 : r.rating === "disliked" ? 0.1 : 1;
    const totalWeight = pool.reduce((sum, r) => sum + weight(r), 0);
    let roll = Math.random() * totalWeight;
    let chosen: Recipe | null = pool[pool.length - 1] ?? null;
    for (const r of pool) {
      roll -= weight(r);
      if (roll <= 0) {
        chosen = r;
        break;
      }
    }
    setPick(chosen);
  };

  const submitExtra = () => {
    const name = extraName.trim();
    if (!name) {
      setExtraError("Give the item a name first.");
      return;
    }
    let pricePence: number | null = null;
    const p = extraPrice.trim().replace(/^£/, "");
    if (p) {
      const val = Number.parseFloat(p);
      if (Number.isNaN(val) || val < 0) {
        setExtraError("Price needs to be an amount like 1.85, or left blank.");
        return;
      }
      pricePence = Math.round(val * 100);
    }
    setExtraError("");
    addItem.mutate(
      { name, pricePence },
      {
        onSuccess: () => {
          setExtraName("");
          setExtraPrice("");
        },
      },
    );
  };

  const copyShoppingList = async () => {
    const lineFor = (i: ShoppingItem) => {
      const partial = isPartial(i);
      const marker = i.ticked ? "✓" : partial ? "◐" : "•";
      const have =
        partial && i.qty != null
          ? ` — have ${qtyLabel(i.haveQty, i.unit)} of ${qtyLabel(i.qty, i.unit)}, ${qtyLabel(i.remainingQty ?? 0, i.unit)} to buy`
          : "";
      const price =
        i.pricePence != null
          ? partial
            ? ` — ${money(remainingPence(i))} of ${money(i.pricePence)} still to buy`
            : ` — ${money(i.pricePence)}`
          : "";
      return `${marker} ${i.name}${have}${price}`;
    };
    const sections = groupedItems.map(
      (g) => `${g.name}\n${g.items.map(lineFor).join("\n")}`,
    );
    if (tickedItems.length > 0) {
      sections.push(
        `Ticked\n${tickedItems.map(lineFor).join("\n")}`,
      );
    }
    const ok = await copyText(
      `Shopping list\n\n${sections.join("\n\n")}\n\nStill to buy: ${money(totals.remaining)}`,
    );
    setCopied(ok ? "list" : "");
    if (ok) window.setTimeout(() => setCopied(""), 2000);
  };

  const tickedEstimate = tickedItems.reduce(
    (sum, i) => sum + (i.pricePence ?? 0),
    0,
  );
  const tickedPriced = tickedItems.filter((i) => i.pricePence != null).length;

  const submitFinishShop = () => {
    const p = shopPaid.trim().replace(/^£/, "");
    const val = Number.parseFloat(p);
    if (!p || Number.isNaN(val) || val < 0) {
      setShopError("Enter what the shop came to, like 72.50.");
      return;
    }
    setShopError("");
    finishShop.mutate({ paidPence: Math.round(val * 100) });
  };

  const toggleCupboardSel = (id: number, selected: boolean) =>
    setCupboardSel((sel) =>
      selected ? [...sel, id] : sel.filter((x) => x !== id),
    );

  // Receipt upload: pick a photo, encode it, and let the server read
  // it. `receiptTarget` says which shop it belongs to — null is the
  // shop still in progress.
  const pickReceipt = (shopId: number | null) => {
    setReceiptTarget(shopId);
    setReceiptError("");
    setReceiptNotice("");
    receiptFileRef.current?.click();
  };

  const onReceiptFile = async (file: File | undefined) => {
    if (!file) return;
    setReceiptReading(true);
    setReceiptError("");
    setReceiptNotice("");
    try {
      const encoded = await fileToBase64(file);
      uploadReceipt.mutate({
        dataBase64: encoded.dataBase64,
        mimeType: encoded.mimeType,
        shopId: receiptTarget,
      });
    } catch {
      setReceiptReading(false);
      setReceiptError("That photo couldn't be read — try another one.");
    }
  };

  const toggleShopExpanded = (id: number) =>
    setExpandedShops((list) =>
      list.includes(id) ? list.filter((x) => x !== id) : [...list, id],
    );

  // Page navigation: every page is reachable from every page via the
  // nav bar. Leaving the shopping page ends cupboard-selection mode —
  // its floating action bar belongs to that page — and each new page
  // starts at the top.
  const goTo = (p: Page) => {
    setPage(p);
    if (p !== "shopping") {
      setCupboardMode(false);
      setCupboardSel([]);
      setCupboardError("");
    }
    window.scrollTo({ top: 0 });
  };

  const cupboardHaveCount = cupboard.filter(
    (c) => c.status === "have",
  ).length;

  const renderRow = (item: ShoppingItem) => (
    <ShoppingRow
      key={item.id}
      item={item}
      recipes={recipes}
      onOpenRecipe={(recipeId) => setSelectedId(recipeId)}
      onToggle={(ticked) => toggleItem.mutate({ id: item.id, ticked })}
      onSetHave={(haveQty) => setHave.mutate({ id: item.id, haveQty })}
      onMoveSome={(haveQty) => moveSome.mutate({ id: item.id, haveQty })}
      onRemove={() => removeItem.mutate(item.id)}
      onPrice={(pricePence) => setPrice.mutate({ id: item.id, pricePence })}
      onEdit={(v) => updateItem.mutate({ id: item.id, ...v })}
      onRequestCheck={() => requestCheck.mutate(item.id)}
      checkPending={requestCheck.isPending}
      selectMode={cupboardMode && !item.ticked}
      selected={cupboardSel.includes(item.id)}
      onSelectChange={(selected) => toggleCupboardSel(item.id, selected)}
    />
  );

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main
        className={`mx-auto w-full max-w-5xl px-4 ${cupboardMode ? "pb-36" : "pb-16"}`}
      >
        {cookbook.isPending && (
          <p className="py-16 text-center text-[var(--dim)]">
            Opening the cookbook…
          </p>
        )}
        {cookbook.error && (
          <div className="py-16 text-center">
            <p className="text-[var(--dim)]">
              The cookbook couldn't be loaded just now.
            </p>
            <button
              type="button"
              onClick={() => cookbook.refetch()}
              className="mt-3 rounded-full bg-[var(--accent)] px-5 py-2 font-medium text-white"
            >
              Try again
            </button>
          </div>
        )}

        {data && !data.seeded && (
          <p className="py-16 text-center text-[var(--dim)]">
            Your recipes are being added — check back in a moment.
          </p>
        )}

        {data && data.seeded && (
          <>
            {/* Page navigation — shown on every page, so any page can
                be reached from any other */}
            <nav
              aria-label="Cookbook pages"
              className="sticky top-0 z-30 -mx-4 border-b border-[var(--border)] bg-[var(--bg)] px-4 py-2"
            >
              <div className="flex flex-wrap gap-1.5">
                {PAGES.map((p) => (
                  <button
                    key={p.key}
                    type="button"
                    onClick={() => goTo(p.key)}
                    aria-label={p.full}
                    aria-current={page === p.key ? "page" : undefined}
                    className={
                      page === p.key
                        ? "rounded-full bg-[var(--accent)] px-3.5 py-1.5 text-sm font-medium text-white"
                        : "rounded-full border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-sm font-medium"
                    }
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </nav>

            {page === "home" && (
              <>
            {/* This week's dinner cost — the total generated when the
                week's meals were agreed. It is fixed for the week: it
                only changes if a meal in the plan is swapped, added or
                removed, and there is no refresh button. */}
            <section
              aria-label="Cost of this week's dinners"
              className="pt-5"
            >
              <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--accent-soft)] px-4 py-4 text-center sm:px-6">
                <p className="text-sm font-medium tracking-wide text-[var(--dim)] uppercase">
                  This is how much your dinner will cost this week
                </p>
                <p className="mt-1 font-serif text-5xl font-semibold text-[var(--accent)]">
                  {money(data.weekTotalPence)}
                </p>
                <p className="mt-1 text-sm text-[var(--dim)]">
                  {items.length === 0
                    ? data.weekTotalPence > 0
                      ? "This week's shop is finished and the list is clear — this is what the week's dinners came to. The total was set when the week's meals were agreed and stays here until next week's meals are agreed."
                      : "Nothing on the shopping list yet — once this week's dishes are agreed and priced at ASDA, the total lands here and stays put for the week."
                    : `${totals.priced} of ${items.length} items priced at ASDA. Set when this week's meals were agreed — it stays exactly here while you shop, and only changes if a meal in the plan is swapped, added or removed.`}
                </p>
              </div>
            </section>

            {/* Home menu: the four pages, in the order Josh asked for,
                each with a live one-line summary */}
            <section aria-label="Cookbook sections" className="pt-5">
              <ul className="grid gap-3">
                <li>
                  <button
                    type="button"
                    onClick={() => goTo("week")}
                    aria-label="What we're eating this week"
                    className="flex w-full items-center justify-between gap-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 text-left"
                  >
                    <span>
                      <span className="block font-serif text-xl font-semibold">
                        What we're eating this week
                      </span>
                      <span className="mt-0.5 block text-sm text-[var(--dim)]">
                        {weekMeals.length === 0
                          ? "Nothing planned yet"
                          : `${weekMeals.length} ${weekMeals.length === 1 ? "meal" : "meals"} planned${data.weekOf ? ` · week of ${fmtShort(data.weekOf)}` : ""}`}
                      </span>
                    </span>
                    <span aria-hidden="true" className="text-xl text-[var(--dim)]">
                      →
                    </span>
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={() => goTo("shopping")}
                    aria-label="Shopping list"
                    className="flex w-full items-center justify-between gap-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 text-left"
                  >
                    <span>
                      <span className="block font-serif text-xl font-semibold">
                        Shopping list
                      </span>
                      <span className="mt-0.5 block text-sm text-[var(--dim)]">
                        {items.length === 0
                          ? "Nothing on the list"
                          : `${items.length} ${items.length === 1 ? "item" : "items"} · ${money(totals.remaining)} still to buy`}
                      </span>
                    </span>
                    <span aria-hidden="true" className="text-xl text-[var(--dim)]">
                      →
                    </span>
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={() => goTo("shops")}
                    aria-label="Shops"
                    className="flex w-full items-center justify-between gap-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 text-left"
                  >
                    <span>
                      <span className="block font-serif text-xl font-semibold">
                        Shops
                      </span>
                      <span className="mt-0.5 block text-sm text-[var(--dim)]">
                        {openReceipt
                          ? "Receipt added for this shop — see how it compares"
                          : shops.length === 0
                            ? "No shops logged yet — upload a receipt here"
                            : `${shops.length} ${shops.length === 1 ? "finished shop" : "finished shops"} · ${money(shops.reduce((s, x) => s + x.paidPence, 0))} paid in total`}
                      </span>
                    </span>
                    <span aria-hidden="true" className="text-xl text-[var(--dim)]">
                      →
                    </span>
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={() => goTo("cupboard")}
                    aria-label="Your cupboard"
                    className="flex w-full items-center justify-between gap-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 text-left"
                  >
                    <span>
                      <span className="block font-serif text-xl font-semibold">
                        Your cupboard
                      </span>
                      <span className="mt-0.5 block text-sm text-[var(--dim)]">
                        {cupboardHaveCount === 0
                          ? "Nothing tracked yet"
                          : `${cupboardHaveCount} ${cupboardHaveCount === 1 ? "thing" : "things"} believed in stock`}
                      </span>
                    </span>
                    <span aria-hidden="true" className="text-xl text-[var(--dim)]">
                      →
                    </span>
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={() => goTo("recipes")}
                    aria-label="Recipes"
                    className="flex w-full items-center justify-between gap-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 text-left"
                  >
                    <span>
                      <span className="block font-serif text-xl font-semibold">
                        Recipes
                      </span>
                      <span className="mt-0.5 block text-sm text-[var(--dim)]">
                        {recipes.length}{" "}
                        {recipes.length === 1 ? "recipe" : "recipes"} saved
                      </span>
                    </span>
                    <span aria-hidden="true" className="text-xl text-[var(--dim)]">
                      →
                    </span>
                  </button>
                </li>
              </ul>
            </section>
              </>
            )}

            {page === "week" && (
            <section aria-label="What we're eating this week" className="pt-5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="font-serif text-2xl font-semibold">
                  What we're eating this week
                </h2>
                {data.weekOf && (
                  <p className="text-sm text-[var(--dim)]">
                    Week of {fmtShort(data.weekOf)}
                  </p>
                )}
              </div>
              {weekMeals.length === 0 ? (
                <p className="mt-2 text-[var(--dim)]">
                  Nothing planned yet. Add a dish from the Recipes page
                  with "+ This week".
                </p>
              ) : (
                <ul className="mt-3 grid gap-3 sm:grid-cols-2">
                  {weekMeals.map((meal) => {
                    let recipe =
                      meal.recipeId != null
                        ? recipes.find((r) => r.id === meal.recipeId)
                        : undefined;
                    if (!recipe && meal.recipeId == null) {
                      // Title fallback for plan entries with no recipe link.
                      recipe = recipeForTitle(recipes, meal.title);
                    }
                    return (
                      <li
                        key={meal.id}
                        className="flex gap-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3"
                      >
                        {recipe && (
                          <button
                            type="button"
                            onClick={() => setSelectedId(recipe.id)}
                            aria-label={`View recipe: ${meal.title}`}
                            className="shrink-0"
                          >
                            <img
                              src={thumbFor(recipe.title, recipe.category)}
                              alt={recipe.title}
                              className="h-20 w-20 rounded-lg object-cover"
                              loading="lazy"
                            />
                          </button>
                        )}
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-semibold tracking-wide text-[var(--accent)] uppercase">
                            {meal.day}
                            {meal.date ? ` · ${fmtShort(meal.date)}` : ""}
                          </p>
                          {recipe ? (
                            <button
                              type="button"
                              onClick={() => setSelectedId(recipe.id)}
                              className="text-left font-serif text-lg leading-snug font-semibold"
                            >
                              {meal.title}
                            </button>
                          ) : (
                            <p className="font-serif text-lg leading-snug font-semibold">
                              {meal.title}
                            </p>
                          )}
                          {recipe && (
                            <p className="text-sm text-[var(--dim)]">
                              Last ate: {fmtDate(recipe.lastAte)}
                            </p>
                          )}
                          <div className="mt-1 flex flex-wrap gap-2">
                            {recipe && (
                              <button
                                type="button"
                                onClick={() =>
                                  setLastAte.mutate({
                                    recipeId: recipe.id,
                                    date: todayIso(),
                                  })
                                }
                                className="rounded-full bg-[var(--accent-soft)] px-3 py-1 text-sm font-medium text-[var(--accent)]"
                              >
                                I ate this
                              </button>
                            )}
                            <button
                              type="button"
                              aria-label={`Remove ${meal.title} from this week`}
                              onClick={() => removeFromWeek.mutate(meal.id)}
                              className="rounded-full border border-[var(--border)] px-3 py-1 text-sm text-[var(--dim)]"
                            >
                              Remove
                            </button>
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
            )}

            {page === "shopping" && (
              <>
            {/* Shopping list */}
            <section
              aria-label="Shopping list"
              className="mt-8 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 sm:p-5"
            >
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div>
                  <h2 className="font-serif text-2xl font-semibold">
                    Shopping list
                  </h2>
                  <p className="text-sm text-[var(--dim)]">
                    {items.length} items · {totals.tickedCount} ticked off
                    {totals.partialCount > 0 &&
                      ` · ${totals.partialCount} partly ticked`}
                    {totals.priced < items.length &&
                      ` · ${items.length - totals.priced} still waiting on an ASDA price`}
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-xs tracking-wide text-[var(--dim)] uppercase">
                    Still to buy
                  </p>
                  <p className="font-serif text-4xl font-semibold text-[var(--accent)]">
                    {money(totals.remaining)}
                  </p>
                  <p className="text-sm text-[var(--dim)]">
                    {money(totals.total)} for the whole list
                  </p>
                  {totals.priced > 0 && (
                    <p className="text-sm text-[var(--dim)]">
                      Fresh {money(totals.fresh)} · Pantry staples{" "}
                      {money(totals.pantry)}
                    </p>
                  )}
                  {data.pricesNote && (
                    <p className="text-xs text-[var(--dim)]">
                      {data.pricesNote}
                    </p>
                  )}
                </div>
              </div>

              {!cupboardMode && items.length > 0 && (
                <div className="mt-4 flex flex-wrap gap-2">
                  {totals.tickedCount > 0 && shopStage === "idle" && (
                    <button
                      type="button"
                      onClick={() => {
                        setShopError("");
                        setShopStage("confirm");
                      }}
                      className="rounded-full bg-[var(--accent)] px-5 py-2 font-medium text-white"
                    >
                      Shop finished
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setCupboardSel([]);
                      setCupboardError("");
                      setCupboardMode(true);
                    }}
                    className="rounded-full border border-[var(--border)] px-4 py-2 text-sm font-medium"
                  >
                    Remove already in cupboard
                  </button>
                </div>
              )}
              {cupboardMode && (
                <>
                  <div className="mt-4 rounded-lg bg-[var(--surface-alt)] px-4 py-3">
                    <p className="font-medium">Remove already in cupboard</p>
                    <p className="mt-1 text-sm text-[var(--dim)]">
                      Tap a line to select everything you've already got in
                      the cupboard, then tap Remove in the bar at the bottom
                      of the screen — those items come off the list and are
                      remembered as in the cupboard. Only got some of a
                      line? Use its "Have some already?" button and just
                      that amount moves into the cupboard.
                    </p>
                    {cupboardError && (
                      <p className="mt-2 text-sm text-[var(--accent)]">
                        {cupboardError}
                      </p>
                    )}
                  </div>
                  {/* Floating action bar: stays at the bottom of the screen
                      while selecting, so Remove is reachable without
                      scrolling back up to the top of the list. */}
                  <div className="fixed inset-x-0 bottom-0 z-40 border-t border-[var(--border)] bg-[var(--surface)] shadow-[0_-4px_16px_rgba(0,0,0,0.18)] pb-[env(safe-area-inset-bottom)]">
                    <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center gap-2 px-4 py-3">
                      <button
                        type="button"
                        onClick={() => removeCupboard.mutate(cupboardSel)}
                        disabled={
                          cupboardSel.length === 0 || removeCupboard.isPending
                        }
                        className="rounded-full bg-[var(--accent)] px-5 py-2 font-medium text-white disabled:opacity-60"
                      >
                        {removeCupboard.isPending
                          ? "Removing…"
                          : cupboardSel.length === 0
                            ? "Remove selected"
                            : `Remove ${cupboardSel.length} selected`}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setCupboardMode(false);
                          setCupboardSel([]);
                          setCupboardError("");
                        }}
                        className="rounded-full border border-[var(--border)] px-4 py-2 text-sm"
                      >
                        Cancel
                      </button>
                      <span className="text-sm text-[var(--dim)]">
                        {cupboardSel.length}{" "}
                        {cupboardSel.length === 1 ? "item" : "items"} selected
                      </span>
                    </div>
                  </div>
                </>
              )}
              {tickedItems.length > 0 && shopStage === "confirm" && !cupboardMode && (
                <div className="mt-4 rounded-lg bg-[var(--surface-alt)] px-4 py-3">
                  <p className="font-medium">Finish this shop?</p>
                  <p className="mt-1 text-sm text-[var(--dim)]">
                    This deletes the {tickedItems.length}{" "}
                    {tickedItems.length === 1 ? "ticked item" : "ticked items"}{" "}
                    from the list, and it can't be undone. Anything unticked
                    stays on the list.
                  </p>
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setShopError("");
                        setShopStage("amount");
                      }}
                      className="rounded-full bg-[var(--accent)] px-4 py-1.5 text-sm font-medium text-white"
                    >
                      Yes, shop finished
                    </button>
                    <button
                      type="button"
                      onClick={() => setShopStage("idle")}
                      className="rounded-full border border-[var(--border)] px-3 py-1.5 text-sm"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
              {tickedItems.length > 0 && shopStage === "amount" && !cupboardMode && (
                <div className="mt-4 rounded-lg bg-[var(--surface-alt)] px-4 py-3">
                  <label htmlFor="shop-paid" className="font-medium">
                    How much was this shop?
                  </label>
                  <p className="mt-1 text-sm text-[var(--dim)]">
                    Estimated total for the {tickedItems.length}{" "}
                    {tickedItems.length === 1 ? "ticked item" : "ticked items"}:{" "}
                    {money(tickedEstimate)}
                    {tickedPriced < tickedItems.length &&
                      ` — ${tickedPriced} of ${tickedItems.length} had an ASDA price, so the estimate only covers those`}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <span aria-hidden="true" className="font-medium">
                      £
                    </span>
                    <input
                      id="shop-paid"
                      aria-label="What this shop actually cost, in pounds"
                      inputMode="decimal"
                      value={shopPaid}
                      onChange={(e) => setShopPaid(e.target.value)}
                      placeholder="72.50"
                      className="w-28 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5"
                    />
                    <button
                      type="button"
                      onClick={submitFinishShop}
                      disabled={finishShop.isPending}
                      className="rounded-full bg-[var(--accent)] px-4 py-1.5 text-sm font-medium text-white disabled:opacity-60"
                    >
                      {finishShop.isPending
                        ? "Recording…"
                        : "Record shop & clear ticked items"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setShopStage("confirm")}
                      className="rounded-full border border-[var(--border)] px-3 py-1.5 text-sm"
                    >
                      Back
                    </button>
                  </div>
                  {shopError && (
                    <p className="mt-2 text-sm text-[var(--accent)]">
                      {shopError}
                    </p>
                  )}
                </div>
              )}

              {items.length === 0 ? (
                <p className="mt-4 text-[var(--dim)]">
                  The list builds itself from this week's dishes. Add dishes
                  on the Recipes page, or pop an extra in below.
                </p>
              ) : (
                <div className="mt-2">
                  {groupedItems.map((group) => (
                    <div key={group.name} className="mt-4 first:mt-2">
                      <h3 className="text-xs font-semibold tracking-wide text-[var(--dim)] uppercase">
                        {group.name}
                      </h3>
                      <ul className="divide-y divide-[var(--border)]">
                        {group.items.map(renderRow)}
                      </ul>
                    </div>
                  ))}
                  {tickedItems.length > 0 && !cupboardMode && (
                    <div className="mt-4">
                      <h3 className="text-xs font-semibold tracking-wide text-[var(--dim)] uppercase">
                        Ticked
                      </h3>
                      <ul className="divide-y divide-[var(--border)]">
                        {tickedItems.map(renderRow)}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              <div className="mt-4 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={copyShoppingList}
                  className="rounded-full border border-[var(--border)] px-4 py-2 text-sm font-medium"
                >
                  {copied === "list" ? "Copied ✓" : "Copy list"}
                </button>
                <button
                  type="button"
                  onClick={() => untickAll.mutate()}
                  className="rounded-full border border-[var(--border)] px-4 py-2 text-sm font-medium"
                >
                  Untick all
                </button>
              </div>
              {requestCheck.error && (
                <p className="mt-2 text-sm text-[var(--accent)]">
                  {requestCheck.error.message}
                </p>
              )}

              <form
                className="mt-4 flex flex-wrap items-end gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  submitExtra();
                }}
              >
                <div className="min-w-44 flex-1">
                  <label htmlFor="extra-name" className="text-sm font-medium">
                    Add an extra
                  </label>
                  <input
                    id="extra-name"
                    {...FIELDS.addShoppingItem.name}
                    value={extraName}
                    onChange={(e) => setExtraName(e.target.value)}
                    placeholder="e.g. Kitchen roll"
                    className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2"
                  />
                </div>
                <div className="w-28">
                  <label htmlFor="extra-price" className="text-sm font-medium">
                    Price (£)
                  </label>
                  <input
                    id="extra-price"
                    aria-label="Price in pounds"
                    inputMode="decimal"
                    value={extraPrice}
                    onChange={(e) => setExtraPrice(e.target.value)}
                    placeholder="Optional"
                    className="mt-1 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2"
                  />
                </div>
                <button
                  type="submit"
                  className="rounded-full bg-[var(--accent)] px-5 py-2 font-medium text-white"
                >
                  Add
                </button>
              </form>
              {extraError && (
                <p className="mt-2 text-sm text-[var(--accent)]">{extraError}</p>
              )}
              {addItem.error && (
                <p className="mt-2 text-sm text-[var(--accent)]">
                  {addItem.error.message}
                </p>
              )}
            </section>

            {/* Shop history lives on the Shops page now, with the
                receipt comparisons */}
            {(shops.length > 0 || openReceipt) && (
              <section
                aria-label="Shop history"
                className="mt-8 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 sm:p-5"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="font-serif text-2xl font-semibold">
                      Shop history
                    </h2>
                    <p className="mt-1 text-sm text-[var(--dim)]">
                      {openReceipt
                        ? "A receipt is logged for this shop."
                        : `${shops.length} ${shops.length === 1 ? "finished shop" : "finished shops"} · paid ${money(shops.reduce((s, x) => s + x.paidPence, 0))} in total.`}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => goTo("shops")}
                    className="rounded-full bg-[var(--accent)] px-5 py-2 font-medium text-white"
                  >
                    Open the Shops page
                  </button>
                </div>
              </section>
            )}
              </>
            )}

            {page === "shops" && (
              <>
            {/* Receipt for the shop in progress: upload it before
                finishing the shop, then compare it against the list */}
            <section
              aria-label="Receipt for this shop"
              className="mt-8 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 sm:p-5"
            >
              <h2 className="font-serif text-2xl font-semibold">
                This shop's receipt
              </h2>
              <p className="mt-1 text-sm text-[var(--dim)]">
                Upload the receipt before you finish the shop and the app
                reads it line by line, then compares it with the shopping
                list: what was on the list and bought, what was bought
                that wasn't on the list, and what each thing actually cost
                against its ASDA price in the app. Nothing is ticked off
                or removed — finishing the shop works exactly as before,
                and the receipt moves into the history with it.
              </p>
              <input
                ref={receiptFileRef}
                type="file"
                accept="image/*"
                aria-label="Receipt photo"
                className="sr-only"
                onChange={(e) => {
                  void onReceiptFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              {receiptTarget != null && (
                <p className="mt-3 rounded-lg bg-[var(--accent-soft)] px-3 py-2 text-sm">
                  Adding the receipt to the finished shop of{" "}
                  {fmtDateTime(
                    shops.find((s) => s.id === receiptTarget)?.finishedAt ??
                      "",
                  )}
                  .{" "}
                  <button
                    type="button"
                    onClick={() => setReceiptTarget(null)}
                    className="font-medium text-[var(--accent)] underline"
                  >
                    Cancel — it's for this shop instead
                  </button>
                </p>
              )}
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => pickReceipt(receiptTarget)}
                  disabled={receiptReading}
                  className="rounded-full bg-[var(--accent)] px-5 py-2 font-medium text-white disabled:opacity-60"
                >
                  {receiptReading
                    ? "Reading the receipt…"
                    : receiptTarget != null
                      ? "Upload the receipt photo"
                      : openReceipt
                        ? "Replace this shop's receipt"
                        : "Upload the receipt"}
                </button>
              </div>
              {receiptNotice && (
                <p className="mt-2 text-sm text-[var(--sage)]">
                  {receiptNotice}
                </p>
              )}
              {receiptError && (
                <p className="mt-2 text-sm text-[var(--accent)]">
                  {receiptError}
                </p>
              )}
              {openReceipt && (
                <div className="mt-4 border-t border-[var(--border)] pt-2">
                  <ReceiptComparison
                    receipt={openReceipt}
                    onMatch={(lineId, itemId) =>
                      setMatch.mutate({ lineId, itemId })
                    }
                    matchDisabled={setMatch.isPending}
                    onRematch={() => rematchReceipt.mutate(openReceipt.id)}
                    rematchDisabled={rematchReceipt.isPending}
                  />
                  <button
                    type="button"
                    onClick={() => removeReceipt.mutate(openReceipt.id)}
                    className="mt-3 rounded-full border border-[var(--border)] px-4 py-1.5 text-sm text-[var(--dim)]"
                  >
                    Remove this receipt
                  </button>
                </div>
              )}
            </section>

            {/* Shop history: every finished shop, estimated vs paid,
                and its receipt comparison when it has one */}
            <section
              aria-label="Shop history"
              className="mt-8 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 sm:p-5"
            >
              <h2 className="font-serif text-2xl font-semibold">
                Shop history
              </h2>
              {shops.length === 0 ? (
                <p className="mt-1 text-sm text-[var(--dim)]">
                  No shops logged yet. When you finish a shop from the
                  shopping list it will be recorded here — what was
                  bought, the estimate, and what you actually paid.
                </p>
              ) : (
                <>
                  <p className="mt-1 text-sm text-[var(--dim)]">
                    {shops.length}{" "}
                    {shops.length === 1 ? "finished shop" : "finished shops"}{" "}
                    · estimated{" "}
                    {money(shops.reduce((s, x) => s + x.estimatedPence, 0))}{" "}
                    in total · paid{" "}
                    {money(shops.reduce((s, x) => s + x.paidPence, 0))}
                  </p>
                  {listOnlyAccuracy && (
                    <p className="mt-1 text-sm text-[var(--dim)]">
                      List-only accuracy (extras left out): over the{" "}
                      {listOnlyAccuracy.shopCount}{" "}
                      {listOnlyAccuracy.shopCount === 1
                        ? "shop"
                        : "shops"}{" "}
                      with a receipt, list items averaged{" "}
                      {listOnlyAccuracy.averageDiffPence === 0
                        ? "spot on against the estimate"
                        : `${money(Math.abs(listOnlyAccuracy.averageDiffPence))} ${listOnlyAccuracy.averageDiffPence > 0 ? "over" : "under"} the estimate`}{" "}
                      per shop (
                      {estimateDiffLabel(listOnlyAccuracy.totalDiffPence)}{" "}
                      in total).
                    </p>
                  )}
                  <ul className="mt-2 divide-y divide-[var(--border)]">
                    {shops.map((shop) => {
                      const diff = shop.paidPence - shop.estimatedPence;
                      const expanded = expandedShops.includes(shop.id);
                      const receipt = shop.receipt;
                      const listPaid = listOnlyPaidPence(shop);
                      const extrasTotal = receipt
                        ? receiptListOnlyTotals(receipt).extrasTotalPence
                        : 0;
                      return (
                        <li key={shop.id} className="py-3">
                          <div className="flex flex-wrap items-baseline justify-between gap-2">
                            <div>
                              <p className="font-medium">
                                {fmtDateTime(shop.finishedAt)}
                              </p>
                              <p className="text-sm text-[var(--dim)]">
                                {shop.itemCount}{" "}
                                {shop.itemCount === 1 ? "item" : "items"}
                                {shop.pricedCount < shop.itemCount &&
                                  ` · ${shop.pricedCount} of them priced`}
                                {receipt &&
                                  " · receipt compared below"}
                              </p>
                            </div>
                            <p className="text-sm">
                              Estimated {money(shop.estimatedPence)} · Paid{" "}
                              {money(shop.paidPence)}{" "}
                              <span className="font-medium text-[var(--gold)]">
                                {diff === 0
                                  ? "· spot on"
                                  : diff > 0
                                    ? `· ${money(diff)} over`
                                    : `· ${money(-diff)} under`}
                              </span>
                            </p>
                          </div>
                          {receipt && listPaid != null && (
                            <p className="mt-1 text-sm text-[var(--dim)]">
                              List items only: paid {money(listPaid)} vs{" "}
                              {money(shop.estimatedPence)} estimated ·{" "}
                              {estimateDiffLabel(
                                listPaid - shop.estimatedPence,
                              )}{" "}
                              (extras {money(extrasTotal)} left out)
                            </p>
                          )}
                          <div className="mt-2 flex flex-wrap gap-2">
                            <button
                              type="button"
                              onClick={() => toggleShopExpanded(shop.id)}
                              aria-expanded={expanded}
                              className="rounded-full border border-[var(--border)] px-4 py-1.5 text-sm font-medium"
                            >
                              {expanded ? "Hide details" : "Receipt"}
                            </button>
                            {!receipt && (
                              <button
                                type="button"
                                onClick={() => pickReceipt(shop.id)}
                                disabled={receiptReading}
                                className="rounded-full border border-[var(--border)] px-4 py-1.5 text-sm font-medium"
                              >
                                Add its receipt
                              </button>
                            )}
                          </div>
                          {expanded && (
                            <div className="mt-3 border-t border-[var(--border)] pt-3">
                              {receipt ? (
                                <div>
                                  <h3 className="font-serif text-lg font-semibold">
                                    Receipt comparison
                                  </h3>
                                  <ReceiptComparison
                                    receipt={receipt}
                                    estimatedPence={shop.estimatedPence}
                                    paidPence={shop.paidPence}
                                    onMatch={(lineId, itemId) =>
                                      setMatch.mutate({ lineId, itemId })
                                    }
                                    matchDisabled={setMatch.isPending}
                                    onRematch={() =>
                                      rematchReceipt.mutate(receipt.id)
                                    }
                                    rematchDisabled={rematchReceipt.isPending}
                                  />
                                  <button
                                    type="button"
                                    onClick={() =>
                                      removeReceipt.mutate(receipt.id)
                                    }
                                    className="mt-3 rounded-full border border-[var(--border)] px-4 py-1.5 text-sm text-[var(--dim)]"
                                  >
                                    Remove this receipt
                                  </button>
                                </div>
                              ) : (
                                <p className="text-sm text-[var(--dim)]">
                                  No receipt for this shop yet — add one
                                  above to compare what was on the list
                                  with what was actually bought.
                                </p>
                              )}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </section>

            {/* Price tracker: what each item actually cost, receipt by
                receipt, so price changes show over time */}
            {priceHistory.length > 0 && (
              <section
                aria-label="Price tracker"
                className="mt-8 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 sm:p-5"
              >
                <h2 className="font-serif text-2xl font-semibold">
                  Price tracker
                </h2>
                <p className="mt-1 text-sm text-[var(--dim)]">
                  What you've actually paid, from your receipts — newest
                  price last.
                </p>
                <ul className="mt-2 divide-y divide-[var(--border)]">
                  {priceHistory.map((g) => {
                    const first = g.entries[0];
                    const last = g.entries[g.entries.length - 1];
                    const change =
                      first && last ? last.pricePence - first.pricePence : 0;
                    return (
                      <li key={g.name} className="py-2.5">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <p className="font-medium">{g.name}</p>
                          {g.entries.length > 1 && (
                            <p className="text-sm font-medium text-[var(--gold)]">
                              {change === 0
                                ? "same price as first paid"
                                : change > 0
                                  ? `up ${money(change)} since ${fmtDay(first?.date ?? "")}`
                                  : `down ${money(-change)} since ${fmtDay(first?.date ?? "")}`}
                            </p>
                          )}
                        </div>
                        <p className="mt-0.5 text-sm text-[var(--dim)]">
                          {g.entries
                            .map(
                              (e) =>
                                `${money(e.pricePence)} on ${fmtDay(e.date)}`,
                            )
                            .join(" · ")}
                        </p>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
              </>
            )}

            {page === "cupboard" && (
            /* Your cupboard: the running guess at what's in stock,
               built from ticks, cupboard removals and finished shops */
            <section
              aria-label="Your cupboard"
              className="mt-8 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 sm:p-5"
            >
              <h2 className="font-serif text-2xl font-semibold">
                Your cupboard
              </h2>
              {cupboard.length === 0 ? (
                <p className="mt-1 text-sm text-[var(--dim)]">
                  Nothing tracked yet. Use "Remove already in cupboard" on
                  the shopping list, or just tick things off and finish a
                  shop — the cookbook keeps track of what's in from there.
                </p>
              ) : (
                <>
                  <p className="mt-1 text-sm text-[var(--dim)]">
                    Guesses from what you tick off, remove as in the
                    cupboard, and buy, plus what was seen in the cupboard
                    photos you sent on 29 November 2026. Wrong? Tap "Used
                    up" when something's gone — it learns from that too.
                  </p>
                  {cupboard.filter((c) => c.status === "have").length > 0 && (
                    <ul className="mt-2 divide-y divide-[var(--border)]">
                      {cupboard
                        .filter((c) => c.status === "have")
                        .map((entry) => (
                          <li
                            key={entry.id}
                            className="flex flex-wrap items-start justify-between gap-2 py-2.5"
                          >
                            <div className="min-w-0">
                              <p className="font-semibold">{entry.name}</p>
                              <p className="text-sm text-[var(--dim)]">
                                {cupboardBasis(entry.source)} ·{" "}
                                {fmtDateTime(entry.updatedAt)}
                              </p>
                              {entry.note && (
                                <p className="text-sm text-[var(--dim)]">
                                  {entry.note}
                                </p>
                              )}
                            </div>
                            <div className="flex shrink-0 gap-2">
                              <button
                                type="button"
                                aria-label={`Mark ${entry.name} as used up`}
                                onClick={() =>
                                  setCupboard.mutate({
                                    id: entry.id,
                                    status: "used_up",
                                  })
                                }
                                className="rounded-full border border-[var(--border)] px-3 py-1 text-xs font-medium text-[var(--dim)]"
                              >
                                Used up
                              </button>
                              <button
                                type="button"
                                aria-label={`Forget ${entry.name} in the cupboard tracker`}
                                onClick={() => forgetCupboard.mutate(entry.id)}
                                className="rounded-full border border-[var(--border)] px-3 py-1 text-xs font-medium text-[var(--dim)]"
                              >
                                Forget
                              </button>
                            </div>
                          </li>
                        ))}
                    </ul>
                  )}
                  {cupboard.filter((c) => c.status === "used_up").length >
                    0 && (
                    <div className="mt-4">
                      <h3 className="text-xs font-semibold tracking-wide text-[var(--dim)] uppercase">
                        Taken as used up
                      </h3>
                      <ul className="divide-y divide-[var(--border)]">
                        {cupboard
                          .filter((c) => c.status === "used_up")
                          .map((entry) => (
                            <li
                              key={entry.id}
                              className="flex flex-wrap items-start justify-between gap-2 py-2.5"
                            >
                              <div className="min-w-0">
                                <p className="font-semibold text-[var(--dim)]">
                                  {entry.name}
                                </p>
                                <p className="text-sm text-[var(--dim)]">
                                  {cupboardBasis(entry.source)} ·{" "}
                                  {fmtDateTime(entry.updatedAt)}
                                </p>
                                {entry.note && (
                                  <p className="text-sm text-[var(--dim)]">
                                    {entry.note}
                                  </p>
                                )}
                              </div>
                              <div className="flex shrink-0 gap-2">
                                <button
                                  type="button"
                                  aria-label={`Mark ${entry.name} as still in the cupboard`}
                                  onClick={() =>
                                    setCupboard.mutate({
                                      id: entry.id,
                                      status: "have",
                                    })
                                  }
                                  className="rounded-full border border-[var(--border)] px-3 py-1 text-xs font-medium text-[var(--dim)]"
                                >
                                  Still have it
                                </button>
                                <button
                                  type="button"
                                  aria-label={`Forget ${entry.name} in the cupboard tracker`}
                                  onClick={() =>
                                    forgetCupboard.mutate(entry.id)
                                  }
                                  className="rounded-full border border-[var(--border)] px-3 py-1 text-xs font-medium text-[var(--dim)]"
                                >
                                  Forget
                                </button>
                              </div>
                            </li>
                          ))}
                      </ul>
                    </div>
                  )}
                  {(setCupboard.error || forgetCupboard.error) && (
                    <p className="mt-2 text-sm text-[var(--accent)]">
                      {(setCupboard.error ?? forgetCupboard.error)?.message}
                    </p>
                  )}
                </>
              )}
            </section>
            )}

            {page === "home" && (
            /* Pick tonight's dinner — lives on the home page */
            <section aria-label="Pick tonight's dinner" className="mt-8">
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={pickTonight}
                  className="rounded-full bg-[var(--sage)] px-5 py-2.5 font-medium text-white"
                >
                  Pick tonight's dinner
                </button>
                <p className="text-sm text-[var(--dim)]">
                  A random full recipe, skipping anything already planned this
                  week. Ones you liked are favoured; ones you didn't like
                  rarely come up.
                </p>
              </div>
              {pick && (
                <button
                  type="button"
                  onClick={() => setSelectedId(pick.id)}
                  className="mt-3 flex w-full items-center gap-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3 text-left"
                >
                  <img
                    src={thumbFor(pick.title, pick.category)}
                    alt={pick.title}
                    className="h-16 w-16 rounded-lg object-cover"
                  />
                  <span>
                    <span className="block font-serif text-lg font-semibold">
                      Tonight: {pick.title}
                    </span>
                    <span className="block text-sm text-[var(--dim)]">
                      {pick.category} · tap to see the recipe
                    </span>
                  </span>
                </button>
              )}
            </section>
            )}

            {page === "recipes" && (
            <section aria-label="Recipes" className="mt-10">
              <h2 className="font-serif text-2xl font-semibold">
                Recipes{" "}
                <span className="text-base font-normal text-[var(--dim)]">
                  ({recipes.length})
                </span>
              </h2>

              <div className="mt-3 flex flex-col gap-2">
                <label className="sr-only" htmlFor="recipe-search">
                  Search by dish or ingredient
                </label>
                <input
                  id="recipe-search"
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search by dish or ingredient…"
                  className="w-full rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5"
                />
                <div className="flex flex-wrap gap-2">
                  <label className="sr-only" htmlFor="filter-category">
                    Category
                  </label>
                  <select
                    id="filter-category"
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm"
                  >
                    {CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {c === "All" ? "All categories" : c}
                      </option>
                    ))}
                  </select>
                  <label className="sr-only" htmlFor="filter-source">
                    Source
                  </label>
                  <select
                    id="filter-source"
                    value={platform}
                    onChange={(e) => setPlatform(e.target.value)}
                    className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm"
                  >
                    <option value="All">All sources</option>
                    <option value="Facebook">Facebook</option>
                    <option value="Instagram">Instagram</option>
                    <option value="Pinterest">Pinterest</option>
                    <option value="Meal plan">Meal plan</option>
                  </select>
                  <label className="sr-only" htmlFor="filter-type">
                    Recipe type
                  </label>
                  <select
                    id="filter-type"
                    value={completeness}
                    onChange={(e) => setCompleteness(e.target.value)}
                    className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm"
                  >
                    <option value="All">Full, partial &amp; links</option>
                    <option value="full">Full recipe</option>
                    <option value="ingredients-only">Ingredients only</option>
                    <option value="link-only">Link only</option>
                  </select>
                  <label className="sr-only" htmlFor="sort-recipes">
                    Sort recipes
                  </label>
                  <select
                    id="sort-recipes"
                    value={sort}
                    onChange={(e) => setSort(e.target.value as SortKey)}
                    className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm"
                  >
                    <option value="az">A–Z</option>
                    <option value="za">Z–A</option>
                    <option value="recent">Recently saved</option>
                    <option value="oldest">Oldest added</option>
                    <option value="least-eaten">Least recently eaten</option>
                    <option value="most-eaten">Most recently eaten</option>
                    <option value="liked-first">Liked first</option>
                  </select>
                </div>
              </div>

              {filtered.length === 0 ? (
                <p className="mt-6 text-[var(--dim)]">
                  No recipes match that — try a different search or filter.
                </p>
              ) : (
                <ul className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {filtered.map((r) => (
                    <li
                      key={r.id}
                      className="overflow-hidden rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]"
                    >
                      <button
                        type="button"
                        onClick={() => setSelectedId(r.id)}
                        className="block w-full text-left"
                        aria-label={`View recipe: ${r.title}`}
                      >
                        <img
                          src={thumbFor(r.title, r.category)}
                          alt={r.title}
                          className="h-36 w-full object-cover"
                          loading="lazy"
                        />
                        <span className="block p-3 pb-1">
                          <span className="block font-serif text-lg leading-snug font-semibold">
                            {r.title}
                          </span>
                          <span className="mt-1 block text-sm text-[var(--dim)]">
                            {r.category} · {completenessLabel(r)}
                          </span>
                          <span className="block text-sm text-[var(--dim)]">
                            Last ate: {fmtDate(r.lastAte)}
                          </span>
                          {r.rating === "liked" && (
                            <span className="block text-sm font-medium text-[var(--sage)]">
                              You liked this
                            </span>
                          )}
                          {r.rating === "disliked" && (
                            <span className="block text-sm font-medium text-[var(--accent)]">
                              You didn't like this — rarely suggested
                            </span>
                          )}
                        </span>
                      </button>
                      <div className="flex gap-2 px-3 pb-3">
                        <button
                          type="button"
                          onClick={() =>
                            setLastAte.mutate({
                              recipeId: r.id,
                              date: todayIso(),
                            })
                          }
                          className="rounded-full bg-[var(--accent-soft)] px-3 py-1.5 text-sm font-medium text-[var(--accent)]"
                        >
                          I ate this
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            addToWeek.mutate({ recipeId: r.id, day: "" })
                          }
                          className="rounded-full border border-[var(--border)] px-3 py-1.5 text-sm font-medium"
                        >
                          + This week
                        </button>
                      </div>
                      <div className="flex items-center gap-2 px-3 pb-3">
                        <label
                          htmlFor={`card-last-ate-${r.id}`}
                          className="text-xs text-[var(--dim)]"
                        >
                          Ate it earlier?
                        </label>
                        <input
                          id={`card-last-ate-${r.id}`}
                          type="date"
                          max={todayIso()}
                          onChange={(e) => {
                            const v = e.target.value;
                            if (v && v <= todayIso()) {
                              setLastAte.mutate({ recipeId: r.id, date: v });
                              e.target.value = "";
                            }
                          }}
                          className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs"
                        />
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              <p className="mt-8 text-sm text-[var(--dim)]">
                Saved-post counts: Facebook handed back 229 of 288 saves and
                Instagram 636 of 967 when the cookbook was built, so a few
                saved recipes may not have come back yet. The 69 recipes from
                your Pinterest meal-prep board are in as link-only entries.
                New saves are picked up by the weekly check on Sundays.
              </p>
            </section>
            )}
          </>
        )}
      </main>

      {selected && (
        <RecipeDetail
          recipe={selected}
          inWeek={weekTitles.has(selected.title.toLowerCase())}
          copied={copied}
          setCopied={setCopied}
          onClose={() => setSelectedId(null)}
          onAteToday={() =>
            setLastAte.mutate({ recipeId: selected.id, date: todayIso() })
          }
          onSetLastAte={(date) =>
            setLastAte.mutate({ recipeId: selected.id, date })
          }
          onClearLastAte={() =>
            setLastAte.mutate({ recipeId: selected.id, date: null })
          }
          onAddToWeek={(day) =>
            addToWeek.mutate({ recipeId: selected.id, day })
          }
          onRate={(rating) =>
            setRating.mutate({ recipeId: selected.id, rating })
          }
        />
      )}
    </div>
  );
}

function ShoppingRow({
  item,
  recipes,
  onOpenRecipe,
  onToggle,
  onSetHave,
  onMoveSome,
  onRemove,
  onPrice,
  onEdit,
  onRequestCheck,
  checkPending,
  selectMode,
  selected,
  onSelectChange,
}: {
  item: ShoppingItem;
  recipes: Recipe[];
  onOpenRecipe: (recipeId: number) => void;
  onToggle: (ticked: boolean) => void;
  onSetHave: (haveQty: number) => void;
  onMoveSome: (haveQty: number) => void;
  onRemove: () => void;
  onPrice: (pricePence: number | null) => void;
  onEdit: (v: {
    name: string;
    category: ShopGroup | "";
    detail: string;
    pricePence: number | null;
    qty: number | null;
    unit: string;
  }) => void;
  onRequestCheck: () => void;
  checkPending: boolean;
  selectMode: boolean;
  selected: boolean;
  onSelectChange: (selected: boolean) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [priceError, setPriceError] = useState("");
  const [asking, setAsking] = useState(false);
  const [haveDraft, setHaveDraft] = useState("");
  const [haveError, setHaveError] = useState("");
  const [showDetail, setShowDetail] = useState(false);
  const [editingItem, setEditingItem] = useState(false);
  const [editName, setEditName] = useState("");
  const [editCategory, setEditCategory] = useState<ShopGroup | "">("");
  const [editDetail, setEditDetail] = useState("");
  const [editQty, setEditQty] = useState("");
  const [editUnit, setEditUnit] = useState("");
  const [editPrice, setEditPrice] = useState("");
  const [editError, setEditError] = useState("");

  const savePrice = () => {
    const p = draft.trim().replace(/^£/, "");
    if (!p) {
      onPrice(null);
      setEditing(false);
      return;
    }
    const val = Number.parseFloat(p);
    if (Number.isNaN(val) || val < 0) {
      setPriceError("Enter an amount like 1.85.");
      return;
    }
    setPriceError("");
    onPrice(Math.round(val * 100));
    setEditing(false);
  };

  const partial = isPartial(item);
  const counted = item.qty != null && item.qty > 0;

  const openEdit = () => {
    setEditName(item.name);
    setEditCategory(
      (SHOP_GROUPS as readonly string[]).includes(item.category)
        ? (item.category as ShopGroup)
        : "",
    );
    setEditDetail(item.detail);
    setEditQty(item.qty != null ? String(item.qty) : "");
    setEditUnit(item.unit);
    setEditPrice(
      item.pricePence != null ? (item.pricePence / 100).toFixed(2) : "",
    );
    setEditError("");
    setEditingItem(true);
  };

  const saveEdit = () => {
    const name = editName.trim();
    if (!name) {
      setEditError("Give the item a name first.");
      return;
    }
    let qty: number | null = null;
    if (editQty.trim()) {
      const val = Number.parseFloat(editQty.trim());
      if (Number.isNaN(val) || val < 0) {
        setEditError("Quantity needs to be a number, or left blank.");
        return;
      }
      qty = val;
    }
    let pricePence: number | null = null;
    const p = editPrice.trim().replace(/^£/, "");
    if (p) {
      const val = Number.parseFloat(p);
      if (Number.isNaN(val) || val < 0) {
        setEditError("Price needs to be an amount like 1.85, or left blank.");
        return;
      }
      pricePence = Math.round(val * 100);
    }
    setEditError("");
    onEdit({
      name,
      category: editCategory,
      detail: editDetail.trim(),
      pricePence,
      qty,
      unit: qty != null ? editUnit.trim() : "",
    });
    setEditingItem(false);
  };

  const openAsk = () => {
    setHaveDraft(item.haveQty > 0 ? String(item.haveQty) : "");
    setHaveError("");
    setAsking(true);
  };

  const saveHave = () => {
    if (item.qty == null) return;
    const val = Number.parseFloat(haveDraft.trim());
    if (haveDraft.trim() === "" || Number.isNaN(val) || val < 0) {
      setHaveError(
        `Enter how many you have, from 0 to ${qtyLabel(item.qty, item.unit)}.`,
      );
      return;
    }
    if (val > item.qty) {
      setHaveError(
        `That's more than the ${qtyLabel(item.qty, item.unit)} on the list.`,
      );
      return;
    }
    setHaveError("");
    // In cupboard mode the amount moves into the cupboard instead of
    // just being noted on the line (all of it takes the line off the
    // list); on the plain list it is recorded as already had, which
    // also files it in the cupboard.
    if (selectMode) onMoveSome(val);
    else onSetHave(val);
    setAsking(false);
  };

  return (
    <li
      onClick={
        selectMode
          ? (e) => {
              // In cupboard mode, tapping anywhere on the line selects
              // it — except on the line's own controls (the checkbox
              // toggles itself; the "have some" prompt has its own
              // buttons and inputs) and while the prompt is open.
              if (asking) return;
              const target = e.target as HTMLElement;
              if (
                target.closest("input, button, a, select, textarea, label")
              )
                return;
              onSelectChange(!selected);
            }
          : undefined
      }
      className={`flex items-start gap-3 py-2.5${
        selectMode ? " cursor-pointer" : ""
      }${selectMode && selected ? " bg-[var(--accent-soft)]" : ""}`}
    >
      {selectMode ? (
        <input
          type="checkbox"
          checked={selected}
          onChange={(e) => onSelectChange(e.target.checked)}
          aria-label={`Select ${item.name} as already in the cupboard`}
          className="mt-1 h-6 w-6 shrink-0 accent-[#9a2a1b]"
        />
      ) : (
        <input
          type="checkbox"
          checked={item.ticked}
          ref={(el) => {
            if (el) el.indeterminate = partial;
          }}
          onChange={(e) => onToggle(e.target.checked)}
          aria-label={`Tick off ${item.name}`}
          className="mt-1 h-6 w-6 shrink-0 accent-[#9a2a1b]"
        />
      )}
      <div className="min-w-0 flex-1">
        {item.detail ? (
          <>
            <p
              className={
                item.ticked
                  ? "font-semibold text-[var(--dim)] line-through"
                  : "font-semibold"
              }
            >
              {item.detail}
            </p>
            <p
              className={
                item.ticked
                  ? "text-sm text-[var(--dim)] line-through"
                  : "text-sm text-[var(--dim)]"
              }
            >
              {item.name}
              {item.pantry ? " · pantry staple" : ""}
            </p>
          </>
        ) : (
          <p
            className={
              item.ticked
                ? "text-[var(--dim)] line-through"
                : "font-semibold"
            }
          >
            {item.name}
            {item.pantry ? (
              <span className="text-sm font-normal text-[var(--dim)]">
                {" "}
                · pantry staple
              </span>
            ) : null}
          </p>
        )}
        {partial && item.qty != null && (
          <p className="text-sm font-medium text-[var(--gold)]">
            You have {qtyLabel(item.haveQty, item.unit)} of{" "}
            {qtyLabel(item.qty, item.unit)} —{" "}
            {qtyLabel(item.remainingQty ?? 0, item.unit)} still to buy
            {item.pricePence != null &&
              ` · ${money(remainingPence(item))} of ${money(item.pricePence)} left to pay`}
          </p>
        )}
        {item.cupboardHint && !selectMode && (
          <p className="text-sm font-medium text-[var(--sage)]">
            {cupboardHintText(item.cupboardHint)}
          </p>
        )}
        {!asking && selectMode && counted && (
          <div className="mt-0.5 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={openAsk}
              aria-label={`Set how many of ${item.name} you already have in the cupboard`}
              className="rounded-full border border-[var(--border)] px-3 py-1 text-xs font-medium text-[var(--dim)]"
            >
              {item.haveQty > 0
                ? "Change how many you have"
                : "Have some already?"}
            </button>
          </div>
        )}
        {!asking && !editingItem && !selectMode && (
          <div className="mt-0.5 flex flex-wrap gap-2">
            {counted && (
              <button
                type="button"
                onClick={openAsk}
                aria-label={`Set how many of ${item.name} you already have`}
                className="rounded-full border border-[var(--border)] px-3 py-1 text-xs font-medium text-[var(--dim)]"
              >
                {item.haveQty > 0
                  ? "Change how many you have"
                  : "Have some already?"}
              </button>
            )}
            {(item.forDish || item.manual) && (
              <button
                type="button"
                onClick={() => setShowDetail((d) => !d)}
                aria-expanded={showDetail}
                aria-label={
                  showDetail
                    ? `Hide what ${item.name} is for`
                    : `Show what ${item.name} is for`
                }
                className="rounded-full border border-[var(--border)] px-3 py-1 text-xs font-medium text-[var(--dim)]"
              >
                {showDetail ? "Less detail" : "More detail"}
              </button>
            )}
            <button
              type="button"
              onClick={openEdit}
              aria-label={`Edit ${item.name}`}
              className="rounded-full border border-[var(--border)] px-3 py-1 text-xs font-medium text-[var(--dim)]"
            >
              Edit
            </button>
          </div>
        )}
        {editingItem && !selectMode && (
          <div className="mt-1.5 rounded-lg bg-[var(--surface-alt)] px-3 py-2.5">
            <div>
              <label
                htmlFor={`edit-name-${item.id}`}
                className="text-sm font-medium"
              >
                Item
              </label>
              <input
                id={`edit-name-${item.id}`}
                {...FIELDS.updateShoppingItem.name}
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                className="mt-0.5 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5"
              />
            </div>
            <div className="mt-2">
              <label
                htmlFor={`edit-category-${item.id}`}
                className="text-sm font-medium"
              >
                Category
              </label>
              <select
                id={`edit-category-${item.id}`}
                value={editCategory}
                onChange={(e) =>
                  setEditCategory(e.target.value as ShopGroup | "")
                }
                className="mt-0.5 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5"
              >
                <option value="">Automatic</option>
                {SHOP_GROUPS.map((g) => (
                  <option key={g} value={g}>
                    {g}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-sm text-[var(--dim)]">
                {editCategory
                  ? `This item will sit under ${editCategory}.`
                  : `Automatic puts it under ${itemGroup(item)}.`}
              </p>
            </div>
            <div className="mt-2">
              <label
                htmlFor={`edit-detail-${item.id}`}
                className="text-sm font-medium"
              >
                ASDA product
              </label>
              <input
                id={`edit-detail-${item.id}`}
                {...FIELDS.updateShoppingItem.detail}
                value={editDetail}
                onChange={(e) => setEditDetail(e.target.value)}
                placeholder="No ASDA product yet"
                className="mt-0.5 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5"
              />
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              <div>
                <label
                  htmlFor={`edit-qty-${item.id}`}
                  className="text-sm font-medium"
                >
                  Quantity
                </label>
                <input
                  id={`edit-qty-${item.id}`}
                  {...FIELDS.updateShoppingItem.qty}
                  inputMode="decimal"
                  value={editQty}
                  onChange={(e) => setEditQty(e.target.value)}
                  placeholder="—"
                  className="mt-0.5 w-24 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5"
                />
              </div>
              <div>
                <label
                  htmlFor={`edit-unit-${item.id}`}
                  className="text-sm font-medium"
                >
                  Unit
                </label>
                <input
                  id={`edit-unit-${item.id}`}
                  {...FIELDS.updateShoppingItem.unit}
                  value={editUnit}
                  onChange={(e) => setEditUnit(e.target.value)}
                  placeholder="g, ml, tins…"
                  className="mt-0.5 w-24 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5"
                />
              </div>
              <div>
                <label
                  htmlFor={`edit-price-${item.id}`}
                  className="text-sm font-medium"
                >
                  Price (£)
                </label>
                <input
                  id={`edit-price-${item.id}`}
                  inputMode="decimal"
                  value={editPrice}
                  onChange={(e) => setEditPrice(e.target.value)}
                  placeholder="1.85"
                  className="mt-0.5 w-24 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5"
                />
              </div>
            </div>
            {editError && (
              <p className="mt-2 text-sm text-[var(--accent)]">{editError}</p>
            )}
            <div className="mt-2.5 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={saveEdit}
                className="rounded-full bg-[var(--accent)] px-4 py-1.5 text-sm font-medium text-white"
              >
                Save
              </button>
              <button
                type="button"
                aria-label="Cancel editing this item"
                onClick={() => setEditingItem(false)}
                className="rounded-full border border-[var(--border)] px-3 py-1.5 text-sm"
              >
                Cancel
              </button>
            </div>
          </div>
        )}
        {showDetail && !selectMode && (
          <div className="mt-1.5 rounded-lg bg-[var(--surface-alt)] px-3 py-2 text-sm">
            {item.forDish ? (
              <>
                <p className="font-medium">For this week's:</p>
                <ul className="mt-0.5 list-inside list-disc">
                  {item.forDish.split(", ").map((dish) => {
                    const dishRecipe = recipeForTitle(recipes, dish);
                    return (
                      <li key={dish}>
                        {dishRecipe ? (
                          <button
                            type="button"
                            onClick={() => onOpenRecipe(dishRecipe.id)}
                            aria-label={`View recipe: ${dish}`}
                            className="font-medium text-[var(--accent)] underline underline-offset-2"
                          >
                            {dish}
                          </button>
                        ) : (
                          dish
                        )}
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : (
              <p>An extra you added — not for a dish in this week's plan.</p>
            )}
          </div>
        )}
        {asking && item.qty != null && (
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <label
              htmlFor={`have-${item.id}`}
              className="text-sm font-medium"
            >
              How many do you already have? (of{" "}
              {qtyLabel(item.qty, item.unit)})
            </label>
            {selectMode && (
              <p className="w-full text-sm text-[var(--dim)]">
                That amount moves into the cupboard — the rest stays on
                the list.
              </p>
            )}
            <input
              id={`have-${item.id}`}
              {...FIELDS.setItemHaveQty.haveQty}
              inputMode="decimal"
              value={haveDraft}
              onChange={(e) => setHaveDraft(e.target.value)}
              placeholder="0"
              className="w-20 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5"
            />
            <button
              type="button"
              onClick={saveHave}
              className="rounded-full bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-white"
            >
              Save
            </button>
            <button
              type="button"
              onClick={() => {
                if (item.qty == null) return;
                if (selectMode) onMoveSome(item.qty);
                else onSetHave(item.qty);
                setAsking(false);
              }}
              className="rounded-full bg-[var(--accent-soft)] px-3 py-1.5 text-sm font-medium text-[var(--accent)]"
            >
              I have all of it
            </button>
            <button
              type="button"
              aria-label="Cancel setting how many you have"
              onClick={() => setAsking(false)}
              className="rounded-full border border-[var(--border)] px-3 py-1.5 text-sm"
            >
              ✕
            </button>
          </div>
        )}
        {haveError && (
          <p className="text-sm text-[var(--accent)]">{haveError}</p>
        )}
        {!selectMode &&
          (item.priceCheckPending ? (
            <p className="text-sm font-medium text-[var(--gold)]">
              Price check requested — Muse is re-checking this at ASDA, the
              new price will land here shortly.
            </p>
          ) : (
            item.priceCheckedAt && (
              <p className="text-sm text-[var(--dim)]">
                ASDA price checked {fmtDateTime(item.priceCheckedAt)}
              </p>
            )
          ))}
        {priceError && (
          <p className="text-sm text-[var(--accent)]">{priceError}</p>
        )}
      </div>
      {!selectMode && editing ? (
        <span className="flex items-center gap-1">
          <label className="sr-only" htmlFor={`price-${item.id}`}>
            Price for {item.name} in pounds
          </label>
          <input
            id={`price-${item.id}`}
            inputMode="decimal"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="1.85"
            className="w-20 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5"
          />
          <button
            type="button"
            onClick={savePrice}
            className="rounded-full bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-white"
          >
            Save
          </button>
          <button
            type="button"
            aria-label="Cancel price edit"
            onClick={() => setEditing(false)}
            className="rounded-full border border-[var(--border)] px-3 py-1.5 text-sm"
          >
            ✕
          </button>
        </span>
      ) : !selectMode ? (
        <span className="flex shrink-0 flex-col items-end gap-1">
          <button
            type="button"
            aria-label={
              item.pricePence != null
                ? `Price for ${item.name}: ${money(item.pricePence)}. Tap to change`
                : `Add an ASDA price for ${item.name}`
            }
            onClick={() => {
              setDraft(
                item.pricePence != null
                  ? (item.pricePence / 100).toFixed(2)
                  : "",
              );
              setEditing(true);
            }}
            className="rounded-full bg-[var(--surface-alt)] px-3 py-1.5 text-sm font-semibold text-[var(--gold)]"
          >
            {item.pricePence != null ? money(item.pricePence) : "Add price"}
          </button>
          <button
            type="button"
            aria-label={`Refresh the ASDA price for ${item.name}`}
            onClick={onRequestCheck}
            disabled={item.priceCheckPending || checkPending}
            className="rounded-full border border-[var(--border)] px-3 py-1 text-xs font-medium text-[var(--dim)] disabled:opacity-60"
          >
            {item.priceCheckPending ? "Checking…" : "↻ Refresh price"}
          </button>
        </span>
      ) : null}
      {!selectMode && (
        <button
          type="button"
          aria-label={`Remove ${item.name} from the shopping list`}
          onClick={onRemove}
          className="shrink-0 px-2 py-1 text-lg text-[var(--dim)]"
        >
          ×
        </button>
      )}
    </li>
  );
}

const DAYS = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
];

function RecipeDetail({
  recipe,
  inWeek,
  copied,
  setCopied,
  onClose,
  onAteToday,
  onSetLastAte,
  onClearLastAte,
  onAddToWeek,
  onRate,
}: {
  recipe: Recipe;
  inWeek: boolean;
  copied: string;
  setCopied: (v: string) => void;
  onClose: () => void;
  onAteToday: () => void;
  onSetLastAte: (date: string) => void;
  onClearLastAte: () => void;
  onAddToWeek: (day: string) => void;
  onRate: (rating: Rating) => void;
}) {
  const [day, setDay] = useState("Monday");
  const [pastDate, setPastDate] = useState("");
  const [pastDateError, setPastDateError] = useState("");

  const savePastDate = () => {
    if (!pastDate) {
      setPastDateError("Pick a date first.");
      return;
    }
    if (pastDate > todayIso()) {
      setPastDateError("That date is in the future — last ate can only be today or earlier.");
      return;
    }
    setPastDateError("");
    onSetLastAte(pastDate);
    setPastDate("");
  };

  const flash = async (key: string, text: string) => {
    if (await copyText(text)) {
      setCopied(key);
      window.setTimeout(() => setCopied(""), 2000);
    }
  };

  const fullText = [
    recipe.title,
    "",
    "Ingredients",
    ...recipe.ingredients.map((i) => `- ${i}`),
    "",
    "Method",
    ...recipe.method.map((s, i) => `${i + 1}. ${s}`),
    recipe.sourceUrl ? `\nSource: ${recipe.sourceUrl}` : "",
  ].join("\n");

  return (
    <div
      className="fixed inset-0 z-50 overflow-y-auto bg-black/50"
      role="dialog"
      aria-modal="true"
      aria-label={recipe.title}
      onClick={onClose}
    >
      <div
        className="mx-auto my-4 w-[min(94vw,42rem)] rounded-[var(--radius)] bg-[var(--surface)] text-[var(--text)] shadow-xl sm:my-8"
        onClick={(e) => e.stopPropagation()}
      >
        <img
          src={thumbFor(recipe.title, recipe.category)}
          alt={recipe.title}
          className="h-52 w-full rounded-t-[var(--radius)] object-cover"
        />
        <div className="p-4 sm:p-6">
          <div className="flex items-start justify-between gap-3">
            <h3 className="font-serif text-2xl leading-snug font-semibold">
              {recipe.title}
            </h3>
            <button
              type="button"
              aria-label="Close recipe"
              onClick={onClose}
              className="rounded-full border border-[var(--border)] px-3 py-1 text-lg"
            >
              ✕
            </button>
          </div>
          <p className="mt-1 text-sm text-[var(--dim)]">
            {recipe.category} · {completenessLabel(recipe)}
            {recipe.sourceName ? ` · ${recipe.sourceName}` : ""}
            {recipe.platform ? ` · saved on ${recipe.platform}` : ""}
          </p>
          <p className="mt-1 text-sm">
            Last ate: <strong>{fmtDate(recipe.lastAte)}</strong>
          </p>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="text-sm text-[var(--dim)]">Did you like it?</span>
            <button
              type="button"
              aria-pressed={recipe.rating === "liked"}
              onClick={() =>
                onRate(recipe.rating === "liked" ? "" : "liked")
              }
              className={
                recipe.rating === "liked"
                  ? "rounded-full bg-[var(--sage)] px-4 py-2 text-sm font-medium text-white"
                  : "rounded-full border border-[var(--border)] px-4 py-2 text-sm font-medium"
              }
            >
              I liked this
            </button>
            <button
              type="button"
              aria-pressed={recipe.rating === "disliked"}
              onClick={() =>
                onRate(recipe.rating === "disliked" ? "" : "disliked")
              }
              className={
                recipe.rating === "disliked"
                  ? "rounded-full bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white"
                  : "rounded-full border border-[var(--border)] px-4 py-2 text-sm font-medium"
              }
            >
              I didn't like this
            </button>
          </div>
          {recipe.rating === "disliked" && (
            <p className="mt-1 text-sm text-[var(--dim)]">
              Noted — this one will only rarely be suggested again.
            </p>
          )}

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onAteToday}
              className="rounded-full bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white"
            >
              I ate this
            </button>
            {recipe.lastAte && (
              <button
                type="button"
                onClick={onClearLastAte}
                className="rounded-full border border-[var(--border)] px-4 py-2 text-sm"
              >
                Clear last-ate
              </button>
            )}
            <label className="sr-only" htmlFor="week-day">
              Day of the week
            </label>
            <select
              id="week-day"
              value={day}
              onChange={(e) => setDay(e.target.value)}
              className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm"
            >
              {DAYS.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => onAddToWeek(day)}
              className="rounded-full border border-[var(--border)] px-4 py-2 text-sm font-medium"
            >
              {inWeek ? "Add again this week" : "+ This week"}
            </button>
          </div>

          <div className="mt-3">
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor="last-ate-date" className="text-sm text-[var(--dim)]">
                Missed a day? Set the date you ate it:
              </label>
              <input
                id="last-ate-date"
                type="date"
                value={pastDate}
                max={todayIso()}
                onChange={(e) => {
                  setPastDate(e.target.value);
                  setPastDateError("");
                }}
                className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm"
              />
              <button
                type="button"
                onClick={savePastDate}
                className="rounded-full border border-[var(--border)] px-4 py-2 text-sm font-medium"
              >
                Save date
              </button>
            </div>
            {pastDateError && (
              <p className="mt-1 text-sm text-[var(--accent)]">{pastDateError}</p>
            )}
          </div>

          {recipe.ingredients.length > 0 && (
            <>
              <h4 className="mt-5 font-serif text-lg font-semibold">
                Ingredients
              </h4>
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {recipe.ingredients.map((ing, i) => (
                  <li key={i}>{ing}</li>
                ))}
              </ul>
              <button
                type="button"
                onClick={() =>
                  flash("ingredients", recipe.ingredients.join("\n"))
                }
                className="mt-2 rounded-full border border-[var(--border)] px-4 py-1.5 text-sm"
              >
                {copied === "ingredients"
                  ? "Copied ✓"
                  : "Copy ingredients"}
              </button>
            </>
          )}

          {recipe.method.length > 0 && (
            <>
              <h4 className="mt-5 font-serif text-lg font-semibold">Method</h4>
              <ol className="mt-1 list-decimal space-y-2 pl-5">
                {recipe.method.map((step, i) => (
                  <li key={i}>{step}</li>
                ))}
              </ol>
            </>
          )}

          {recipe.ingredients.length === 0 && recipe.method.length === 0 && (
            <p className="mt-4 text-[var(--dim)]">
              The recipe itself lives at the source — the saved post didn't
              include the text.
            </p>
          )}

          {recipe.notes && (
            <p className="mt-4 text-sm text-[var(--dim)]">{recipe.notes}</p>
          )}

          <div className="mt-5 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => flash("recipe", fullText)}
              className="rounded-full border border-[var(--border)] px-4 py-2 text-sm font-medium"
            >
              {copied === "recipe" ? "Copied ✓" : "Copy recipe"}
            </button>
            {recipe.sourceUrl && (
              <a
                href={recipe.sourceUrl}
                target="_blank"
                rel="noreferrer"
                className="rounded-full bg-[var(--accent-soft)] px-4 py-2 text-sm font-medium text-[var(--accent)]"
              >
                View original
              </a>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
