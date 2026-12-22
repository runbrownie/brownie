CREATE TABLE "config_documents" (
	"owner_kind" text NOT NULL,
	"owner_id" text NOT NULL,
	"name" text NOT NULL,
	"content" text NOT NULL,
	"hash" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "config_documents_owner_kind_owner_id_name_pk" PRIMARY KEY("owner_kind","owner_id","name"),
	CONSTRAINT "config_documents_owner_kind_check" CHECK ("config_documents"."owner_kind" in ('agent','profile','kit'))
);
--> statement-breakpoint
ALTER TABLE "kits" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "profiles" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "kits" DROP COLUMN "path";--> statement-breakpoint
ALTER TABLE "kits" DROP COLUMN "scanned_at";--> statement-breakpoint
ALTER TABLE "profiles" DROP COLUMN "path";--> statement-breakpoint
ALTER TABLE "profiles" DROP COLUMN "scanned_at";