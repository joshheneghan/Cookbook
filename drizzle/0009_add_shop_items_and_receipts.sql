CREATE TABLE `shop_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`shop_id` integer NOT NULL,
	`name` text NOT NULL,
	`detail` text DEFAULT '' NOT NULL,
	`price_pence` integer
);
--> statement-breakpoint
CREATE TABLE `receipts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`shop_id` integer,
	`shop_name` text DEFAULT '' NOT NULL,
	`image_key` text DEFAULT '' NOT NULL,
	`total_pence` integer,
	`uploaded_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `receipt_lines` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`receipt_id` integer NOT NULL,
	`name` text NOT NULL,
	`qty` real DEFAULT 1 NOT NULL,
	`price_pence` integer NOT NULL,
	`matched_item_id` integer
);
