/** Starts the pieces everything local needs: Postgres, the stand-in and a Worker on workerd. */
import EmbeddedPostgres from "embedded-postgres";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

export const ROOT = join(import.meta.dirname, "..");

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer().once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

/** A fresh Postgres 18 in a temp folder, or in `dir` if the data should survive. */
export async function startPostgres(options: { port?: number; dir?: string; migrations?: string } = {}) {
  const port = options.port ?? (await freePort());
  const dir = options.dir ?? (await mkdtemp(join(tmpdir(), "gpu-audio-pg-")));
  const server = new EmbeddedPostgres({
    databaseDir: dir, user: "app", password: "app", port, persistent: !!options.dir,
    postgresFlags: ["-c", "max_connections=300", "-c", "listen_addresses=127.0.0.1"],
    onLog: () => {}, onError: () => {},
  });
  const fresh = !options.dir || !existsSync(join(dir, "PG_VERSION"));
  if (fresh) await server.initialise();
  await server.start();
  if (fresh) await server.createDatabase("app");
  const url = `postgres://app:app@127.0.0.1:${port}/app`;
  const pool = new Pool({ connectionString: url, max: 5 });
  pool.on("error", () => {});
  await migrate(drizzle(pool), { migrationsFolder: options.migrations ?? join(ROOT, "drizzle") });
  return {
    url,
    pool,
    async stop() {
      await pool.end();
      await server.stop();
      if (!options.dir) await rm(dir, { recursive: true, force: true });
    },
  };
}

export type WorkerOptions = {
  config: string;
  cwd?: string;
  port: number;
  databaseUrl: string;
  vars: Record<string, string>;
  persistTo?: string;
  onLine?: (line: string) => void;
};

export async function startWorker(options: WorkerOptions) {
  const { port, databaseUrl, vars } = options;
  const state = options.persistTo ?? (await mkdtemp(join(tmpdir(), "gpu-audio-cf-")));
  const inspector = await freePort();
  const args = ["dev", "-c", options.config, "--port", `${port}`, "--ip", "127.0.0.1", "--inspector-port", `${inspector}`, "--persist-to", state, "--show-interactive-dev-session=false", "--log-level", "log"];
  for (const [name, value] of Object.entries(vars)) args.push("--var", `${name}:${value}`);
  const child: ChildProcess = spawn(join(ROOT, "node_modules/.bin/wrangler"), args, {
    cwd: options.cwd ?? ROOT,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB: databaseUrl, WRANGLER_SEND_METRICS: "false", NO_COLOR: "1", CI: "1" },
  });
  let log = "";
  const read = (chunk: Buffer) => {
    log = (log + chunk).slice(-200_000);
    if (options.onLine) for (const line of String(chunk).split("\n")) if (line.trim()) options.onLine(line);
  };
  child.stdout!.on("data", read);
  child.stderr!.on("data", read);

  const stop = async () => {
    if (child.exitCode === null) {
      const gone = new Promise((resolve) => child.once("exit", resolve));
      try { process.kill(-child.pid!, "SIGTERM"); } catch { /* already gone */ }
      await Promise.race([gone, sleep(5000)]);
      try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ }
    }
    if (!options.persistTo) await rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  for (let i = 0; !log.includes("Ready on"); i++) {
    if (i > 300 || child.exitCode !== null) {
      await stop();
      throw new Error(`Worker did not start:\n${log}`);
    }
    await sleep(100);
  }
  return { url: `http://127.0.0.1:${port}`, log: () => log, stop };
}
