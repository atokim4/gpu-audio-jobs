/** The whole path on workerd: HTTP, R2, Queue, Workflow, cron, Postgres and the RunPod stand-in. */
import { createHmac } from "node:crypto";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { freePort, ROOT, startPostgres, startWorker } from "../scripts/local";
import { tune } from "../scripts/tone";
import type { Plan } from "../standin/faults";
import { startStandin, type LogEntry } from "../standin/server";

const SCALE = 300;
const SECRET = "test-secret";
const dir = process.env.PROJECT_DIR ?? ROOT;
let pg: Awaited<ReturnType<typeof startPostgres>>;
let standin: Awaited<ReturnType<typeof startStandin>>;
let worker: Awaited<ReturnType<typeof startWorker>>;
let gpuUrl: string;
let url: string;

beforeAll(async () => {
  const [gpuPort, port] = [await freePort(), await freePort()];
  gpuUrl = `http://127.0.0.1:${gpuPort}`;
  url = `http://127.0.0.1:${port}`;
  pg = await startPostgres({ migrations: join(dir, "drizzle") });
  standin = await startStandin(gpuPort, SCALE);
  worker = await startWorker({
    config: "wrangler.jsonc", cwd: dir, port, databaseUrl: pg.url,
    vars: { PUBLIC_URL: url, RUNPOD_BASE_URL: `${gpuUrl}/v2/demo`, TIME_SCALE: `${SCALE}`, SIGNING_SECRET: SECRET, RUNPOD_API_KEY: "k" },
  });
});
afterAll(async () => {
  await worker?.stop();
  standin?.close();
  await pg?.stop();
});

const token = (purpose: string, id: string) => createHmac("sha256", SECRET).update(`${purpose}:${id}`).digest("base64url");
const gpuJobs = async (ref: string) => ((await (await fetch(`${gpuUrl}/_log`)).json()) as LogEntry[]).filter((j) => j.ref === ref);
const job = async (id: string) => (await fetch(`${url}/api/jobs/${id}`)).json() as Promise<{ status: string; audioUrl: string; gpuMs: number; unpriced: number; chargedMicroUsd: number; peaks: number[] }>;
const charges = async (id: string) => (await pg.pool.query("select count(*)::int n from charges where job_id = $1", [id])).rows[0].n as number;

async function upload(faults: Plan["faults"] = [], id: string = crypto.randomUUID(), more: Partial<Plan> = {}) {
  await fetch(`${gpuUrl}/_plan/${id}`, { method: "POST", body: JSON.stringify({ seed: 7, faults, ...more }) });
  const response = await fetch(`${url}/api/jobs/${id}?title=test`, { method: "PUT", body: tune(1, 8000) as BodyInit });
  return { id, status: response.status };
}

async function finished(id: string, seconds = 20) {
  for (let i = 0; i < seconds * 10; i++) {
    const now = await job(id);
    if (now.status === "done" || now.status === "failed") return now;
    await sleep(100);
  }
  return job(id);
}

describe.concurrent("with one fault at a time the customer gets audio, one charge", () => {
  test.each<[Plan["faults"][number] | "none", number]>([
    ["none", 1],
    ["lost_run_reply", 1],
    ["webhook_dropped", 1],
    ["webhook_twice", 1],
    ["webhook_early", 1],
    ["failed", 1],
    ["timed_out", 1],
    ["result_expired", 2], // the output is gone, so a second GPU run is the only way
  ])("%s", async (fault, expectedGpuJobs) => {
    const { id } = await upload(fault === "none" ? [] : [fault]);
    const done = await finished(id);
    expect(done.status, "job status").toBe("done");
    expect(await charges(id), "charges").toBe(1);
    expect((await gpuJobs(id)).length, "GPU jobs").toBe(expectedGpuJobs);
    expect(done.unpriced).toBe(fault === "result_expired" ? 1 : 0);
    expect(done.chargedMicroUsd).toBeGreaterThan(0);
    expect(done.peaks.length).toBe(240);
    const audio = await fetch(url + done.audioUrl);
    expect(audio.status, "audio").toBe(200);
    expect((await audio.arrayBuffer()).byteLength).toBe(16_044);
  });
});

