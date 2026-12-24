/** The four RunPod queue endpoint calls we need. Every result says what we know, not only what we got. */

const REQUEST_TIMEOUT_MS = 15_000;

export type RunResult =
  | { kind: "accepted"; id: string }
  /** The request was refused, so no job exists. */
  | { kind: "rejected"; retryable: boolean; detail: string }
  /** Timeout, dropped connection or 5xx. RunPod documents that the job may have been queued anyway. */
  | { kind: "unknown"; detail: string };

export type JobView =
  | { kind: "pending" }
  | { kind: "completed"; output: unknown; gpuMs: number }
  | { kind: "failed"; reason: string; canRetry: boolean; gpuMs: number }
  /** 404: past the retention window or never existed. */
  | { kind: "gone" }
  | { kind: "unreachable"; detail: string };

/** "unknown": no usable reply, so it may or may not have happened. */
export type CommandResult = "ok" | "refused" | "unknown";

export class RunPod {
  constructor(private readonly baseUrl: string, private readonly apiKey: string) {}

  async run(input: unknown, webhook: string): Promise<RunResult> {
    try {
      const response = await this.call("POST", "/run", { input, webhook });
      if (response.status >= 500) return { kind: "unknown", detail: `HTTP ${response.status}` };
      if (!response.ok) return { kind: "rejected", retryable: response.status === 429, detail: `HTTP ${response.status}` };
      const body = await response.json<{ id?: unknown }>();
      return typeof body.id === "string" ? { kind: "accepted", id: body.id } : { kind: "unknown", detail: "no id in reply" };
    } catch (error) {
      return { kind: "unknown", detail: String(error) };
    }
  }

  async status(id: string): Promise<JobView> {
    try {
      const response = await this.call("GET", `/status/${encodeURIComponent(id)}`);
      if (response.status === 404) return { kind: "gone" };
      if (!response.ok) return { kind: "unreachable", detail: `HTTP ${response.status}` };
      const body = await response.json<{ status?: string; output?: unknown; executionTime?: number; error?: string }>();
      const gpuMs = Math.max(0, Math.round(body.executionTime ?? 0));
      switch (body.status) {
        case "COMPLETED":
          return { kind: "completed", output: body.output, gpuMs };
        case "FAILED":
        case "TIMED_OUT":
          return { kind: "failed", reason: body.error ?? body.status, canRetry: true, gpuMs };
        case "CANCELLED":
          return { kind: "failed", reason: "CANCELLED", canRetry: false, gpuMs };
        default:
          return { kind: "pending" };
      }
    } catch (error) {
      return { kind: "unreachable", detail: String(error) };
    }
  }

  /** Requeues a FAILED or TIMED_OUT job under the same id, so it can never add a second job. */
  retry(id: string): Promise<CommandResult> {
    return this.command(`/retry/${encodeURIComponent(id)}`);
  }

  cancel(id: string): Promise<CommandResult> {
    return this.command(`/cancel/${encodeURIComponent(id)}`);
  }

  private async command(path: string): Promise<CommandResult> {
    try {
      const response = await this.call("POST", path);
      await response.body?.cancel();
      return response.ok ? "ok" : response.status >= 500 || response.status === 429 ? "unknown" : "refused";
    } catch {
      return "unknown";
    }
  }

  private call(method: string, path: string, body?: unknown): Promise<Response> {
    return fetch(this.baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${this.apiKey}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }
}
