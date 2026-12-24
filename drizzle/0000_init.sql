CREATE TABLE "attempts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"job_id" uuid NOT NULL,
	"n" smallint NOT NULL,
	"state" text DEFAULT 'created' NOT NULL,
	"provider_job_id" text,
	"provider_retries" smallint DEFAULT 0 NOT NULL,
	"gpu_ms" integer,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attempts_provider_job_id_unique" UNIQUE("provider_job_id"),
	CONSTRAINT "attempts_job_n_key" UNIQUE("job_id","n"),
	CONSTRAINT "attempts_state_check" CHECK ("attempts"."state" in ('created', 'sending', 'unknown', 'submitted', 'won', 'duplicate', 'failed', 'expired', 'cancelled', 'rejected'))
);
--> statement-breakpoint
CREATE TABLE "charges" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "charges_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"job_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"amount_microusd" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "charges_one_per_job" UNIQUE("job_id"),
	CONSTRAINT "charges_amount_check" CHECK ("charges"."amount_microusd" >= 0)
);
--> statement-breakpoint
CREATE TABLE "customers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"title" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"input_key" text NOT NULL,
	"input_bytes" bigint NOT NULL,
	"output_key" text,
	"output_bytes" bigint,
	"duration_ms" integer,
	"peaks" jsonb,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "jobs_status_check" CHECK ("jobs"."status" in ('queued', 'running', 'done', 'failed')),
	CONSTRAINT "jobs_done_has_output" CHECK ("jobs"."status" <> 'done' or "jobs"."output_key" is not null)
);
--> statement-breakpoint
ALTER TABLE "attempts" ADD CONSTRAINT "attempts_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "charges" ADD CONSTRAINT "charges_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "charges" ADD CONSTRAINT "charges_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attempts_going_on_idx" ON "attempts" USING btree ("job_id") WHERE state = 'submitted';--> statement-breakpoint
CREATE INDEX "charges_customer_idx" ON "charges" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "jobs_customer_recent_idx" ON "jobs" USING btree ("customer_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "jobs_open_idx" ON "jobs" USING btree ("updated_at") WHERE status in ('queued', 'running');