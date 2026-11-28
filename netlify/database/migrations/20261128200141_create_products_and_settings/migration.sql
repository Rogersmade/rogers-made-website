CREATE TABLE "products" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"category" text NOT NULL,
	"price_pence" integer NOT NULL,
	"delivery_pence" integer DEFAULT 0 NOT NULL,
	"delivery_note" text DEFAULT '' NOT NULL,
	"stock" integer DEFAULT 0 NOT NULL,
	"personalisation" text DEFAULT '' NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"description" jsonb DEFAULT '[]' NOT NULL,
	"features" jsonb DEFAULT '[]' NOT NULL,
	"features_title" text DEFAULT '' NOT NULL,
	"images" jsonb DEFAULT '[]' NOT NULL,
	"details" jsonb DEFAULT '[]' NOT NULL,
	"badge" text DEFAULT '' NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "site_settings" (
	"key" text PRIMARY KEY,
	"value" jsonb NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
