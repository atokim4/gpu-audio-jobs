/** Merges the raw lines and prints the table in the README. tsx bench/table.ts [folder] */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ROOT } from "../scripts/local.ts";
import { FAULTS } from "../standin/faults.ts";

type Row = { seed: number; group: string; faults: string[]; delivered: boolean; lostPaidOutput: boolean; charges: number; gpuJobs: number };
const dir = process.argv[2] ?? join(ROOT, "bench/results");
const files = await readdir(dir);

async function load(version: string): Promise<Row[]> {
  const parts = files.filter((f) => new RegExp(`^${version}(\\.\\d+)?\\.jsonl$`).test(f));
  const text = (await Promise.all(parts.map((f) => readFile(join(dir, f), "utf8")))).join("");
  const rows = text.trim().split("\n").map((line) => JSON.parse(line) as Row).sort((a, b) => a.seed - b.seed);
  if (rows.length !== 280 || new Set(rows.map((r) => r.seed)).size !== 280) throw new Error(`${version}: expected 280 seeds, found ${rows.length}`);
  return rows;
}

const versions = ["naive", "naive-dedupe", "ours"] as const;
const data = Object.fromEntries(await Promise.all(versions.map(async (v) => [v, await load(v)]))) as Record<(typeof versions)[number], Row[]>;
const measures = {
  "customer got no audio": (rows: Row[]) => rows.filter((r) => !r.delivered).length,
  "of those, a GPU run had finished": (rows: Row[]) => rows.filter((r) => r.lostPaidOutput).length,
  "charged more than once": (rows: Row[]) => rows.filter((r) => r.charges > 1).length,
  "extra GPU jobs": (rows: Row[]) => rows.reduce((n, r) => n + r.gpuJobs - 1, 0),
};
const lines = [
  `| fault (seeds) | ${Object.keys(measures).join(" | ")} |`,
  `|---|${Object.keys(measures).map(() => "---:").join("|")}|`,
];
for (const group of [...FAULTS, "mixed", "all"]) {
  const pick = (rows: Row[]) => rows.filter((r) => group === "all" || r.group === group);
  const cells = Object.values(measures).map((m) => versions.map((v) => m(pick(data[v]))).join(" / "));
  lines.push(`| ${group} (${pick(data.ours).length}) | ${cells.join(" | ")} |`);
}
const table = `Each cell: ${versions.join(" / ")}\n\n${lines.join("\n")}\n`;
await writeFile(join(dir, "table.md"), table);
console.log(table);
