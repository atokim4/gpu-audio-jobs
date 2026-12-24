/** npm run bench: every version over all 280 seeds, two processes at a time, then the table. About 3 minutes. */
import { spawnSync, spawn } from "node:child_process";
import { join } from "node:path";
import { ROOT } from "../scripts/local.ts";

const tsx = join(ROOT, "node_modules/.bin/tsx");
const run = (...args: string[]) =>
  new Promise<void>((resolve, reject) =>
    spawn(tsx, ["bench/run.ts", ...args], { cwd: ROOT, stdio: "inherit" }).on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${args} failed`)))),
  );
await Promise.all([run("naive"), run("naive-dedupe")]);
await Promise.all([run("ours", "1/2"), run("ours", "2/2")]);
process.exitCode = spawnSync(tsx, ["bench/table.ts"], { cwd: ROOT, stdio: "inherit" }).status ?? 1;
