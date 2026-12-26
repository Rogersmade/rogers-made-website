CREATE TABLE "qr_codes" (
	"id" text PRIMARY KEY,
	"order_id" text,
	"youtube_id" text DEFAULT '' NOT NULL,
	"video_format" text DEFAULT 'video' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"checked_at" timestamp,
	"tested_at" timestamp,
	"replacement_used_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "video_permissions" jsonb;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "production_started_at" timestamp;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "qr_type" text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE INDEX "qr_codes_order_id_idx" ON "qr_codes" ("order_id");--> statement-breakpoint
ALTER TABLE "qr_codes" ADD CONSTRAINT "qr_codes_order_id_orders_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE SET NULL;