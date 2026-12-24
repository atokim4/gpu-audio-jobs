import type { recentJobs } from "./jobs/store";

type JobRow = Awaited<ReturnType<typeof recentJobs>>[number];

/** What the page gets for one job. */
export function present({ outputKey, ...job }: JobRow) {
  return {
    ...job,
    audioUrl: outputKey && `/audio/${outputKey.slice("results/".length)}`,
    gpuMs: job.runs.reduce((sum, run) => sum + (run.gpuMs ?? 0), 0),
    /** Runs that may be on the RunPod bill although nobody can tell us for how much. */
    unpriced: job.runs.filter((run) => ["sending", "unknown", "expired"].includes(run.state)).length,
  };
}
export type JobView = Omit<ReturnType<typeof present>, "createdAt"> & { createdAt: string };
