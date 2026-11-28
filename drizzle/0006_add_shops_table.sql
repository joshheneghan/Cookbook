CREATE TABLE `shops` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`finished_at` integer NOT NULL,
	`estimated_pence` integer NOT NULL,
	`paid_pence` integer NOT NULL,
	`item_count` integer NOT NULL,
	`priced_count` integer NOT NULL
);
