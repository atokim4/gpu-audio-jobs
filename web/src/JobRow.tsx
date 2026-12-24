import type { JobView } from "./api";
import { Player } from "./Player";

const dollars = (microUsd: number) => `$${(microUsd / 1e6).toFixed(4)}`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

type Run = JobView["runs"][number];
const RUN_TEXT: Record<Run["state"], string> = {
  created: "about to be sent",
  sending: "being sent",
  unknown: "sent, no reply",
  submitted: "on the GPU",
  won: "this is the audio you hear",
  duplicate: "finished as well, not needed",
  failed: "failed",
  expired: "result expired unread",
  cancelled: "cancelled, not needed",
  rejected: "refused by the endpoint",
};

function time(run: Run, done: boolean): string {
  const lost = run.state === "expired" || (run.state === "unknown" && done);
  if (run.gpuMs) return seconds(run.gpuMs) + (lost ? " and more" : "");
  return lost ? "time unknown" : "";
}

function progress(job: JobView): string {
  if (job.status === "failed") return `${job.error ?? "It did not work."} Nothing was charged.`;
  const last = job.runs.at(-1);
  if (!last) return "Waiting to start";
  if (last.state === "unknown") return "The GPU endpoint did not answer. Waiting for its webhook before paying for a second run.";
  if (last.n > 1) return `Run ${last.n - 1} left no usable result, so run ${last.n} is on its way.`;
  return "The GPU is working on it";
}

export function JobRow({ job, price }: { job: JobView; price?: number }) {
  const done = job.status === "done";
  return (
    <li className={`track ${job.status}`}>
      <div className="title">
        <h3>{job.title}</h3>
        <span className="status">{{ queued: "Queued", running: "Running", done: "Done", failed: "Failed" }[job.status]}</span>
      </div>
      {done && job.audioUrl && job.peaks && job.durationMs ? (
        <Player src={job.audioUrl} title={job.title} peaks={job.peaks} seconds={job.durationMs / 1000} />
      ) : (
        <p className="progress" role="status">{progress(job)}</p>
      )}
      <div className="money">
        <ol className="runs" aria-label="GPU runs">
          {job.runs.map((run) => (
            <li key={run.n} className={run.state}>
              <span>Run {run.n}: {RUN_TEXT[run.state]}</span>
              <span className="number">{time(run, done)}</span>
            </li>
          ))}
        </ol>
        {price !== undefined && (
          <dl>
            <div><dt>Charged to customer</dt><dd>{job.chargedMicroUsd === null ? "–" : dollars(job.chargedMicroUsd)}</dd></div>
            <div>
              <dt>GPU cost for us</dt>
              <dd>{job.gpuMs > 0 ? dollars((job.gpuMs / 1000) * price) : "–"}{job.gpuMs > 0 && job.unpriced > 0 && <small> plus {job.unpriced} unknown</small>}</dd>
            </div>
            <p>At ${(price / 1e6).toFixed(6)} per GPU second, a setting</p>
          </dl>
        )}
      </div>
    </li>
  );
}