test("uploading twice with the same id is one job", async () => {
  const { id, status } = await upload();
  const again = await upload([], id);
  expect([status, again.status]).toEqual([201, 200]);
  await finished(id);
  expect((await gpuJobs(id)).length).toBe(1);
  expect(await charges(id)).toBe(1);
});

test("bad uploads are refused with a reason", async () => {
  const put = (body: BodyInit) => fetch(`${url}/api/jobs/${crypto.randomUUID()}`, { method: "PUT", body });
  const text = await put("hello, this is not audio");
  expect(text.status).toBe(400);
  expect(await text.json()).toEqual({ error: "Cannot use this file: not a WAV file." });
  expect((await put(new Uint8Array(7 * 1024 * 1024))).status).toBe(413);
});

test("webhooks and input links need their signature", async () => {
  const { id } = await upload();
  await finished(id);
  const { rows } = await pg.pool.query("select id from attempts where job_id = $1", [id]);
  const hook = (t: string) => fetch(`${url}/webhooks/runpod/${rows[0].id}?t=${t}`, { method: "POST", body: '{"id":"someone-elses-job"}' });
  expect((await hook("")).status, "webhook without a token").toBe(403);
  expect((await hook(token("input", rows[0].id))).status, "webhook with an input token").toBe(403);
  expect((await hook(token("webhook", rows[0].id))).status).toBe(200);
  expect((await fetch(`${url}/input/${id}`)).status).toBe(403);
  expect((await fetch(`${url}/input/${id}?t=${token("input", id)}`)).status).toBe(200);
});

test("the sweep starts a job whose queue message was lost", async () => {
  const id = crypto.randomUUID();
  await upload(); // makes sure the customer row exists
  await pg.pool.query(
    `insert into jobs (id, customer_id, title, input_key, input_bytes, updated_at)
     values ($1, '00000000-0000-4000-8000-000000000001', 'stuck', 'inputs/none.wav', 1, now() - interval '1 hour')`,
    [id],
  );
  await fetch(`${url}/cdn-cgi/handler/scheduled`);
  for (let i = 0; i < 50 && (await gpuJobs(id)).length === 0; i++) await sleep(100);
  expect((await gpuJobs(id)).length, "GPU jobs after the sweep").toBe(1);
});

test("a lost run that reports in while its replacement is rate limited is used", async () => {
  // The webhook comes 15 minutes late. By then the Workflow has tried to place run 2 and got 429.
  const { id } = await upload(["lost_run_reply"], undefined, { busyCalls: Array.from({ length: 30 }, (_, i) => i + 2), webhookDelayS: 900 });
  expect((await finished(id)).status, "job status").toBe("done");
  expect((await gpuJobs(id)).length, "GPU jobs").toBe(1);
  const { rows } = await pg.pool.query("select n, state from attempts where job_id = $1 order by n", [id]);
  expect(rows).toEqual([{ n: 1, state: "won" }, { n: 2, state: "created" }]);
});

test("the sweep settles a run that outlived its job", async () => {
  const id = crypto.randomUUID();
  await upload();
  const { id: gpuId } = (await (await fetch(`${gpuUrl}/v2/demo/run`, {
    method: "POST", headers: { Authorization: "Bearer k" }, body: JSON.stringify({ input: { job: id, audio_url: `${url}/slow` } }),
  })).json()) as { id: string };
  await pg.pool.query(
    `insert into jobs (id, customer_id, title, status, error, input_key, input_bytes)
     values ($1, '00000000-0000-4000-8000-000000000001', 'over', 'failed', 'gave up', 'k', 1)`, [id]);
  await pg.pool.query("insert into attempts (id, job_id, n, state, provider_job_id) values (gen_random_uuid(), $1, 1, 'submitted', $2)", [id, gpuId]);
  await fetch(`${url}/cdn-cgi/handler/scheduled`);
  const { rows } = await pg.pool.query("select state from attempts where job_id = $1", [id]);
  expect(rows[0].state, "leftover run after the sweep").not.toBe("submitted");
});

