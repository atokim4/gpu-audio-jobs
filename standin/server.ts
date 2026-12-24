/**
 * A local stand-in for one RunPod queue endpoint, written from the public docs (read 2026-12-24):
 *   https://docs.runpod.io/serverless/endpoints/send-requests
 *   https://docs.runpod.io/serverless/endpoints/operation-reference
 * Documented and copied: /run, /status, /cancel, /retry, results kept 30 minutes, a failed webhook call is
 * repeated up to 2 more times 10 seconds apart, a repeated /run makes a second job.
 * Assumed, because the docs do not say: the webhook body equals the /status body.
 */
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { processAudio } from "./effect.ts";
import { timings, type Fault, type Plan } from "./faults.ts";

const RETENTION_S = 30 * 60;
const WEBHOOK_TRIES = 3;
const WEBHOOK_GAP_S = 10;
/** Scaling must not squeeze the 10 s gap below what a handler needs, or races appear that real time does not have. */
const WEBHOOK_GAP_MIN_MS = 500;

type Status = "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED" | "FAILED" | "TIMED_OUT" | "CANCELLED";
type Job = {
  id: string;
  ref: string;
  input: { job: string; audio_url: string };
  webhook?: string;
  status: Status;
  error?: string;
  output?: { audio_base64: string };
  executionTime: number;
  /** All GPU time this job used, over every requeue. This is what would be on the bill. */
  billedMs: number;
  completions: number;
  sha256?: string;
  expired: boolean;
  runs: number;
  stop: AbortController;
  firstWebhook: PromiseWithResolvers<void>;
};

export type LogEntry = Pick<Job, "id" | "ref" | "status" | "billedMs" | "completions" | "sha256">;

