import { and, asc, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { attempts, charges, customers, jobs, type AttemptState } from "../db/schema";

export type Winner = {
  attemptId: string;
  jobId: string;
  outputKey: string;
  outputBytes: number;
  durationMs: number;
  peaks: number[];
  gpuMs: number;
};

export type Run = { n: number; state: AttemptState; gpuMs: number | null };
export type NewJob = Pick<typeof jobs.$inferInsert, "id" | "customerId" | "title" | "inputKey" | "inputBytes">;

/** The id comes from the client, so sending the same upload twice creates one job. */
export async function createJob(db: Db, job: NewJob): Promise<void> {
  await db.insert(jobs).values(job).onConflictDoNothing({ target: jobs.id });
}

export async function findJob(db: Db, jobId: string) {
  return db.query.jobs.findFirst({ where: eq(jobs.id, jobId) });
}

export async function ensureCustomer(db: Db, id: string, name: string): Promise<void> {
  await db.insert(customers).values({ id, name }).onConflictDoNothing();
}

/** Main query 1: a customer's recent jobs with what they cost. */
export function recentJobs(db: Db, customerId: string, limit: number, jobId?: string) {
  const page = db
    .select()
    .from(jobs)
    .where(and(eq(jobs.customerId, customerId), jobId ? eq(jobs.id, jobId) : undefined))
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(limit)
    .as("page");
  const runs = db
    .select({
      runs: sql<Run[]>`coalesce(jsonb_agg(jsonb_build_object('n', ${attempts.n}, 'state', ${attempts.state}, 'gpuMs', ${attempts.gpuMs}) order by ${attempts.n}), '[]')`.as("runs"),
    })
    .from(attempts)
    .where(eq(attempts.jobId, page.id))
    .as("runs");
  return db
    .select({
      id: page.id,
      title: page.title,
      status: page.status,
      error: page.error,
      outputKey: page.outputKey,
      outputBytes: page.outputBytes,
      durationMs: page.durationMs,
      peaks: page.peaks,
      createdAt: page.createdAt,
      runs: runs.runs,
      chargedMicroUsd: charges.amountMicroUsd,
    })
    .from(page)
    .innerJoinLateral(runs, sql`true`)
    .leftJoin(charges, eq(charges.jobId, page.id))
    .orderBy(desc(page.createdAt), desc(page.id));
}

/** Main query 2: everything a webhook or a check needs to know about a job's GPU runs. */
export function attemptsOf(db: Db, jobId: string) {
  return db.select().from(attempts).where(eq(attempts.jobId, jobId)).orderBy(asc(attempts.n));
}

/** Main query 3: open jobs nobody has touched for a while. */
export function staleJobs(db: Db, olderThan: Date, limit: number) {
  return db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(inArray(jobs.status, ["queued", "running"]), lt(jobs.updatedAt, olderThan)))
    .orderBy(asc(jobs.updatedAt))
    .limit(limit);
}

/** Jobs that are over but still have a run marked as going on. Normally none. */
export function jobsWithLeftoverRuns(db: Db, limit: number) {
  return db
    .selectDistinct({ id: jobs.id })
    .from(attempts)
    .innerJoin(jobs, eq(jobs.id, attempts.jobId))
    .where(and(eq(attempts.state, "submitted"), inArray(jobs.status, ["done", "failed"])))
    .limit(limit);
}

export async function touchJob(db: Db, jobId: string): Promise<void> {
  await db
    .update(jobs)
    .set({ status: "running", updatedAt: sql`now()` })
    .where(and(eq(jobs.id, jobId), inArray(jobs.status, ["queued", "running"])));
}

/**
 * Saves the row for GPU run number n before anything is sent. Safe to repeat. Returns null once the job is over:
 * a Workflow can be restarted a moment after it finished, and must not buy another run then.
 */
export async function openAttempt(db: Db, jobId: string, n: number): Promise<string | null> {
  const job = await findJob(db, jobId);
  if (!job) throw new Error(`job ${jobId} does not exist`);
  if (job.status === "done" || job.status === "failed") return null;
  await db.insert(attempts).values({ id: crypto.randomUUID(), jobId, n }).onConflictDoNothing();
  const [row] = await db.select({ id: attempts.id }).from(attempts).where(and(eq(attempts.jobId, jobId), eq(attempts.n, n)));
  if (!row) throw new Error(`attempt ${n} of job ${jobId} was not saved`);
  return row.id;
}

/** Moves an attempt on, but only out of the states given. Returns false if someone else already moved it. */
export async function moveAttempt(
  db: Db,
  attemptId: string,
  from: AttemptState[],
  change: Partial<typeof attempts.$inferInsert>,
): Promise<boolean> {
  const moved = await db
    .update(attempts)
    .set(change)
    .where(and(eq(attempts.id, attemptId), inArray(attempts.state, from)))
    .returning({ id: attempts.id });
  return moved.length > 0;
}

/** Records a requeue of a failed run and keeps the GPU time that run already used. */
export async function countProviderRetry(db: Db, attemptId: string, seen: number, gpuMs: number): Promise<void> {
  await db
    .update(attempts)
    .set({ providerRetries: seen + 1, gpuMs: sql`coalesce(${attempts.gpuMs}, 0) + ${gpuMs}` })
    .where(and(eq(attempts.id, attemptId), eq(attempts.providerRetries, seen)));
}

/**
 * Marks the job done and writes its one charge, in one transaction. The unique constraint on charges.job_id
 * decides who is first, so a repeated Workflow step or a second worker changes nothing.
 * Failed runs are our cost: only the run that produced the audio is charged.
 */
export async function finishJob(db: Db, winner: Winner, priceMicroUsdPerSecond: number): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [job] = await tx.select({ customerId: jobs.customerId }).from(jobs).where(eq(jobs.id, winner.jobId));
    if (!job) throw new Error(`job ${winner.jobId} does not exist`);
    const charged = await tx
      .insert(charges)
      .values({
        jobId: winner.jobId,
        customerId: job.customerId,
        amountMicroUsd: Math.ceil((winner.gpuMs / 1000) * priceMicroUsdPerSecond),
      })
      .onConflictDoNothing({ target: charges.jobId })
      .returning({ id: charges.id });
    if (charged.length === 0) return false;

    await tx
      .update(attempts)
      .set({ state: "won", gpuMs: sql`coalesce(${attempts.gpuMs}, 0) + ${winner.gpuMs}` })
      .where(eq(attempts.id, winner.attemptId));
    await tx
      .update(jobs)
      .set({
        status: "done",
        outputKey: winner.outputKey,
        outputBytes: winner.outputBytes,
        durationMs: winner.durationMs,
        peaks: winner.peaks,
        error: null,
        updatedAt: sql`now()`,
      })
      .where(eq(jobs.id, winner.jobId));
    return true;
  });
}

export async function failJob(db: Db, jobId: string, error: string): Promise<void> {
  await db
    .update(jobs)
    .set({ status: "failed", error, updatedAt: sql`now()` })
    .where(and(eq(jobs.id, jobId), inArray(jobs.status, ["queued", "running"])));
}