test("a run that reports in after we gave up still delivers its audio", async () => {
  const { id: donor } = await upload();
  await finished(donor);
  const id = crypto.randomUUID();
  const attempt = crypto.randomUUID();
  await pg.pool.query(
    `insert into jobs (id, customer_id, title, status, error, input_key, input_bytes)
     values ($1, '00000000-0000-4000-8000-000000000001', 'late', 'failed', 'gave up', 'k', 1)`,
    [id],
  );
  await pg.pool.query("insert into attempts (id, job_id, n, state) values ($1, $2, 1, 'unknown')", [attempt, id]);
  await fetch(`${gpuUrl}/v2/demo/run`, {
    method: "POST",
    headers: { Authorization: "Bearer k" },
    body: JSON.stringify({
      input: { job: id, audio_url: `${url}/input/${donor}?t=${token("input", donor)}` },
      webhook: `${url}/webhooks/runpod/${attempt}?t=${token("webhook", attempt)}`,
    }),
  });
  for (let i = 0; i < 100 && (await job(id)).status !== "done"; i++) await sleep(100);
  expect((await job(id)).status).toBe("done");
  expect(await charges(id)).toBe(1);
});

test("audio answers byte ranges the way players need", async () => {
  const { id } = await upload();
  const src = url + (await finished(id)).audioUrl;
  const get = (headers: Record<string, string>, method = "GET") => fetch(src, { method, headers });
  const whole = Buffer.from(await (await get({})).arrayBuffer());
  const etag = (await get({}, "HEAD")).headers.get("etag")!;
  const body = async (r: Response) => Buffer.from(await r.arrayBuffer());

  const middle = await get({ Range: "bytes=100-199" });
  expect(middle.status).toBe(206);
  expect(middle.headers.get("content-range")).toBe("bytes 100-199/16044");
  expect((await body(middle)).equals(whole.subarray(100, 200))).toBe(true);

  const suffix = await get({ Range: "bytes=-50" });
  expect([suffix.status, suffix.headers.get("content-range")]).toEqual([206, "bytes 15994-16043/16044"]);
  expect((await body(suffix)).equals(whole.subarray(-50))).toBe(true);

  const beyond = await get({ Range: "bytes=16044-" });
  expect([beyond.status, beyond.headers.get("content-range")]).toEqual([416, "bytes */16044"]);

  expect((await get({ Range: "bytes=0-9", "If-Range": etag })).status, "If-Range, same file").toBe(206);
  expect((await get({ Range: "bytes=0-9", "If-Range": '"old"' })).status, "If-Range, other file").toBe(200);
  expect((await get({ "If-None-Match": etag })).status).toBe(304);

  const head = await get({ Range: "bytes=0-9" }, "HEAD");
  expect([head.status, head.headers.get("content-length"), head.headers.get("accept-ranges")]).toEqual([200, "16044", "bytes"]);

  const zipped = await get({ "Accept-Encoding": "gzip, br" });
  expect(zipped.headers.get("content-encoding"), "Content-Encoding").toBeNull();
  expect(zipped.headers.get("content-type")).toBe("audio/wav");
  expect((await fetch(`${url}/audio/${crypto.randomUUID()}/${crypto.randomUUID()}.wav`)).status).toBe(404);
});

test("unknown paths and jobs are a plain 404", async () => {
  expect(await (await fetch(`${url}/api/nope`)).json()).toEqual({ error: "Not found." });
  expect((await fetch(`${url}/api/jobs/${crypto.randomUUID()}`)).status).toBe(404);
});