export function startStandin(port: number, scale: number) {
  const jobs = new Map<string, Job>();
  const plans = new Map<string, Plan>();
  const runCalls = new Map<string, number>();
  const wait = (seconds: number, signal?: AbortSignal) => sleep((seconds * 1000) / scale, undefined, { signal });
  const has = (job: Job, fault: Fault) => plans.get(job.ref)?.faults.includes(fault) ?? false;

  const view = (job: Job) => ({
    id: job.id,
    status: job.status,
    delayTime: 0,
    executionTime: job.executionTime,
    ...(job.output ? { output: job.output } : {}),
    ...(job.error ? { error: job.error } : {}),
  });

  async function execute(job: Job) {
    const { signal } = job.stop;
    const { queueS, runS } = timings(plans.get(job.ref)?.seed ?? Math.floor(Math.random() * 2 ** 31));
    const run = ++job.runs;
    try {
      await wait(queueS, signal);
      job.status = "IN_PROGRESS";
      const response = await fetch(job.input.audio_url, { signal });
      if (!response.ok) throw new Error(`input download: HTTP ${response.status}`);
      const input = new Uint8Array(await response.arrayBuffer());
      const started = performance.now();
      try {
        await wait(runS, signal);
      } finally {
        job.executionTime = Math.round(Math.min(runS * 1000, (performance.now() - started) * scale));
        job.billedMs += job.executionTime;
      }
      if (run === 1 && (has(job, "failed") || has(job, "timed_out"))) {
        job.status = has(job, "failed") ? "FAILED" : "TIMED_OUT";
        job.error = has(job, "failed") ? "worker exited with exit code 1" : "job timed out after execution limit";
      } else {
        const output = processAudio(input);
        job.output = { audio_base64: Buffer.from(output).toString("base64") };
        job.sha256 = createHash("sha256").update(output).digest("hex");
        job.status = "COMPLETED";
        job.completions++;
      }
    } catch (error) {
      if (signal.aborted) return;
      job.status = "FAILED";
      job.error = String(error);
    }
    // "Expired" stands for an outage on our side that outlasts the 30 minutes: first GPU job only.
    if (has(job, "result_expired") && firstOf(job)) expire(job);
    else void wait(RETENTION_S).then(() => job.status !== "IN_QUEUE" && job.status !== "IN_PROGRESS" && expire(job));
    await callWebhook(job);
  }

  const firstOf = (job: Job) => [...jobs.values()].find((other) => other.ref === job.ref) === job;

  function expire(job: Job) {
    job.expired = true;
    delete job.output;
  }

  async function callWebhook(job: Job) {
    // Dropped: all 3 tries fall into an outage on our side.
    if (!job.webhook || has(job, "webhook_dropped") || (has(job, "result_expired") && firstOf(job))) return job.firstWebhook.resolve();
    const body = JSON.stringify(view(job));
    await wait(plans.get(job.ref)?.webhookDelayS ?? 0);
    // The first 200 can get lost on its way back, and then RunPod calls again.
    let loseAnswer = has(job, "webhook_twice");
    for (let i = 0; i < WEBHOOK_TRIES; i++) {
      if (i > 0) await sleep(Math.max((WEBHOOK_GAP_S * 1000) / scale, WEBHOOK_GAP_MIN_MS));
      const ok = await fetch(job.webhook, { method: "POST", headers: { "Content-Type": "application/json" }, body })
        .then(async (r) => (await r.arrayBuffer(), r.ok))
        .catch(() => false);
      if (i === 0) job.firstWebhook.resolve();
      if (ok && !loseAnswer) return;
      if (ok) loseAnswer = false;
    }
  }

  async function run(request: IncomingMessage, response: ServerResponse) {
    const { input, webhook } = JSON.parse(await text(request));
    const ref = String(input?.job);
    const call = (runCalls.get(ref) ?? 0) + 1;
    runCalls.set(ref, call);
    if (plans.get(ref)?.busyCalls?.includes(call)) return json(response, 429, { error: "too many requests" });
    const job: Job = {
      id: `${randomUUID()}-u1`, ref, input, webhook, status: "IN_QUEUE", executionTime: 0, billedMs: 0,
      completions: 0, expired: false, runs: 0, stop: new AbortController(),
      firstWebhook: Promise.withResolvers(),
    };
    jobs.set(job.id, job);

    void execute(job);
    // A slow reply to a quick job: the first webhook call is over before /run answers.
    if (call === 1 && has(job, "webhook_early")) await job.firstWebhook.promise;
    if (call === 1 && has(job, "lost_run_reply")) {
      if (timings(plans.get(ref)!.seed).loseReplyBy === "hangup") return void request.socket.destroy();
      return json(response, 504, { error: "gateway timeout" });
    }
    json(response, 200, { id: job.id, status: "IN_QUEUE" });
  }

  const server = createServer(async (request, response) => {
    try {
      const [, first, , action, id] = new URL(request.url!, "http://x").pathname.split("/");
      if (first === "_log") {
        const entries: LogEntry[] = [...jobs.values()].map(({ id, ref, status, billedMs, completions, sha256 }) => ({ id, ref, status, billedMs, completions, sha256 }));
        return json(response, 200, entries);
      }
      if (first === "_plan") {
        const ref = request.url!.split("/").pop()!;
        plans.set(ref, JSON.parse(await text(request)));
        return json(response, 200, {});
      }
      if (!request.headers.authorization?.startsWith("Bearer ")) return json(response, 401, { error: "unauthorized" });
      if (action === "run" && request.method === "POST") return await run(request, response);
      const job = jobs.get(id ?? "");
      if (!job || job.expired) return json(response, 404, { error: "job not found" });
      if (action === "status") return json(response, 200, view(job));
      if (action === "cancel") {
        if (job.status === "IN_QUEUE" || job.status === "IN_PROGRESS") {
          job.status = "CANCELLED";
          job.stop.abort();
          await sleep(1); // lets execute() add up the time used so far
        }
        return json(response, 200, { id: job.id, status: job.status });
      }
      if (action === "retry") {
        if (job.status !== "FAILED" && job.status !== "TIMED_OUT") return json(response, 400, { error: "job is not failed" });
        job.status = "IN_QUEUE";
        delete job.error;
        void execute(job);
        return json(response, 200, { id: job.id, status: "IN_QUEUE" });
      }
      json(response, 404, { error: "unknown operation" });
    } catch (error) {
      json(response, 400, { error: String(error) });
    }
  });
  server.keepAliveTimeout = 60_000;
  return new Promise<{ close: () => void }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve({ close: () => (server.close(), server.closeAllConnections()) }));
  });
}

async function text(request: IncomingMessage) {
  let body = "";
  for await (const chunk of request) body += chunk;
  return body;
}

function json(response: ServerResponse, status: number, body: unknown) {
  if (response.headersSent) return;
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}
