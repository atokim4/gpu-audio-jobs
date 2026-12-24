import { settings } from "../settings";
import { adoptProviderJob, checkRuns, settleExtraRuns } from "./gpu";
import { finishJob, findJob, jobsWithLeftoverRuns, staleJobs } from "./store";
import { WAKE, withDeps } from "./workflow";

export type JobEvent =
  | { type: "job.created"; jobId: string }
  | { type: "gpu.webhook"; attemptId: string; providerJobId: string };

const SWEEP_BATCH = 100;
/** 20 retries with doubling delays last over an hour. RunPod will not repeat a webhook we already accepted. */
const MAX_RETRY_DELAY_S = 300;

/** Starts, wakes or restarts the Workflow of an open job. Safe to call any number of times. */
export async function ensureWorkflow(env: Env, jobId: string): Promise<void> {
  let instance: WorkflowInstance;
  let status: InstanceStatus["status"];
  try {
    instance = await env.AUDIO_JOB.get(jobId);
    ({ status } = await instance.status());
  } catch (error) {
    if (!String(error).includes("instance.not_found")) throw error;
    await env.AUDIO_JOB.create({ id: jobId, params: { jobId } });
    return;
  }
  if (status === "errored" || status === "terminated" || status === "complete") await instance.restart();
  else await instance.sendEvent({ type: WAKE, payload: null });
}

async function handle(env: Env, event: JobEvent): Promise<void> {
  if (event.type === "job.created") return ensureWorkflow(env, event.jobId);

  await withDeps(env, async (deps) => {
    await adoptProviderJob(deps.db, event.attemptId, event.providerJobId);
    const attempt = await deps.db.query.attempts.findFirst({ where: (a, { eq }) => eq(a.id, event.attemptId) });
    const job = attempt && (await findJob(deps.db, attempt.jobId));
    if (!job) return;
    if (job.status === "queued" || job.status === "running") return ensureWorkflow(env, job.id);

    // The job is over and a run we had lost sight of reports in. If we had given up, use its output.
    if (job.status === "failed") {
      const { winner } = await checkRuns(deps, job.id);
      if (winner) await finishJob(deps.db, winner, settings(env).gpuPriceMicroUsdPerSecond);
    }
    await settleExtraRuns(deps, job.id);
  });
}

export async function consume(batch: MessageBatch<JobEvent>, env: Env): Promise<void> {
  await Promise.all(
    batch.messages.map(async (message) => {
      try {
        await handle(env, message.body);
        message.ack();
      } catch (error) {
        console.error(JSON.stringify({ message: "job event failed", event: message.body, error: String(error) }));
        message.retry({ delaySeconds: Math.min(MAX_RETRY_DELAY_S, 2 ** message.attempts) });
      }
    }),
  );
}

/**
 * Covers a lost queue message and a Workflow that died, which both leave an open job with an old heartbeat,
 * and runs that could not be cancelled when their job ended.
 */
export async function sweep(env: Env): Promise<number> {
  const olderThan = new Date(Date.now() - settings(env).staleAfterMs);
  const [stale, leftovers] = await withDeps(env, async ({ db }) => [
    await staleJobs(db, olderThan, SWEEP_BATCH),
    await jobsWithLeftoverRuns(db, SWEEP_BATCH),
  ]);
  for (const { id } of stale) {
    try {
      await ensureWorkflow(env, id);
    } catch (error) {
      console.error(JSON.stringify({ message: "sweep could not wake job", jobId: id, error: String(error) }));
    }
  }
  for (const { id } of leftovers) {
    try {
      await withDeps(env, (deps) => settleExtraRuns(deps, id));
    } catch (error) {
      console.error(JSON.stringify({ message: "leftover run not settled yet", jobId: id, error: String(error) }));
    }
  }
  return stale.length;
}
