import { sql } from "drizzle-orm";
import { bigint, check, index, integer, jsonb, pgTable, smallint, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";

const at = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const bytes = (name: string) => bigint(name, { mode: "number" });

export const JOB_STATUS = ["queued", "running", "done", "failed"] as const;
export type JobStatus = (typeof JOB_STATUS)[number];

/**
 * created    row saved, /run not called yet
 * sending    /run is being called; found in this state after a crash means "we do not know"
 * unknown    no usable reply from /run: the GPU job may or may not exist
 * submitted  RunPod gave us a job id
 * won        its output is in R2 and is what the customer hears
 * duplicate  it ran as well, its output was not needed
 * failed, expired, cancelled, rejected   ended without output
 */
export const ATTEMPT_STATE = [
  "created", "sending", "unknown", "submitted", "won", "duplicate", "failed", "expired", "cancelled", "rejected",
] as const;
export type AttemptState = (typeof ATTEMPT_STATE)[number];

const oneOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

export const customers = pgTable("customers", {
  id: uuid().primaryKey(),
  name: text().notNull(),
});

export const jobs = pgTable(
  "jobs",
  {
    id: uuid().primaryKey(),
    customerId: uuid("customer_id").notNull().references(() => customers.id),
    title: text().notNull(),
    status: text({ enum: JOB_STATUS }).notNull().default("queued"),
    inputKey: text("input_key").notNull(),
    inputBytes: bytes("input_bytes").notNull(),
    outputKey: text("output_key"),
    outputBytes: bytes("output_bytes"),
    durationMs: integer("duration_ms"),
    /** Loudest sample per slice, 0-100. Small enough to live in the row, so the page never decodes audio. */
    peaks: jsonb().$type<number[]>(),
    error: text(),
    createdAt: at("created_at").notNull().defaultNow(),
    /** Also the heartbeat of the Workflow. The sweep looks at this. */
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("jobs_status_check", sql`${t.status} in (${oneOf(JOB_STATUS)})`),
    check("jobs_done_has_output", sql`${t.status} <> 'done' or ${t.outputKey} is not null`),
    // nullsFirst matches a plain "order by ... desc"; Drizzle's default (nulls last) could not serve that order.
    index("jobs_customer_recent_idx").on(t.customerId, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst()),
    index("jobs_open_idx").on(t.updatedAt).where(sql`status in ('queued', 'running')`),
  ],
);

export const attempts = pgTable(
  "attempts",
  {
    id: uuid().primaryKey(),
    jobId: uuid("job_id").notNull().references(() => jobs.id),
    n: smallint().notNull(),
    state: text({ enum: ATTEMPT_STATE }).notNull().default("created"),
    /** RunPod's job id. Can arrive from the /run reply or, if that reply was lost, from the webhook. */
    providerJobId: text("provider_job_id").unique(),
    providerRetries: smallint("provider_retries").notNull().default(0),
    gpuMs: integer("gpu_ms"),
    sentAt: at("sent_at"),
    createdAt: at("created_at").notNull().defaultNow(),
  },
  (t) => [
    // Doubles as the index for "all attempts of a job".
    unique("attempts_job_n_key").on(t.jobId, t.n),
    index("attempts_going_on_idx").on(t.jobId).where(sql`state = 'submitted'`),
    check("attempts_state_check", sql`${t.state} in (${oneOf(ATTEMPT_STATE)})`),
  ],
);

export const charges = pgTable(
  "charges",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    jobId: uuid("job_id").notNull().references(() => jobs.id),
    customerId: uuid("customer_id").notNull().references(() => customers.id),
    amountMicroUsd: bytes("amount_microusd").notNull(),
    createdAt: at("created_at").notNull().defaultNow(),
  },
  (t) => [
    /** The rule "a job is charged once" lives here and not in application code. */
    unique("charges_one_per_job").on(t.jobId),
    index("charges_customer_idx").on(t.customerId),
    check("charges_amount_check", sql`${t.amountMicroUsd} >= 0`),
  ],
);
