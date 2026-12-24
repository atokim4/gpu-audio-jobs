import { app } from "./api";
import { consume, sweep, type JobEvent } from "./jobs/events";

export { AudioJobWorkflow } from "./jobs/workflow";

export default {
  fetch: app.fetch,
  queue: consume,
  async scheduled(_controller, env) {
    const woken = await sweep(env);
    if (woken > 0) console.log(JSON.stringify({ message: "sweep", woken }));
  },
} satisfies ExportedHandler<Env, JobEvent>;
