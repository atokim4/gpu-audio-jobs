import { useCallback, useEffect, useState } from "react";
import { getJobs, getSettings, type JobView, type Settings } from "./api";
import { JobRow } from "./JobRow";
import { NewJob } from "./NewJob";

const isOpen = (job: JobView) => job.status === "queued" || job.status === "running";

export function App() {
  const [settings, setSettings] = useState<Settings>();
  const [jobs, setJobs] = useState<JobView[]>();
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    try {
      setJobs(await getJobs());
      setError("");
    } catch (problem) {
      setError((problem as Error).message);
    }
  }, []);

  useEffect(() => {
    getSettings().then(setSettings, (problem: Error) => setError(problem.message));
    void refresh();
  }, [refresh]);

  const waiting = !jobs || error !== "" || jobs.some(isOpen);
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => void refresh(), 700);
    return () => clearInterval(timer);
  }, [waiting, refresh]);

  return (
    <>
      <header>
        <div className="wrap">
          <h1>GPU audio jobs</h1>
          <p>Local demo. The GPU endpoint is a stand-in, so nothing here is billed.</p>
        </div>
      </header>
      <main className="wrap">
        <NewJob faultPicker={settings?.faultPicker ?? false} onCreated={refresh} />
        <section aria-labelledby="tracks">
          <h2 id="tracks">Tracks</h2>
          {error && <p className="problem" role="alert">{error}</p>}
          {!jobs && !error && <p className="quiet">Loading tracks</p>}
          {jobs?.length === 0 && <p className="quiet">No tracks yet. Send one and its result will show up here with a waveform and its cost.</p>}
          <ol className="tracks">
            {jobs?.map((job) => <JobRow key={job.id} job={job} price={settings?.gpuPriceMicroUsdPerSecond} />)}
          </ol>
        </section>
      </main>
    </>
  );
}
