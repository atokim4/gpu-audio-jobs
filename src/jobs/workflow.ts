import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { withDb } from "../db/client";
import { RunPod } from "../provider/runpod";
import { MAX_ATTEMPTS, settings } from "../settings";
import { checkRuns, sendAttempt, settleExtraRuns, type Deps } from "./gpu";
import { failJob, finishJob, openAttempt, touchJob } from "./store";

export const WAKE = "wake";
/** Tries to place one run while the endpoint answers 429. */
const MAX_SENDS = 20;

/**
 * One instance per job, with the job id as instance id. It decides everything from the database and from
 * RunPod's /status, so it can be restarted at any point without sending or charging twice.
 */
export class AudioJobWorkflow extends WorkflowEntrypoint<Env, { jobId: string }> {
  override async run(event: Readonly<WorkflowEvent<{ jobId: string }>>, step: WorkflowStep): Promise<string> {
    const { jobId } = event.payload;
    const { pollEveryMs, lostReplyWaitMs, gpuPriceMicroUsdPerSecond } = settings(this.env);

    let check = 0;
    let problem = "The GPU run failed several times.";

    attempts: for (let n = 1; n <= MAX_ATTEMPTS; n++) {
      const attemptId = await step.do(`run ${n}: save row`, () => this.with(({ db }) => openAttempt(db, jobId, n)));
      if (!attemptId) {
        await step.do("settle extra runs", () => this.with((deps) => settleExtraRuns(deps, jobId)));
        return "already over";
      }

      const send = (tryNo: number) =>
        step.do(`run ${n}: send ${tryNo}`, () =>
          this.with((deps) =>
            sendAttempt(deps, attemptId, jobId, { publicUrl: this.env.PUBLIC_URL, secret: this.env.SIGNING_SECRET }),
          ),
        );
      let sent = await send(1);
      let sends = 1;
      let mayResend = false;
      let waitedMs = 0;

      // Every round looks at all runs of the job first, so a run we had lost sight of is used as soon as it
      // reports in, whatever the newest run is doing.
      for (;;) {
        const { winner, open } = await step.do(`check ${++check}`, () =>
          this.with(async (deps) => {
            await touchJob(deps.db, jobId);
            return checkRuns(deps, jobId);
          }),
        );
        if (winner) {
          await step.do("finish and charge", () => this.with(({ db }) => finishJob(db, winner, gpuPriceMicroUsdPerSecond)));
          await step.do("settle extra runs", () => this.with((deps) => settleExtraRuns(deps, jobId)));
          return "done";
        }
        if (open === 0) {
          if (sent === "busy" && mayResend && sends < MAX_SENDS) {
            sent = await send(++sends);
            mayResend = false;
            continue;
          }
          if (sent === "rejected" || (sent === "busy" && sends === MAX_SENDS)) {
            problem = sent === "busy" ? "The GPU endpoint stayed at its rate limit." : "The GPU endpoint refused the job.";
            break attempts;
          }
          // Without a reply from /run the job may still exist. Give its webhook time to tell us the id before
          // paying for another run.
          if (sent === "submitted" || (sent === "unknown" && waitedMs >= lostReplyWaitMs)) break;
        }
        const woken = await this.wokenWithin(step, `wait ${check}`, pollEveryMs);
        if (!woken) waitedMs += pollEveryMs;
        else if (sent === "unknown") sent = await this.hasProviderJob(step, check, attemptId);
        mayResend = !woken;
      }
    }

    await step.do("fail job", () => this.with(({ db }) => failJob(db, jobId, problem)));
    return "failed";
  }

  /** A webhook only wakes us. If none comes, we look anyway: that is the sweep inside the 30 minutes. */
  private async wokenWithin(step: WorkflowStep, name: string, timeout: number): Promise<boolean> {
    try {
      await step.waitForEvent(name, { type: WAKE, timeout });
      return true;
    } catch {
      return false;
    }
  }

  private hasProviderJob(step: WorkflowStep, check: number, attemptId: string): Promise<"submitted" | "unknown"> {
    return step.do(`identify ${check}`, () =>
      this.with(async ({ db }) => {
        const row = await db.query.attempts.findFirst({ where: (a, { eq }) => eq(a.id, attemptId) });
        return row?.providerJobId ? "submitted" : "unknown";
      }),
    );
  }

  private with<T>(work: (deps: Deps) => Promise<T>): Promise<T> {
    return withDeps(this.env, work);
  }
}

export function withDeps<T>(env: Env, work: (deps: Deps) => Promise<T>): Promise<T> {
  const provider = new RunPod(env.RUNPOD_BASE_URL, env.RUNPOD_API_KEY);
  return withDb(env.DB.connectionString, (db) => work({ db, provider, bucket: env.AUDIO }));
}
