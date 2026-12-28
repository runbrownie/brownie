ALTER TABLE "form_requests" DROP CONSTRAINT "form_requests_kind";--> statement-breakpoint
ALTER TABLE "form_requests" DROP CONSTRAINT "form_requests_kind_shape";--> statement-breakpoint
ALTER TABLE "form_requests" ADD COLUMN "project_id" uuid;--> statement-breakpoint
ALTER TABLE "form_requests" ADD COLUMN "project_name" text;--> statement-breakpoint
ALTER TABLE "form_requests" ADD COLUMN "approving_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "form_requests" ADD CONSTRAINT "form_requests_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "form_requests_open_deletion_idx" ON "form_requests" USING btree ("project_id","agent_id") WHERE "form_requests"."kind" = 'delete_project' AND "form_requests"."state" = 'open';--> statement-breakpoint
ALTER TABLE "form_requests" ADD CONSTRAINT "form_requests_approving" CHECK ("form_requests"."approving_since" IS NULL OR ("form_requests"."kind" = 'delete_project' AND "form_requests"."state" = 'open'));--> statement-breakpoint
ALTER TABLE "form_requests" ADD CONSTRAINT "form_requests_kind" CHECK ("form_requests"."kind" IN ('form','access','delete_project'));--> statement-breakpoint
ALTER TABLE "form_requests" ADD CONSTRAINT "form_requests_kind_shape" CHECK (("form_requests"."kind" = 'form' AND "form_requests"."capability" IS NULL AND "form_requests"."title" IS NOT NULL
          AND "form_requests"."project_id" IS NULL AND "form_requests"."project_name" IS NULL)
        OR ("form_requests"."kind" = 'access' AND "form_requests"."capability" IS NOT NULL AND "form_requests"."title" IS NULL
          AND "form_requests"."fields" = '[]'::jsonb AND "form_requests"."state" <> 'provided'
          AND "form_requests"."project_id" IS NULL AND "form_requests"."project_name" IS NULL)
        OR ("form_requests"."kind" = 'delete_project' AND "form_requests"."project_name" IS NOT NULL AND "form_requests"."capability" IS NULL
          AND "form_requests"."title" IS NULL AND "form_requests"."fields" = '[]'::jsonb AND "form_requests"."state" <> 'provided'));