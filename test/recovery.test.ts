/** The recovery rules against a real Postgres, with RunPod and R2 replaced by objects we control. */
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as schema from "#src/db/schema";
import { checkRuns, sendAttempt, settleExtraRuns } from "#src/jobs/gpu";
import { countProviderRetry, createJob, ensureCustomer, failJob, findJob, finishJob, moveAttempt, openAttempt } from "#src/jobs/store";
import type { RunPod } from "#src/provider/runpod";
import { startPostgres } from "../scripts/local";
import { tune } from "../scripts/tone";

const CUSTOMER = "00000000-0000-4000-8000-000000000001";
const links = { publicUrl: "http://worker.test", secret: "secret" };
let pg: Awaited<ReturnType<typeof startPostgres>>;
let db: ReturnType<typeof drizzle<typeof schema>>;
let jobId: string;

const provider = { run: vi.fn(), status: vi.fn(), retry: vi.fn(), cancel: vi.fn() };
const gpu = provider as unknown as RunPod;
const stored = new Map<string, Uint8Array>();
const bucket = { put: async (key: string, value: Uint8Array) => void stored.set(key, value) } as unknown as R2Bucket;
const deps = () => ({ db, provider: gpu, bucket });
const audio = { audio_base64: Buffer.from(tune(1, 8000)).toString("base64") };
const attempt = async (n = 1) => (await db.query.attempts.findFirst({ where: (a, { and, eq }) => and(eq(a.jobId, jobId), eq(a.n, n)) }))!;
const chargesOf = async () => (await pg.pool.query("select amount_microusd::int amount from charges where job_id = $1", [jobId])).rows;

beforeAll(async () => {
  pg = await startPostgres({ migrations: process.env.PROJECT_DIR && `${process.env.PROJECT_DIR}/drizzle` });
  db = drizzle(pg.pool, { schema });
  await ensureCustomer(db, CUSTOMER, "Test");
});
afterAll(() => pg?.stop());
beforeEach(async () => {
  vi.resetAllMocks();
  jobId = crypto.randomUUID();
  await createJob(db, { id: jobId, customerId: CUSTOMER, title: "t", inputKey: "k", inputBytes: 1 });
});

async function submitted(n = 1, providerJobId: string = crypto.randomUUID()) {
  const id = (await openAttempt(db, jobId, n))!;
  await moveAttempt(db, id, ["created"], { state: "submitted", providerJobId });
  return { id, providerJobId };
}

test("the row is saved before /run is called", async () => {
  const id = (await openAttempt(db, jobId, 1))!;
  provider.run.mockImplementation(async () => {
    expect((await attempt()).state).toBe("sending");
    return { kind: "accepted", id: "rp-row" };
  });
  expect(await sendAttempt(deps(), id, jobId, links)).toBe("submitted");
  expect(await attempt()).toMatchObject({ state: "submitted", providerJobId: "rp-row" });
});

test("a crash after /run does not send the job again", async () => {
  const id = (await openAttempt(db, jobId, 1))!;
  provider.run.mockRejectedValueOnce(new Error("worker died here")).mockResolvedValue({ kind: "accepted", id: "second" });
  await expect(sendAttempt(deps(), id, jobId, links)).rejects.toThrow("worker died here");
  const again = await sendAttempt(deps(), id, jobId, links);
  expect(provider.run, "calls to /run").toHaveBeenCalledTimes(1);
  expect(again).toBe("unknown");
});

test("a refused request can be sent again, a rate limit keeps the same row", async () => {
  const id = (await openAttempt(db, jobId, 1))!;
  provider.run.mockResolvedValueOnce({ kind: "rejected", retryable: true, detail: "HTTP 429" }).mockResolvedValueOnce({ kind: "accepted", id: "rp-429" });
  expect(await sendAttempt(deps(), id, jobId, links)).toBe("busy");
  expect(await sendAttempt(deps(), id, jobId, links)).toBe("submitted");
  expect((await attempt()).providerJobId).toBe("rp-429");
});

test("two workers finishing the same job write one charge", async () => {
  const { id } = await submitted();
  const winner = { attemptId: id, jobId, outputKey: "o", outputBytes: 1, durationMs: 1, peaks: [1], gpuMs: 10_500 };
  // Hold the job row so that both transactions are open at the same time.
  const blocker = await pg.pool.connect();
  await blocker.query("begin");
  await blocker.query("select 1 from jobs where id = $1 for update", [jobId]);
  const both = Promise.allSettled([finishJob(db, winner, 190), finishJob(db, winner, 190)]);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await blocker.query("commit");
  blocker.release();
  await both;
  expect(await chargesOf(), "charges").toEqual([{ amount: 1995 }]);
  expect((await findJob(db, jobId))?.status).toBe("done");
});

