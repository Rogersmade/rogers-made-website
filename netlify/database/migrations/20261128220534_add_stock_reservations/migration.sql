ALTER TABLE "orders" ADD COLUMN "cancel_token" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "stock_conflict" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_stock_not_negative" CHECK ("stock" >= 0);