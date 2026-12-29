CREATE TABLE "project_agents" (
	"project_id" uuid NOT NULL,
	"agent_id" text NOT NULL,
	"added_by" text,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_agents_project_id_agent_id_pk" PRIMARY KEY("project_id","agent_id")
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"name_key" text NOT NULL,
	"folder" text NOT NULL,
	"folder_id" uuid,
	"description" text DEFAULT '' NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	"archived_by" text,
	"delete_started_at" timestamp with time zone,
	CONSTRAINT "projects_name_key_unique" UNIQUE("name_key"),
	CONSTRAINT "projects_folder_unique" UNIQUE("folder"),
	CONSTRAINT "projects_folder_id_unique" UNIQUE("folder_id"),
	CONSTRAINT "projects_name_length" CHECK (char_length("projects"."name") BETWEEN 1 AND 40),
	CONSTRAINT "projects_description_length" CHECK (char_length("projects"."description") <= 300),
	CONSTRAINT "projects_folder_not_everyone" CHECK ("projects"."folder" <> 'everyone'),
	CONSTRAINT "projects_delete_archived" CHECK ("projects"."delete_started_at" IS NULL OR "projects"."archived_at" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "team_settings" ADD COLUMN "everyone_folder_id" uuid;--> statement-breakpoint
ALTER TABLE "project_agents" ADD CONSTRAINT "project_agents_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_agents" ADD CONSTRAINT "project_agents_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_created_by_principals_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_archived_by_principals_id_fk" FOREIGN KEY ("archived_by") REFERENCES "public"."principals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_agents_agent" ON "project_agents" USING btree ("agent_id");