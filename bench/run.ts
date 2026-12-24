/**
 * Runs one version through all seeds and writes one line per seed.
 *   tsx bench/run.ts naive|naive-dedupe|ours [shard/shards] [out folder]
 * What is counted comes from outside the Worker: the stand-in's own job log, the charge rows in Postgres and
 * the audio a browser would get.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { freePort, ROOT, startPostgres, startWorker } from "../scripts/local.ts";
import { tune } from "../scripts/tone.ts";
import { startStandin, type LogEntry } from "../standin/server.ts";
import { cases, type Case } from "./seeds.ts";

const version = process.argv[2] as "naive" | "naive-dedupe" | "ours";
if (!["naive", "naive-dedupe", "ours"].includes(version)) throw new Error("usage: run.ts naive|naive-dedupe|ours");
const [shard, shards] = (process.argv[3] ?? "1/1").split("/").map(Number) as [number, number];
const outDir = process.argv[4] ?? join(ROOT, "bench/results");
/** 30 minutes become 15 seconds. Much faster and the local runtime itself becomes the bottleneck. */
const SCALE = 120;
type Result = Case & {
  jobStatus: string; delivered: boolean; lostPaidOutput: boolean; charges: number;
  gpuJobs: number; gpuJobStates: string[]; gpuBilledMs: number; attempts?: { state: string; gpuMs: number | null }[];
};
const virtualMinutes = (n: number) => (n * 60_000) / SCALE;
const JOBS_PER_SECOND = 5;

const standinPort = await freePort();
const port = await freePort();
const url = `http://127.0.0.1:${port}`;
const standinUrl = `http://127.0.0.1:${standinPort}`;
const pg = await startPostgres();
if (version !== "ours") await pg.pool.query(await readFile(join(ROOT, "bench/naive/schema.sql"), "utf8"));
const standin = await startStandin(standinPort, SCALE);
const worker = await startWorker({
  config: version === "ours" ? "wrangler.jsonc" : "bench/naive/wrangler.jsonc",
  port,
  databaseUrl: pg.url,
  vars: {
    PUBLIC_URL: url,
    RUNPOD_BASE_URL: `${standinUrl}/v2/demo`,
    ...(version === "ours" ? { TIME_SCALE: `${SCALE}` } : { NAIVE_DEDUPE: version === "naive-dedupe" ? "1" : "0" }),
  },
});

const stopAll = async () => {
  await worker.stop();
  standin.close();
  await pg.stop();
};
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void stopAll().finally(() => process.exit(1)));

try {
  const plan = cases().filter((c) => c.seed % shards === shard - 1).map((c) => ({ ...c, id: randomUUID() }));
  const started = Date.now();
  // The cron trigger: every 5 minutes of scaled time.
  const cron = version === "ours" && setInterval(() => void fetch(`${url}/cdn-cgi/handler/scheduled`).catch(() => {}), virtualMinutes(5));

  await Promise.all(
    plan.map(async ({ id, seed, faults }, i) => {
      await sleep((i * 1000) / JOBS_PER_SECOND);
      await fetch(`${standinUrl}/_plan/${id}`, { method: "POST", body: JSON.stringify({ seed, faults }) });
      const response = await fetch(`${url}/api/jobs/${id}?title=seed-${seed}`, { method: "PUT", body: tune(1, 8000, seed) as BodyInit });
      if (!response.ok) console.error(`seed ${seed}: upload answered ${response.status}`);
      await response.arrayBuffer();
    }),
  );

  // Everything that can still happen has happened: webhooks, polls, cancels and the 30 minute limit.
  await sleep(virtualMinutes(45));
  const openSql = version === "ours" ? "select count(*)::int n from jobs where status in ('queued','running')" : "select 0 n";
  for (let i = 0; i < 40 && (await pg.pool.query(openSql)).rows[0].n > 0; i++) await sleep(500);
  if (version === "ours") await sleep(virtualMinutes(10));
  if (cron) clearInterval(cron);

  const log = (await (await fetch(`${standinUrl}/_log`)).json()) as LogEntry[];
  const jobTable = version === "ours" ? "jobs" : "naive_jobs";
  const chargeTable = version === "ours" ? "charges" : "naive_charges";
  const { rows } = await pg.pool.query(
    `select j.id, j.status, j.output_key, (select count(*)::int from ${chargeTable} c where c.job_id = j.id) charges from ${jobTable} j`,
  );
  const attemptRows = version === "ours" ? (await pg.pool.query("select job_id, state, gpu_ms from attempts order by n")).rows : [];

  const results: Result[] = [];
  for (const { id, seed, faults, group } of plan) {
    const row = rows.find((r) => r.id === id);
    const gpu = log.filter((entry) => entry.ref === id);
    const path = version === "ours" ? row?.output_key?.replace("results/", "") : row?.output_key && id;
    let heard: string | null = null;
    if (path) {
      const response = await fetch(`${url}/audio/${path}`);
      const audio = Buffer.from(await response.arrayBuffer());
      if (response.ok) heard = createHash("sha256").update(audio).digest("hex");
    }
    const finishedRuns = gpu.filter((entry) => entry.completions > 0);
    const delivered = heard !== null && finishedRuns.some((entry) => entry.sha256 === heard);
    results.push({
      seed, group, faults,
      jobStatus: row?.status ?? "missing",
      delivered,
      lostPaidOutput: finishedRuns.length > 0 && !delivered,
      charges: row?.charges ?? 0,
      gpuJobs: gpu.length,
      gpuJobStates: gpu.map((entry) => entry.status),
      gpuBilledMs: gpu.reduce((sum, entry) => sum + entry.billedMs, 0),
      ...(version === "ours" ? { attempts: attemptRows.filter((a) => a.job_id === id).map((a) => ({ state: a.state, gpuMs: a.gpu_ms })) } : {}),
    });
  }
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, `${version}${shards > 1 ? `.${shard}` : ""}.jsonl`), results.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const count = (test: (r: (typeof results)[number]) => boolean) => results.filter(test).length;
  console.log(
    `${version}: ${results.length} jobs in ${Math.round((Date.now() - started) / 1000)} s · no audio ${count((r) => !r.delivered)} · ` +
      `paid output lost ${count((r) => r.lostPaidOutput)} · charged twice ${count((r) => r.charges > 1)} · extra GPU jobs ${results.reduce((n, r) => n + r.gpuJobs - 1, 0)}`,
  );
} finally {
  await stopAll();
}
