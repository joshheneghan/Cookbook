// Actions for the Cookbook artifact.
//
// The cookbook is a saving app: recipes, the "This week's food" plan,
// last-ate logs and the tick-off shopping list all persist in ctx.db, so
// ticks and plans survive reloads and sync between Josh's phone and PC.
//
// Prices: shopping items carry pricePence, null until a real ASDA price is
// supplied by the weekly price check (set_item_prices) or a manual edit in
// the UI. Totals only ever sum priced items — prices are never guessed.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import {
SEED_PRICES,
SEED_PRICES_NOTE,
SEED_RECIPES,
SEED_WEEK,
} from "./seedData";

const dateRe = /^\d{4}-\d{2}-\d{2}$/;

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
  forDish: z.string(),
  detail: z.string(),
  pantry: z.boolean(),
  pricePence: z.number().nullable(),
  ticked: z.boolean(),
  manual: z.boolean(),
});

const cookbookResponse = z.object({
  seeded: z.boolean(),
  weekOf: z.string().nullable(),
  weekTotalPence: z.number(),
  pricesNote: z.string().nullable(),
  recipes: z.array(recipeOut),
  weekMeals: z.array(weekMealOut),
  shoppingItems: z.array(shoppingItemOut),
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

async function loadCookbook(ctx: Ctx): Promise<CookbookResponse> {
  const db = ctx.db<typeof schema>();
  const [recipeRows, weekRows, itemRows, metaRows] = await Promise.all([
    db.select().from(schema.recipes).orderBy(asc(schema.recipes.title)),
    db.select().from(schema.weekMeals).orderBy(asc(schema.weekMeals.sortOrder), asc(schema.weekMeals.id)),
    db.select().from(schema.shoppingItems).orderBy(asc(schema.shoppingItems.ticked), asc(schema.shoppingItems.sortOrder), asc(schema.shoppingItems.id)),
    db.select().from(schema.meta),
  ]);
  const weekOf = metaRows.find((m) => m.key === "week_of")?.value ?? null;
  const pricesNote = metaRows.find((m) => m.key === "prices_note")?.value ?? null;
  // The week's dinner cost: the sum of every priced item on the list,
  // ticked or not. Ticking an item off never changes it — it only moves
  // the still-to-buy figure. It is stored in meta (week_total_pence) so
  // the headline figure is a saved value, refreshed here whenever the
  // priced items themselves change.
  const weekTotalPence = itemRows.reduce((sum, i) => sum + (i.pricePence ?? 0), 0);
  const storedTotal = metaRows.find((m) => m.key === "week_total_pence")?.value ?? null;
  if (storedTotal !== String(weekTotalPence)) {
    await db
      .insert(schema.meta)
      .values({ key: "week_total_pence", value: String(weekTotalPence) })
      .onConflictDoUpdate({
        target: schema.meta.key,
        set: { value: String(weekTotalPence) },
      });
  }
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
    shoppingItems: itemRows.map((i) => ({
      id: i.id,
      name: i.name,
      forDish: i.forDish,
      detail: i.detail,
      pantry: i.pantry === 1,
      pricePence: i.pricePence,
      ticked: i.ticked === 1,
      manual: i.manual === 1,
    })),
  };
}

// Rebuild the non-manual shopping items from the current week plan's
// ingredients, preserving ticks and prices of items that survive (matched
// by normalised name), then renumber sort order.
async function rebuildShoppingFromWeek(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const [weekRows, recipeRows, itemRows] = await Promise.all([
    db.select().from(schema.weekMeals).orderBy(asc(schema.weekMeals.sortOrder), asc(schema.weekMeals.id)),
    db.select().from(schema.recipes),
    db.select().from(schema.shoppingItems),
  ]);
  const byId = new Map(recipeRows.map((r) => [r.id, r]));
  const byTitle = new Map(recipeRows.map((r) => [r.title.toLowerCase(), r]));
  const existingByKey = new Map(
    itemRows.filter((i) => i.manual === 0).map((i) => [normaliseName(i.name), i]),
  );

  const wanted = new Map<string, { name: string; dishes: Set<string> }>();
  for (const meal of weekRows) {
    const recipe =
      (meal.recipeId != null ? byId.get(meal.recipeId) : undefined) ??
      byTitle.get(meal.title.toLowerCase());
    if (!recipe) continue;
    for (const raw of parseList(recipe.ingredients)) {
      const name = raw.trim();
      if (!name) continue;
      const key = normaliseName(name);
      const entry = wanted.get(key) ?? { name, dishes: new Set<string>() };
      entry.dishes.add(recipe.title);
      wanted.set(key, entry);
    }
  }

  const statements: BatchItem<"sqlite">[] = [
    db.delete(schema.shoppingItems).where(eq(schema.shoppingItems.manual, 0)),
  ];
  let order = 0;
  for (const [key, entry] of wanted) {
    const prev = existingByKey.get(key);
    statements.push(
      db.insert(schema.shoppingItems).values({
        name: entry.name,
        forDish: [...entry.dishes].join(", "),
        detail: prev?.detail ?? "",
        pantry: prev?.pantry ?? 0,
        pricePence: prev?.pricePence ?? null,
        ticked: prev?.ticked ?? 0,
        manual: 0,
        sortOrder: order++,
      }),
    );
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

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
                  // in the app.
                  ...(r.last_ate != null ? { lastAte: r.last_ate } : {}),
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
                lastAte: r.last_ate,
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
          lastAte: r.last_ate,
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
        const seed = SEED_PRICES[normaliseName(item.name)];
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

  toggleShoppingItem: defineAction({
    description: "Ticks or unticks one shopping list item; the still-to-buy total updates from the returned state.",
    request: z.object({ id: z.number().int().positive(), ticked: z.boolean() }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.shoppingItems)
        .set({ ticked: args.ticked ? 1 : 0 })
        .where(eq(schema.shoppingItems.id, args.id));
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
        .set({ pricePence: args.pricePence })
        .where(eq(schema.shoppingItems.id, args.id));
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
            })
            .where(eq(schema.shoppingItems.id, item.id)),
        );
        updated++;
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      if (updated > 0) ctx.invalidateQueries();
      return { updated };
    },
  }),

  untickAll: defineAction({
    description: "Unticks every shopping list item, e.g. at the start of a new shop.",
    request: z.object({}),
    response: okResponse,
    async handler(ctx): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      await db.update(schema.shoppingItems).set({ ticked: 0 });
      ctx.invalidateQueries();
      return OK;
    },
  }),

  setLastAte: defineAction({
    description: "Sets (or clears, with null) the last-ate date of a recipe, matched by recipe id or exact title.",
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
      await db
        .update(schema.recipes)
        .set({ lastAte: args.date })
        .where(eq(schema.recipes.id, id));
      ctx.invalidateQueries();
      return OK;
    },
  }),

  addToWeek: defineAction({
    description: "Adds a recipe to this week's food plan on a given day and rebuilds the shopping list from the week's ingredients.",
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
      ctx.invalidateQueries();
      return OK;
    },
  }),

  removeFromWeek: defineAction({
    description: "Removes one meal from this week's food plan and rebuilds the shopping list.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.weekMeals).where(eq(schema.weekMeals.id, args.id));
      await rebuildShoppingFromWeek(ctx);
      ctx.invalidateQueries();
      return OK;
    },
  }),

  setWeekPlan: defineAction({
    description: "Replaces this week's food plan wholesale (used by the Sunday meal-planning check-in), sets the week_of label, and rebuilds the shopping list from the planned dishes' ingredients.",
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
      ctx.invalidateQueries();
      return { meals: args.meals.length };
    },
  }),

  addRecipe: defineAction({
    description: "Adds a new recipe (from a newly saved post or a meal Josh names). Dedupes on title + source URL: an existing match is returned unchanged.",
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
          lastAte: args.lastAte,
          notes: args.notes,
        })
        .returning({ id: schema.recipes.id });
      const inserted = result[0];
      if (!inserted) throw new Error("addRecipe: insert returned no rows");
      ctx.invalidateQueries();
      return { id: inserted.id, created: true };
    },
  }),
} satisfies ActionsModule;
