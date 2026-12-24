export const FAULTS = [
  "lost_run_reply",
  "webhook_dropped",
  "webhook_twice",
  "webhook_early",
  "result_expired",
  "failed",
  "timed_out",
] as const;
export type Fault = (typeof FAULTS)[number];

export type Plan = {
  faults: Fault[];
  seed: number;
  /** Only used by tests: /run calls (1, 2, ...) answered with 429, and a webhook that comes this much later. */
  busyCalls?: number[];
  webhookDelayS?: number;
};

/** Small seeded generator (mulberry32), so every version meets exactly the same timings. */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Durations in real seconds, before scaling. */
export function timings(seed: number) {
  const next = random(seed);
  const between = (from: number, to: number) => from + next() * (to - from);
  return { queueS: between(2, 30), runS: between(20, 180), loseReplyBy: next() < 0.5 ? ("504" as const) : ("hangup" as const) };
}
