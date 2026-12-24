/**
 * The versions we compare against. A relies on the webhook alone and repeats /run on errors. RunPod's docs warn
 * against that repeat and advise to use /status and /retry, so this is a shortcut people take and not their advice.
 * NAIVE_DEDUPE=1 is version B, with the usual next fix: skip a job that is already done.
 */
import { Hono } from "hono";
import { Client } from "pg";
import { deliverAudio } from "../../src/audio/deliver";

type NaiveEnv = { DB: Hyperdrive; AUDIO: R2Bucket; PUBLIC_URL: string; RUNPOD_BASE_URL: string; GPU_PRICE_MICROUSD_PER_S: string; NAIVE_DEDUPE: string };
const app = new Hono<{ Bindings: NaiveEnv }>();

async function query(env: NaiveEnv, sql: string, values: unknown[]) {
  const client = new Client({ connectionString: env.DB.connectionString });
  await client.connect();
  try {
    return (await client.query(sql, values)).rows;
  } finally {
    await client.end();
  }
}

app.put("/api/jobs/:id", async (c) => {
  const id = c.req.param("id");
  await c.env.AUDIO.put(`inputs/${id}.wav`, await c.req.arrayBuffer(), { httpMetadata: { contentType: "audio/wav" } });
  await query(c.env, "insert into naive_jobs (id, title) values ($1, $2)", [id, c.req.query("title") ?? ""]);

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(`${c.env.RUNPOD_BASE_URL}/run`, {
        method: "POST",
        headers: { Authorization: "Bearer local", "Content-Type": "application/json" },
        body: JSON.stringify({ input: { job: id, audio_url: `${c.env.PUBLIC_URL}/input/${id}` }, webhook: `${c.env.PUBLIC_URL}/webhook` }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const job = await response.json<{ id: string }>();
      await query(c.env, "update naive_jobs set provider_job_id = $2 where id = $1", [id, job.id]);
      return c.json({ id }, 201);
    } catch (error) {
      console.error(JSON.stringify({ message: "run failed", attempt, error: String(error) }));
    }
  }
  await query(c.env, "update naive_jobs set status = 'failed' where id = $1", [id]);
  return c.json({ error: "GPU endpoint not available" }, 502);
});

app.post("/webhook", async (c) => {
  const event = await c.req.json<{ id: string; status: string; executionTime: number; output?: { audio_base64: string } }>();
  const [job] = await query(c.env, "select id, status from naive_jobs where provider_job_id = $1", [event.id]);
  if (!job) return c.text("unknown job", 404);
  if (c.env.NAIVE_DEDUPE === "1" && job.status === "done") return c.text("ok");

  if (event.status !== "COMPLETED" || !event.output) {
    await query(c.env, "update naive_jobs set status = 'failed' where id = $1", [job.id]);
    return c.text("ok");
  }
  const key = `results/${job.id}.wav`;
  await c.env.AUDIO.put(key, Buffer.from(event.output.audio_base64, "base64"), { httpMetadata: { contentType: "audio/wav" } });
  const amount = Math.ceil((event.executionTime / 1000) * Number(c.env.GPU_PRICE_MICROUSD_PER_S));
  await query(c.env, "insert into naive_charges (job_id, amount_microusd) values ($1, $2)", [job.id, amount]);
  await query(c.env, "update naive_jobs set status = 'done', output_key = $2 where id = $1", [job.id, key]);
  return c.text("ok");
});

app.get("/input/:id", (c) => deliverAudio(c.env.AUDIO, `inputs/${c.req.param("id")}.wav`, c.req.raw));
app.get("/audio/:id", (c) => deliverAudio(c.env.AUDIO, `results/${c.req.param("id")}.wav`, c.req.raw));

export default app;
