/**
 * Removes one protection at a time from a copy of the source and runs the test that guards it.
 * The test has to fail, and its message has to name the behaviour that went missing.
 *   tsx scripts/mutate.ts
 */
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "./local.ts";

type Mutant = { removes: string; edits: [file: string, from: string, to: string][]; test: string; mustSay: string };

const MUTANTS: Mutant[] = [
  {
    removes: "the state check before /run",
    edits: [["src/jobs/gpu.ts", '["created"], { state: "sending"', '["created", "sending"], { state: "sending"']],
    test: "a crash after /run does not send the job again",
    mustSay: "calls to /run",
  },
  {
    removes: "the wait for a webhook after a lost /run reply",
    edits: [["src/jobs/workflow.ts", "waitedMs >= lostReplyWaitMs", "true"]],
    test: "lost_run_reply",
    mustSay: "GPU jobs: expected 2 to be 1",
  },
  {
    removes: "looking at /status when no webhook comes",
    edits: [["src/jobs/workflow.ts", "`wait ${check}`, pollEveryMs)", '`wait ${check}`, 86_400_000)']],
    test: "webhook_dropped",
    mustSay: "job status: expected 'running' to be 'done'",
  },
  {
    removes: "the copy to R2",
    edits: [["src/jobs/gpu.ts", '  await bucket.put(outputKey, file, { httpMetadata: { contentType: "audio/wav" } });\n', ""]],
    test: "none|output is in R2",
    mustSay: "audio: expected 404 to be 200",
  },
  {
    removes: "the unique charge per job",
    edits: [
      ["drizzle/0000_init.sql", '	CONSTRAINT "charges_one_per_job" UNIQUE("job_id"),\n', ""],
      ["src/jobs/store.ts", "      .onConflictDoNothing({ target: charges.jobId })\n", ""],
    ],
    test: "two workers finishing the same job write one charge",
    mustSay: "charges: expected",
  },
  {
    removes: "the check that a job is still open before a new GPU run",
    edits: [["src/jobs/store.ts", '  if (job.status === "done" || job.status === "failed") return null;\n', ""]],
    test: "a finished job never gets another GPU run",
    mustSay: "id of a new run",
  },
  {
    removes: "requeueing through /retry",
    edits: [["src/settings.ts", "MAX_PROVIDER_RETRIES = 2", "MAX_PROVIDER_RETRIES = 0"]],
    test: "timed_out",
    mustSay: "job status: expected 'failed' to be 'done'",
  },
  {
    removes: "cancelling runs nobody needs",
    edits: [["src/jobs/gpu.ts", 'if ((await provider.cancel(attempt.providerJobId)) !== "ok")', "if (false)"]],
    test: "runs left over at the end are cancelled",
    mustSay: "calls to /cancel",
  },
  {
    removes: "the cron sweep",
    edits: [["src/jobs/events.ts", "for (const { id } of stale)", "for (const { id } of stale.slice(0, 0))"]],
    test: "the sweep starts a job whose queue message was lost",
    mustSay: "GPU jobs after the sweep: expected +0 to be 1",
  },
  {
    removes: "the sweep for runs that outlived their job",
    edits: [["src/jobs/events.ts", "for (const { id } of leftovers)", "for (const { id } of leftovers.slice(0, 0))"]],
    test: "the sweep settles a run that outlived its job",
    mustSay: "leftover run after the sweep",
  },
  {
    removes: "asking /status after a lost /retry reply",
    edits: [["src/provider/runpod.ts", 'return "unknown";', 'return "refused";'], ["src/jobs/gpu.ts", 'if (retried !== "refused")', 'if (retried === "ok")'], ["src/jobs/gpu.ts", 'if (retried === "unknown")', "if (false)"]],
    test: "a lost /retry reply does not write the run off",
    mustSay: "after a lost reply",
  },
  {
    removes: "the webhook signature",
    edits: [["src/api.ts", 'if (!(await verify(c.env.SIGNING_SECRET, "webhook", attemptId, c.req.query("t")))) return c.text("Forbidden", 403);', ""]],
    test: "webhooks and input links need their signature",
    mustSay: "webhook without a token: expected 200 to be 403",
  },
  {
    removes: "the If-Range comparison",
    edits: [["src/audio/deliver.ts", 'ifRangeMatches(request.headers.get("If-Range"), head.httpEtag, head.uploaded)', "ifRangeMatches(null, head.httpEtag, head.uploaded)"]],
    test: "audio answers byte ranges",
    mustSay: "If-Range, other file: expected 206 to be 200",
  },
];

async function copyWith(edits: Mutant["edits"]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "gpu-audio-mutant-"));
  for (const name of ["src", "drizzle", "wrangler.jsonc", "package.json", "tsconfig.json"]) await cp(join(ROOT, name), join(dir, name), { recursive: true });
  await mkdir(join(dir, "dist/web"), { recursive: true });
  await symlink(join(ROOT, "node_modules"), join(dir, "node_modules"));
  for (const [file, from, to] of edits) {
    const text = await readFile(join(dir, file), "utf8");
    if (text.split(from).length !== 2) throw new Error(`${file}: expected exactly one "${from}"`);
    await writeFile(join(dir, file), text.replace(from, () => to));
  }
  return dir;
}

function runTest(dir: string, name: string): Promise<{ failed: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(join(ROOT, "node_modules/.bin/vitest"), ["run", "-t", name, "--no-color"], {
      cwd: ROOT, env: { ...process.env, PROJECT_DIR: dir, NO_COLOR: "1" },
    });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("close", (code) => resolve({ failed: code !== 0, output }));
  });
}

let bad = 0;
const lines = new Array<string>(MUTANTS.length);
const queue = MUTANTS.map((mutant, i) => ({ mutant, i }));
const only = process.env.ONLY;
async function lane() {
  for (let next = queue.shift(); next; next = queue.shift()) {
    const { mutant, i } = next;
    if (only && !mutant.removes.includes(only)) continue;
    const dir = await copyWith(mutant.edits);
    try {
      const { failed, output } = await runTest(dir, mutant.test);
      const says = output.split("\n").find((line) => line.includes("Error:") && line.includes(mutant.mustSay))?.trim();
      const ok = failed && says !== undefined;
      if (!ok) bad++;
      lines[i] = `${ok ? "caught" : failed ? "WRONG REASON" : "NOT CAUGHT"} | without ${mutant.removes} | ${says ?? output.slice(-1500)}`;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
await Promise.all([lane(), lane(), lane()]);
const report = lines.filter(Boolean).join("\n") + "\n";
console.log(report);
if (!only) await writeFile(join(ROOT, "bench/results/mutants.txt"), report);
process.exitCode = bad ? 1 : 0;
