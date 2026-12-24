import { FAULTS, random, type Fault, type Plan } from "../standin/faults.ts";

const PER_FAULT = 30;
const MIXED = 70;

export type Case = Plan & { group: Fault | "mixed" };

/** 30 seeds per single fault, then 70 with two or three different faults at once: 280 in total. */
export function cases(): Case[] {
  const single = FAULTS.flatMap((fault, f) =>
    Array.from({ length: PER_FAULT }, (_, i): Case => ({ group: fault, seed: f * PER_FAULT + i + 1, faults: [fault] })),
  );
  const mixed = Array.from({ length: MIXED }, (_, i): Case => {
    const seed = single.length + i + 1;
    const next = random(seed * 7919);
    const left = [...FAULTS];
    const count = next() < 0.5 ? 2 : 3;
    const faults = Array.from({ length: count }, () => left.splice(Math.floor(next() * left.length), 1)[0]!);
    return { group: "mixed", seed, faults };
  });
  return [...single, ...mixed];
}
