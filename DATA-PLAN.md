# Data Plan

## Context provenance
- `Go through my Instagram and Facebook and turn any recipes I've saved in to a little cookbook, keep the cook book updated when I save something new` (verbatim build request; the 51 original saves plus 2 meal-plan additions are the core corpus)
- `if I say what were gonna eat, it would be nice for you to add them to the recipe book (maybe have a key that's like, last ate), and also a section that's "this week's food" and also a shopping list I can click items off of` (verbatim build request; drives last-ate, week plan and shopping list)
- `Also can you add a thumbnail as well so I can see what the food looks like?` (verbatim build request; drives per-dish food photos)
- `Yes, rebuild it so ticking updates the total` (verbatim build request, accepting the assistant proposal below; the whole point of this rebuild)
- `I can rebuild it as an app that saves instead: every shopping list item would carry its ASDA price, ticking one off would drop it from the total straight away, and it would remember your ticks on your phone and PC. All 53 recipes, the last-ate dates and this week's food would carry over` (assistant proposal explicitly accepted by the current request)
- `~/workspace/cookbook/rebuild_brief.md` (handed-off builder brief, 27 Nov 2026: source-of-truth files, features to keep, and the rule that unpriced items show without a price and are excluded from totals rather than guessed)
- `~/workspace/cookbook/pending_sync.md` (handed-off sync note: Chicken Alfredo IS a full verified recipe from a live-browser read of BBC Good Food on 27 Nov 2026; this week's meals are Tue 2026-11-24 Chicken Alfredo and Thu 2026-11-26 Roasted Tomato & Chorizo Soup)

## Tested sources
### Local source-of-truth files (~/workspace/cookbook/)
**Used by**: seedCookbook (post-submit import), getCookbook
**Test command**: `jq length ~/workspace/cookbook/recipes.json` plus category/last_ate extracts via muse.exec
**Sample output**: 53 recipes; categories Pasta & noodles 16, Pizza bread & snacks 16, Chicken & mains 11, Desserts & baking 6, Soup 2, Other 2; 19 link-only (empty ingredients); exactly 2 last_ate values set (Chicken Alfredo 2026-11-24, Roasted Tomato & Chorizo Soup 2026-11-26); fields title, category, ingredients[], method[], source_name, source_url, platform, saved_at, last_ate, notes
**Processing**: recipes.json is copied verbatim into the server bundle as seed data; seedCookbook inserts it only when the recipes table is empty (idempotent, never overwrites user edits). this_week.json (week_of 2026-11-23, the two meals above, shopping_list []) seeds the week plan; the shopping list starts empty because those meals were already eaten, per the file's own note.

### Food thumbnail photos (image-search CLI)
**Used by**: client thumbnail mapping (build-time assets under client/src/assets/)
**Test command**: `/opt/hatch/bin/image-search "creamy pasta dish overhead food photography" --max-results 3` (also pizza and tomato soup queries)
**Sample output**: real HTTPS media_urls returned, e.g. creamy pasta https://ohmyfoodness.nl/wp-content/uploads/2021/03/pasta-roomsaus-maken-met-kookroom.jpg, pizza https://i.pinimg.com/originals/09/52/41/0952411c2735e8755128f7cdace5aad0.jpg, tomato soup https://lifewithrina.com/wp-content/uploads/2025/10/creamy-roasted-tomato-soup-with-herbs-2.webp
**Processing**: ~12-14 photos covering the dish families (creamy pasta, tomato pasta, pizza, garlic bread/dough, butter chicken/curry, chicken mains, wraps/burgers, tomato soup, soup, cake/brownies, cookies, dumplings, fajita bowls); each candidate is preflighted with curl (2xx + image magic), downloaded into client/src/assets, size-checked, and mapped to recipes by title/category keywords so similar dishes share a photo, matching the previous cookbook. Any slot whose fetch fails renders a clean no-image state.

## Refresh — 27 Nov 2026 (metric conversion + Pinterest board)
- `~/workspace/cookbook/recipes.json` was updated by the parent agent: all US measurements converted to British/metric (lb/oz → g, cups → g/ml, °F → °C, inches → cm, butter sticks → g) and 69 link-only recipes from Josh's Pinterest meal-prep board (https://uk.pinterest.com/joshheneghan/meal-prep/) appended — platform "Pinterest", source_url is the pin URL, ingredients/method empty, last_ate null. Total is now 127 recipes (Facebook 47, Instagram 4, Meal plan 7, Pinterest 69).
- One leftover found during verification: "Baked Fish in Cashew Curry Sauce" still had "1 pound fish fillets" in recipes.json; converted to "450 g fish fillets" (matching the 1 lb → 450 g conversion used in Classic Lasagne) in both recipes.json and the bundled seed data. Remaining regex hits for "cups"/"stick" are the chocolate-cups dessert's dishware, not measurements.
- seedData.ts SEED_RECIPES was regenerated verbatim from the updated recipes.json (SEED_WEEK and SEED_PRICES unchanged). seedCookbook now has a refresh path: on an already-seeded cookbook it updates each existing recipe's content in place (matched on title + source_url) and inserts new recipes, preserving every existing last_ate and never touching weekMeals or shoppingItems. It runs once via post_submit_action on this edit.
- Pinterest recipes introduce new categories (Baking & desserts, Beef & lamb, Salads & bowls, Snacks & sides, Soups & stews), added to the client's category filter; a Pinterest option was added to the source filter.
- Date correction folded into the same refresh (Josh, via parent brief): Chicken Alfredo was last eaten Wednesday 25 Nov 2026, not Tuesday 24 Nov. recipes.json now carries last_ate 2026-11-25 for Chicken Alfredo (soup stays 2026-11-26) and this_week.json now plans Wednesday 2026-11-25 Chicken Alfredo / Thursday 2026-11-26 soup. The seedCookbook refresh path therefore also applies a non-null last_ate from the source file over the stored one (a null never clears a logged date) and syncs the seeded week meals' day/date by title; the earlier audit flagged the old Tue 24 Nov values still showing, which this fixes.

## Refresh — 27 Nov 2026 (UK ingredient names)
- `~/workspace/cookbook/recipes.json` was updated by the parent agent: US ingredient names swapped to UK names throughout — heavy cream → double cream, all-purpose flour → plain flour, powdered sugar → icing sugar, cornstarch → cornflour, green onions → spring onions, cilantro → coriander, ground beef → beef mince, ground chicken → chicken mince, ground meat → mince, kosher salt → flaky sea salt, broil → grill, bell pepper → pepper, cookies → biscuits, shrimp → prawns, baking soda → bicarbonate of soda, chili → chilli. Same 127 recipes, same measurements, prices and week plan.
- Two deliberate exceptions kept verbatim: the Pinterest pin title "Protein Greek Yogurt Cookie Dough (Low Carb)" and the quoted 'COOKIE DOUGH CHEESECAKE' comment in the Molten Biscuit Dough Cheesecake notes.
- seedData.ts SEED_RECIPES was regenerated verbatim from the updated recipes.json (verified deep-equal, 127 recipes; SEED_WEEK and SEED_PRICES unchanged). The seedCookbook refresh path applies the new wording in place via post_submit_action on this edit; last-ate dates, week plan and shopping list are untouched. Verified: no US terms remain anywhere in the seed recipe data (the swap list in the seedData.ts header comment is the only place they still appear).
- Matcher fix in the same refresh: four recipes were *renamed* by the swap (Cast Iron Skillet Cookies → Biscuits, Creamy Cajun Shrimp & Sausage Pasta → Prawns, Molten Cookie Dough Cheesecake → Molten Biscuit Dough Cheesecake, Slow-Cooker Chocolate Chip Cookie → Biscuit), so the title+URL match missed them and a first sandbox run inserted duplicates (131 rows). seedCookbook now falls back to matching on the source URL alone (unique across the seed file) when the title changed, and removes a stale pre-rename duplicate — an unclaimed row sharing a claimed row's non-empty source URL — carrying over its last-ate date if the surviving row has none. Sandbox re-run after the fix: 127 updated, 4 removed, back to exactly 127 recipes.

## Update — 27 Nov 2026 (fixed weekly dinner cost at the top)
- Josh asked for the price to be stored and shown at the top as "this is how much your dinner will cost this week", and for it not to change as the shopping list changes.
- `getCookbook` now returns `weekTotalPence`: the sum of every priced shopping item, ticked or not. Ticking an item only moves the shopping list's "still to buy" figure, never this one. The value is also stored in the `meta` table under `week_total_pence`, refreshed on read whenever the priced items themselves change (price set/cleared, item added/removed, list rebuilt) — it is derived from stored prices, never invented.
- The client shows it as a headline banner at the very top of the page, above "This week's food", with a note of how many items are priced so far.

## Long-term data behavior
- **Refresh policy**: No new schedule is created by this build; the existing Monday 9am saved-recipes check and Sunday 7:30pm meal-planning check-in drive the published actions (add_recipe, set_week_plan, set_last_ate, set_item_prices). ASDA prices are only ever written by set_item_prices / manual price edit from a real ASDA check — never invented; unpriced items display without a price and are excluded from totals.
- **Growth**: recipes grow via add_recipe (deduped on title + source_url); shopping items are rebuilt from the week plan's ingredients (deduped by normalised name, preserving existing ticks and prices) plus manual extras.
- **Ordering**: recipes default A-Z with sort options including Least recently eaten (null last_ate first); shopping list groups unticked before ticked.
- **Time semantics**: last_ate and week-plan dates are plain calendar dates (YYYY-MM-DD) in the user's Europe/London timezone, stored as text and rendered as written; no invented dates — unlogged recipes show 'Not logged yet'.

## Rejected approaches
- **Tried**: Keeping the previous static snapshot page and bolting prices on
  **Why rejected**: The user explicitly accepted a full rebuild as a saving app so ticks persist and totals update; a snapshot cannot do either.
- **Tried**: Inventing/estimating ASDA prices at build time so every item shows a price
  **Why rejected**: The handed-off brief forbids guessing prices; prices arrive from the weekly ASDA check via set_item_prices, and the UI supports editing a price per item.
