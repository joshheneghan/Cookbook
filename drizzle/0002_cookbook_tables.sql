DROP TABLE IF EXISTS entries;
--> statement-breakpoint
CREATE TABLE recipes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  ingredients TEXT NOT NULL DEFAULT '[]',
  method TEXT NOT NULL DEFAULT '[]',
  source_name TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL DEFAULT '',
  saved_at TEXT NOT NULL DEFAULT '',
  last_ate TEXT,
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE week_meals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recipe_id INTEGER,
  title TEXT NOT NULL,
  day TEXT NOT NULL DEFAULT '',
  date TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE shopping_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  for_dish TEXT NOT NULL DEFAULT '',
  price_pence INTEGER,
  ticked INTEGER NOT NULL DEFAULT 0,
  manual INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
