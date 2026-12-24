import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deliverAudio } from "./audio/deliver";
import { parseWav } from "./audio/wav";
import { withDb } from "./db/client";
import type { JobEvent } from "./jobs/events";
import { present } from "./job-view";
import { createJob, ensureCustomer, findJob, recentJobs } from "./jobs/store";
import { MAX_UPLOAD_BYTES, settings } from "./settings";
import { verify } from "./signing";

/** The demo has no login. Everything belongs to this one customer. */
const DEMO_CUSTOMER = "00000000-0000-4000-8000-000000000001";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const PAGE_SIZE = 20;

export const app = new Hono<{ Bindings: Env }>();

app.onError((error, c) => {
  console.error(JSON.stringify({ message: "request failed", path: c.req.path, error: String(error) }));
  return c.json({ error: "Something went wrong on our side. Try again." }, 500);
});

app.get("/api/settings", (c) =>
  c.json({ gpuPriceMicroUsdPerSecond: settings(c.env).gpuPriceMicroUsdPerSecond, faultPicker: c.env.FAULT_PICKER === "1" }),
);

app.get("/api/jobs", async (c) => {
  const rows = await withDb(c.env.DB.connectionString, (db) => recentJobs(db, DEMO_CUSTOMER, PAGE_SIZE));
  return c.json(rows.map(present));
});

app.get(`/api/jobs/:id{${UUID}}`, async (c) => {
  const [row] = await withDb(c.env.DB.connectionString, (db) => recentJobs(db, DEMO_CUSTOMER, 1, c.req.param("id")));
  return row ? c.json(present(row)) : c.json({ error: "No such job." }, 404);
});

/** PUT with an id chosen by the client: repeating it after a network error cannot create a second job. */
app.put(
  `/api/jobs/:id{${UUID}}`,
  bodyLimit({ maxSize: MAX_UPLOAD_BYTES, onError: (c) => c.json({ error: "The file is larger than 6 MB." }, 413) }),
  async (c) => {
    const id = c.req.param("id");
    const title = (c.req.query("title") ?? "").trim().slice(0, 120) || "Untitled";
    const file = new Uint8Array(await c.req.arrayBuffer());
    try {
      parseWav(file);
    } catch (error) {
      return c.json({ error: `Cannot use this file: ${error instanceof Error ? error.message : "unknown format"}.` }, 400);
    }

    return withDb(c.env.DB.connectionString, async (db) => {
      const existing = await findJob(db, id);
      if (!existing) {
        const inputKey = `inputs/${id}.wav`;
        await c.env.AUDIO.put(inputKey, file, { httpMetadata: { contentType: "audio/wav" } });
        await ensureCustomer(db, DEMO_CUSTOMER, "Demo customer");
        await createJob(db, { id, customerId: DEMO_CUSTOMER, title, inputKey, inputBytes: file.byteLength });
        // If this send fails the job still exists, and the sweep starts it.
        try {
          await c.env.EVENTS.send({ type: "job.created", jobId: id } satisfies JobEvent);
        } catch (error) {
          console.error(JSON.stringify({ message: "queue send failed, left to the sweep", jobId: id, error: String(error) }));
        }
      }
      return c.json({ id }, existing ? 200 : 201);
    });
  },
);

app.get(`/audio/:job{${UUID}}/:file{${UUID}\\.wav}`, (c) =>
  deliverAudio(c.env.AUDIO, `results/${c.req.param("job")}/${c.req.param("file")}`, c.req.raw),
);

/** What the GPU worker downloads. The link is signed, so inputs are not public. */
app.get(`/input/:job{${UUID}}`, async (c) => {
  const job = c.req.param("job");
  if (!(await verify(c.env.SIGNING_SECRET, "input", job, c.req.query("t")))) return c.text("Forbidden", 403);
  return deliverAudio(c.env.AUDIO, `inputs/${job}.wav`, c.req.raw);
});

/**
 * Takes the job id out of the webhook and nothing else. Output and state are read from /status later, so a
 * repeated, early or out-of-order webhook is harmless.
 */
app.post(`/webhooks/runpod/:attempt{${UUID}}`, async (c) => {
  const attemptId = c.req.param("attempt");
  if (!(await verify(c.env.SIGNING_SECRET, "webhook", attemptId, c.req.query("t")))) return c.text("Forbidden", 403);
  const body = await c.req.json<{ id?: unknown }>().catch(() => null);
  if (typeof body?.id !== "string") return c.text("No job id", 400);
  await c.env.EVENTS.send({ type: "gpu.webhook", attemptId, providerJobId: body.id } satisfies JobEvent);
  return c.text("ok");
});

/** Local demo only: tells the RunPod stand-in what should go wrong with a job. */
app.post(`/api/faults/:id{${UUID}}`, async (c) => {
  if (c.env.FAULT_PICKER !== "1") return c.notFound();
  const plan = new URL(`/_plan/${c.req.param("id")}`, c.env.RUNPOD_BASE_URL);
  const response = await fetch(plan, { method: "POST", body: await c.req.text() });
  return c.body(null, response.ok ? 204 : 502);
});

app.all("/api/*", (c) => c.json({ error: "Not found." }, 404));
