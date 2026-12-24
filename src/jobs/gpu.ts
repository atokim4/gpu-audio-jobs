import type { Db } from "../db/client";
import { parseWav, waveformPeaks } from "../audio/wav";
import type { RunPod } from "../provider/runpod";
import { MAX_PROVIDER_RETRIES } from "../settings";
import { sign } from "../signing";
import { attemptsOf, countProviderRetry, moveAttempt, type Winner } from "./store";

export type Deps = { db: Db; provider: RunPod; bucket: R2Bucket };
export type SendResult = "submitted" | "unknown" | "busy" | "rejected";

/**
 * Calls /run once for this attempt. The row says "sending" before the call goes out, so if we die before
 * saving the reply, the next try finds "sending" and does not send again: that could be a second paid job.
 */
export async function sendAttempt(
  { db, provider }: Pick<Deps, "db" | "provider">,
  attemptId: string,
  jobId: string,
  links: { publicUrl: string; secret: string },
): Promise<SendResult> {
  if (!(await moveAttempt(db, attemptId, ["created"], { state: "sending", sentAt: new Date() }))) {
    await moveAttempt(db, attemptId, ["sending"], { state: "unknown" });
    const known = (await attemptsOf(db, jobId)).find((a) => a.id === attemptId);
    if (known?.state === "rejected") return "rejected";
    return known?.state === "unknown" ? "unknown" : "submitted";
  }

  const input = {
    job: jobId,
    audio_url: `${links.publicUrl}/input/${jobId}?t=${await sign(links.secret, "input", jobId)}`,
  };
  const webhook = `${links.publicUrl}/webhooks/runpod/${attemptId}?t=${await sign(links.secret, "webhook", attemptId)}`;
  const result = await provider.run(input, webhook);

  switch (result.kind) {
    case "accepted":
      // The webhook may have been faster and filled this in already; then nothing changes here.
      await moveAttempt(db, attemptId, ["sending", "unknown"], { state: "submitted", providerJobId: result.id });
      return "submitted";
    case "unknown":
      console.warn(JSON.stringify({ message: "no usable reply from /run, waiting for the webhook", jobId, attemptId, detail: result.detail }));
      await moveAttempt(db, attemptId, ["sending"], { state: "unknown" });
      return "unknown";
    case "rejected":
      await moveAttempt(db, attemptId, ["sending"], { state: result.retryable ? "created" : "rejected" });
      return result.retryable ? "busy" : "rejected";
  }
}

/** A webhook tells us which RunPod job belongs to an attempt whose /run reply we never saw. */
export function adoptProviderJob(db: Db, attemptId: string, providerJobId: string): Promise<boolean> {
  return moveAttempt(db, attemptId, ["sending", "unknown"], { state: "submitted", providerJobId });
}

/**
 * Asks RunPod about every open run of a job. The first finished one is copied to R2 and returned; only after
 * that may the job be called done, because RunPod deletes the output 30 minutes after it finished.
 */
export async function checkRuns({ db, provider, bucket }: Deps, jobId: string): Promise<{ winner: Winner | null; open: number }> {
  let open = 0;
  for (const attempt of await attemptsOf(db, jobId)) {
    if (attempt.state !== "submitted" || !attempt.providerJobId) continue;
    const view = await provider.status(attempt.providerJobId);
    switch (view.kind) {
      case "pending":
      case "unreachable":
        open++;
        break;
      case "gone":
        await moveAttempt(db, attempt.id, ["submitted"], { state: "expired" });
        break;
      case "failed": {
        const again = view.canRetry && attempt.providerRetries < MAX_PROVIDER_RETRIES;
        let retried = again ? await provider.retry(attempt.providerJobId) : "refused";
        if (retried === "unknown") {
          // The requeue may have worked although the reply got lost. RunPod knows; still failed means ask again later.
          const now = await provider.status(attempt.providerJobId);
          if (now.kind === "pending" || now.kind === "completed") retried = "ok";
        }
        if (retried === "ok") await countProviderRetry(db, attempt.id, attempt.providerRetries, view.gpuMs);
        if (retried !== "refused") {
          open++;
        } else {
          await moveAttempt(db, attempt.id, ["submitted"], { state: "failed", gpuMs: (attempt.gpuMs ?? 0) + view.gpuMs });
        }
        break;
      }
      case "completed": {
        const stored = await storeOutput(bucket, jobId, attempt.id, view.output);
        if (stored) return { winner: { ...stored, jobId, attemptId: attempt.id, gpuMs: view.gpuMs }, open };
        await moveAttempt(db, attempt.id, ["submitted"], { state: "failed", gpuMs: (attempt.gpuMs ?? 0) + view.gpuMs });
      }
    }
  }
  return { winner: null, open };
}

async function storeOutput(bucket: R2Bucket, jobId: string, attemptId: string, output: unknown) {
  const base64 = (output as { audio_base64?: unknown } | null)?.audio_base64;
  if (typeof base64 !== "string") return null;
  const file = Buffer.from(base64, "base64");
  let wav;
  try {
    wav = parseWav(file);
  } catch (error) {
    console.error(JSON.stringify({ message: "unusable GPU output", jobId, attemptId, error: String(error) }));
    return null;
  }
  const outputKey = `results/${jobId}/${attemptId}.wav`;
  await bucket.put(outputKey, file, { httpMetadata: { contentType: "audio/wav" } });
  return { outputKey, outputBytes: file.byteLength, durationMs: wav.durationMs, peaks: waveformPeaks(file, wav) };
}

/** After a job is over: stop runs that are still going and write down the GPU time of the ones that finished. */
export async function settleExtraRuns({ db, provider }: Pick<Deps, "db" | "provider">, jobId: string): Promise<void> {
  for (const attempt of await attemptsOf(db, jobId)) {
    if (attempt.state !== "submitted" || !attempt.providerJobId) continue;
    let view = await provider.status(attempt.providerJobId);
    let state: "cancelled" | "duplicate" | "failed" | "expired" = "duplicate";
    if (view.kind === "pending") {
      if ((await provider.cancel(attempt.providerJobId)) !== "ok") throw new Error(`could not cancel ${attempt.providerJobId}`);
      view = await provider.status(attempt.providerJobId);
      if (view.kind !== "completed") state = "cancelled";
    } else if (view.kind === "failed") state = "failed";
    else if (view.kind === "gone") state = "expired";
    if (view.kind === "unreachable") throw new Error(`RunPod status: ${view.detail}`);
    const gpuMs = "gpuMs" in view ? (attempt.gpuMs ?? 0) + view.gpuMs : attempt.gpuMs;
    await moveAttempt(db, attempt.id, ["submitted"], { state, gpuMs });
  }
}
