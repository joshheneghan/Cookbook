CREATE TABLE `cupboard_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`item_key` text NOT NULL,
	`name` text NOT NULL,
	`qty` real,
	`unit` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'have' NOT NULL,
	`source` text DEFAULT '' NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `cupboard_items_item_key_unique` ON `cupboard_items` (`item_key`);
