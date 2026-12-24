/**
 * EXPLAIN (ANALYZE, BUFFERS) for the three queries the app runs all the time, on 100,000 jobs.
 * The SQL comes from the same Drizzle functions the Worker uses. tsx bench/plans.ts
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "../src/db/schema.ts";
import { attemptsOf, recentJobs, staleJobs } from "../src/jobs/store.ts";
import { ROOT, startPostgres } from "../scripts/local.ts";

const pg = await startPostgres();
try {
  const { pool } = pg;
  // 500 customers. One of them owns 10,000 jobs, the hard case for a "recent jobs" list. 200 jobs are open.
  await pool.query(`
    insert into customers select ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid, 'c' || i from generate_series(1, 500) i;
    insert into jobs (id, customer_id, title, status, input_key, input_bytes, output_key, output_bytes, duration_ms, peaks, created_at, updated_at)
    select gen_random_uuid(),
           ('00000000-0000-4000-8000-' || lpad((case when i % 10 = 0 then 1 else 1 + i % 500 end)::text, 12, '0'))::uuid,
           'track ' || i, case when i % 500 = 7 then 'running' else 'done' end, 'k', 1000000, 'o', 1000000, 180000,
           (select jsonb_agg((i + s) % 100) from generate_series(1, 240) s),
           now() - i * interval '1 minute', now() - i * interval '1 minute'
    from generate_series(1, 100000) i;
    insert into attempts (id, job_id, n, state, provider_job_id, gpu_ms)
      select gen_random_uuid(), id, 1, 'won', gen_random_uuid()::text, 60000 from jobs;
    insert into attempts (id, job_id, n, state, provider_job_id, gpu_ms)
      select gen_random_uuid(), id, 2, 'duplicate', gen_random_uuid()::text, 60000 from jobs where random() < 0.05;
    insert into charges (job_id, customer_id, amount_microusd) select id, customer_id, 11400 from jobs where status = 'done';
  `);
  for (const table of ["jobs", "attempts", "charges"]) await pool.query(`vacuum analyze ${table}`);

  const db = drizzle(pool, { schema });
  const big = "00000000-0000-4000-8000-000000000001";
  const { rows } = await pool.query("select id from jobs order by created_at desc offset 50000 limit 1");
  const queries = {
    "1. A customer's 20 most recent jobs with GPU time and charge (this customer has 10,000 jobs)": recentJobs(db, big, 20),
    "2. All GPU runs of one job (every check and every webhook)": attemptsOf(db, rows[0].id),
    "3. Open jobs without a heartbeat for 15 minutes (the sweep)": staleJobs(db, new Date(Date.now() - 15 * 60_000), 100),
  };
  let report = "100,000 jobs, 105,000 or so attempts, Postgres 18, local disk, warm cache, last of 3 runs\n";
  for (const [name, query] of Object.entries(queries)) {
    const { sql, params } = query.toSQL();
    let plan: string[] = [];
    for (let i = 0; i < 3; i++) plan = (await pool.query(`explain (analyze, buffers, costs off) ${sql}`, params)).rows.map((r) => r["QUERY PLAN"]);
    report += `\n## ${name}\n\n${sql}\n\n${plan.join("\n")}\n`;
  }
  await writeFile(join(ROOT, "bench/results/plans.txt"), report);
  console.log(report);
} finally {
  await pg.stop();
}
