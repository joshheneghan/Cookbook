ALTER TABLE `shopping_items` ADD COLUMN `qty` real;
--> statement-breakpoint
ALTER TABLE `shopping_items` ADD COLUMN `unit` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `shopping_items` ADD COLUMN `have_qty` real DEFAULT 0 NOT NULL;