test("a finished job never gets another GPU run", async () => {
  const { id } = await submitted();
  await finishJob(db, { attemptId: id, jobId, outputKey: "o", outputBytes: 1, durationMs: 1, peaks: [1], gpuMs: 1 }, 190);
  expect(await openAttempt(db, jobId, 2), "id of a new run").toBeNull();
});

test("output is in R2 before a winner is reported", async () => {
  const { id } = await submitted();
  provider.status.mockResolvedValue({ kind: "completed", output: audio, gpuMs: 5000 });
  const { winner } = await checkRuns(deps(), jobId);
  expect(winner).toMatchObject({ attemptId: id, durationMs: 1000, gpuMs: 5000 });
  expect(stored.has(`results/${jobId}/${id}.wav`), "file in R2").toBe(true);
});

test("a broken output fails the run and does not count as audio", async () => {
  await submitted();
  provider.status.mockResolvedValue({ kind: "completed", output: { audio_base64: "bm90IGF1ZGlv" }, gpuMs: 5000 });
  expect(await checkRuns(deps(), jobId)).toEqual({ winner: null, open: 0 });
  expect(await attempt()).toMatchObject({ state: "failed", gpuMs: 5000 });
});

test("a failed run is requeued under its own id twice, then given up, and its GPU time is kept", async () => {
  await submitted();
  provider.status.mockResolvedValue({ kind: "failed", reason: "FAILED", canRetry: true, gpuMs: 1000 });
  provider.retry.mockResolvedValue("ok");
  expect((await checkRuns(deps(), jobId)).open).toBe(1);
  expect((await checkRuns(deps(), jobId)).open).toBe(1);
  expect((await checkRuns(deps(), jobId)).open).toBe(0);
  expect(provider.retry).toHaveBeenCalledTimes(2);
  expect(provider.run).not.toHaveBeenCalled();
  expect(await attempt()).toMatchObject({ state: "failed", gpuMs: 3000 });
});

test("a lost /retry reply does not write the run off", async () => {
  await submitted();
  const failed = { kind: "failed", reason: "FAILED", canRetry: true, gpuMs: 1000 };
  provider.status.mockResolvedValueOnce(failed).mockResolvedValueOnce({ kind: "pending" }).mockResolvedValue(failed);
  provider.retry.mockResolvedValue("unknown");
  expect(await checkRuns(deps(), jobId), "after a lost reply").toEqual({ winner: null, open: 1 });
  expect(await attempt()).toMatchObject({ state: "submitted", providerRetries: 1, gpuMs: 1000 });
  expect(await checkRuns(deps(), jobId), "still failed, ask again later").toEqual({ winner: null, open: 1 });
  expect(await attempt()).toMatchObject({ state: "submitted", providerRetries: 1, gpuMs: 1000 });
});

test("a leftover run whose record expired keeps an unknown time", async () => {
  await submitted();
  provider.status.mockResolvedValue({ kind: "gone" });
  await settleExtraRuns(deps(), jobId);
  expect(await attempt()).toMatchObject({ state: "expired", gpuMs: null });
});

test("counting the same requeue twice changes nothing", async () => {
  const { id } = await submitted();
  await countProviderRetry(db, id, 0, 700);
  await countProviderRetry(db, id, 0, 700);
  expect(await attempt()).toMatchObject({ providerRetries: 1, gpuMs: 700 });
});

test("an unreachable status is not a lost job", async () => {
  await submitted();
  provider.status.mockResolvedValue({ kind: "unreachable", detail: "HTTP 502" });
  expect(await checkRuns(deps(), jobId)).toEqual({ winner: null, open: 1 });
  expect((await attempt()).state).toBe("submitted");
});

test("runs left over at the end are cancelled and their GPU time is written down", async () => {
  await submitted(1, "rp-extra");
  provider.status.mockResolvedValueOnce({ kind: "pending" }).mockResolvedValue({ kind: "failed", reason: "CANCELLED", canRetry: false, gpuMs: 4200 });
  provider.cancel.mockResolvedValue("ok");
  await settleExtraRuns(deps(), jobId);
  expect(provider.cancel, "calls to /cancel").toHaveBeenCalledWith("rp-extra");
  expect(await attempt()).toMatchObject({ state: "cancelled", gpuMs: 4200 });
});

test("a job that failed costs the customer nothing", async () => {
  await failJob(db, jobId, "no luck");
  expect((await findJob(db, jobId))?.status).toBe("failed");
  expect(await chargesOf()).toEqual([]);
});
