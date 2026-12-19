CREATE TABLE "workload_subnets" (
	"runner_id" uuid NOT NULL,
	"owner_id" text NOT NULL,
	"cidr" "cidr" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workload_subnets_runner_id_owner_id_pk" PRIMARY KEY("runner_id","owner_id"),
	CONSTRAINT "workload_subnets_runner_cidr_unique" UNIQUE("runner_id","cidr")
);
--> statement-breakpoint
ALTER TABLE "workload_subnets" ADD CONSTRAINT "workload_subnets_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;