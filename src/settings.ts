/** Settings from vars. Durations are written in real seconds and divided by TIME_SCALE for local runs. */
export function settings(env: Env) {
  const scale = positive(env.TIME_SCALE, "TIME_SCALE");
  const waitMs = (value: string, name: string) => Math.round((positive(value, name) * 1000) / scale);
  return {
    pollEveryMs: waitMs(env.POLL_EVERY_S, "POLL_EVERY_S"),
    lostReplyWaitMs: waitMs(env.LOST_REPLY_WAIT_S, "LOST_REPLY_WAIT_S"),
    staleAfterMs: waitMs(env.STALE_AFTER_S, "STALE_AFTER_S"),
    gpuPriceMicroUsdPerSecond: positive(env.GPU_PRICE_MICROUSD_PER_S, "GPU_PRICE_MICROUSD_PER_S"),
  };
}

function positive(value: string, name: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number, got "${value}"`);
  return n;
}

/** GPU runs of one job that we start ourselves before giving up. */
export const MAX_ATTEMPTS = 3;
/** Times one FAILED or TIMED_OUT RunPod job is requeued through /retry. */
export const MAX_PROVIDER_RETRIES = 2;
/** RunPod documents 10 MB as the /run payload limit; the output comes back as base64 in /status. */
export const MAX_UPLOAD_BYTES = 6 * 1024 * 1024;
