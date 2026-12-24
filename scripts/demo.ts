/** npm run demo: Postgres, the RunPod stand-in and the Worker, with data kept in .data between runs. */
import { existsSync } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { startStandin } from "../standin/server.ts";
import { ROOT, startPostgres, startWorker } from "./local.ts";

const PORT = Number(process.env.PORT ?? 8787);
const TIME_SCALE = Number(process.env.TIME_SCALE ?? 60);
const CRON_S = 300;

const data = join(ROOT, ".data");
await mkdir(data, { recursive: true });
if (!existsSync(join(ROOT, ".dev.vars"))) await copyFile(join(ROOT, ".dev.vars.example"), join(ROOT, ".dev.vars"));

const pg = await startPostgres({ port: 54390, dir: join(data, "postgres") });
const standin = await startStandin(8790, TIME_SCALE);
const url = `http://127.0.0.1:${PORT}`;
const worker = await startWorker({
  config: "wrangler.jsonc", port: PORT, databaseUrl: pg.url, persistTo: join(data, "cloudflare"),
  vars: { PUBLIC_URL: url, TIME_SCALE: `${TIME_SCALE}` },
  onLine: (line) => (line.includes('"message"') || line.includes("ERROR")) && console.log(line),
});
// `wrangler dev` does not fire cron triggers by itself.
const cron = setInterval(() => void fetch(`${url}/cdn-cgi/handler/scheduled`).catch(() => {}), (CRON_S * 1000) / TIME_SCALE);
console.log(`\n  ${url}\n\n  One second here stands for ${TIME_SCALE} seconds. Ctrl+C stops everything.\n`);

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(cron);
    await worker.stop();
    standin.close();
    await pg.stop();
    process.exit(0);
  });
}
