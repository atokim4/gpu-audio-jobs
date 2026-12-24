import type { JobView } from "../../src/job-view";
import type { Fault } from "../../standin/faults";

export type { Fault, JobView };
export type Settings = { gpuPriceMicroUsdPerSecond: number; faultPicker: boolean };

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init).catch(() => {
    throw new Error("Cannot reach the server. Check that the demo is still running.");
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `The server answered with ${response.status}.`);
  }
  return response.status === 204 ? (undefined as T) : ((await response.json()) as T);
}

export const getSettings = () => request<Settings>("/api/settings");
export const getJobs = () => request<JobView[]>("/api/jobs");
export const setFault = (id: string, fault: Fault) =>
  request<void>(`/api/faults/${id}`, { method: "POST", body: JSON.stringify({ seed: Math.floor(Math.random() * 1e9), faults: [fault] }) });
export const upload = (id: string, title: string, file: Blob) =>
  request<{ id: string }>(`/api/jobs/${id}?title=${encodeURIComponent(title)}`, { method: "PUT", body: file, headers: { "Content-Type": "audio/wav" } });
