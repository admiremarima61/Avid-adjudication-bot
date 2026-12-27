CREATE TABLE "tournament_login_attempts" (
	"bucket" text PRIMARY KEY,
	"count" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tournament_records" (
	"collection" text,
	"key" text,
	"value" jsonb,
	CONSTRAINT "tournament_records_pkey" PRIMARY KEY("collection","key")
);
--> statement-breakpoint
CREATE TABLE "tournament_sessions" (
	"token_hash" text PRIMARY KEY,
	"member" text NOT NULL,
	"credential" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tournament" (
	"id" integer PRIMARY KEY,
	"admin_hash" text,
	"revision" integer DEFAULT 0 NOT NULL,
	"initialized" boolean DEFAULT false NOT NULL,
	"closed" boolean DEFAULT false NOT NULL
);
