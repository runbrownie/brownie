CREATE TABLE "runners" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"connection" text NOT NULL,
	"isolation" text NOT NULL,
	"ssh_host" text,
	"ssh_port" integer,
	"ssh_user" text,
	"ssh_key_enc" "bytea",
	"ssh_public_key" text,
	"ssh_host_key" text,
	"server_address" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runners_name_unique" UNIQUE("name"),
	CONSTRAINT "runners_connection_check" CHECK ("runners"."connection" in ('this_machine', 'ssh')),
	CONSTRAINT "runners_isolation_check" CHECK ("runners"."isolation" in ('host', 'docker')),
	CONSTRAINT "runners_ssh_columns_check" CHECK (("runners"."connection" = 'ssh' and "runners"."ssh_host" is not null and "runners"."ssh_user" is not null)
        or ("runners"."connection" = 'this_machine' and "runners"."ssh_host" is null and "runners"."ssh_port" is null and "runners"."ssh_user" is null
          and "runners"."ssh_key_enc" is null and "runners"."ssh_public_key" is null and "runners"."ssh_host_key" is null))
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "workload_runner_id" uuid;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_workload_runner_id_runners_id_fk" FOREIGN KEY ("workload_runner_id") REFERENCES "public"."runners"("id") ON DELETE restrict ON UPDATE no action;