import { useRef, useState, type SubmitEvent } from "react";
import { tune } from "../../scripts/tone";
import { setFault, upload, type Fault } from "./api";

const FAULT_LABELS: Record<Fault, string> = {
  lost_run_reply: "The reply to /run gets lost",
  webhook_dropped: "All three webhook calls fail",
  webhook_twice: "The webhook arrives twice",
  webhook_early: "The webhook is faster than the reply",
  result_expired: "The result expires before we fetch it",
  failed: "The GPU worker crashes once",
  timed_out: "The GPU run times out once",
};

export function NewJob({ faultPicker, onCreated }: { faultPicker: boolean; onCreated: () => Promise<void> }) {
  const [file, setFile] = useState<File>();
  const [fault, setFaultChoice] = useState<Fault | "">("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Kept until the upload succeeds: sending again after an error is then still the same job.
  const id = useRef(crypto.randomUUID());
  const count = useRef(0);

  async function send(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    setBusy(true);
    setError("");
    try {
      const seed = ++count.current;
      const body = file ?? new Blob([tune(24, 22_050, seed) as BlobPart], { type: "audio/wav" });
      const title = file ? file.name.replace(/\.wav$/i, "") : `Synthetic tune ${seed}`;
      if (fault) await setFault(id.current, fault);
      await upload(id.current, title, body);
      id.current = crypto.randomUUID();
      setFile(undefined);
      form.reset();
      await onCreated();
    } catch (problem) {
      setError((problem as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="new" onSubmit={send}>
      <div className="field">
        <label htmlFor="file">WAV file, up to 6 MB</label>
        <input id="file" type="file" accept=".wav,audio/wav" onChange={(e) => { setFile(e.target.files?.[0]); id.current = crypto.randomUUID(); }} />
      </div>
      {faultPicker && (
        <div className="field">
          <label htmlFor="fault">What goes wrong</label>
          <select id="fault" value={fault} onChange={(e) => setFaultChoice(e.target.value as Fault | "")}>
            <option value="">Nothing</option>
            {Object.entries(FAULT_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
      )}
      <button className="primary" disabled={busy}>{busy ? "Sending" : file ? "Process this file" : "Process a synthetic tune"}</button>
      {error && <p className="problem" role="alert">{error}</p>}
    </form>
  );
}
