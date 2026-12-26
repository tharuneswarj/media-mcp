/** What the card and the library page share: asking the server about an image, and loading its versions. */
import type { CardJob, CardVersion } from "../src/tools/card.js";

export interface Result { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: Record<string, unknown> }

/** Where the editor runs: inside Claude, or on the library page. */
export interface Host {
  call(name: string, args: Record<string, unknown>): Promise<Result>;
  /** A version of the job's image, or a small copy of it. */
  load(jobId: string, version: CardVersion, small: boolean): Promise<Blob>;
  /** The user made or picked this version. */
  told?(version: CardVersion): void;
}

export const textOf = (r: Result) => r.content?.find((c) => c.type === "text")?.text ?? "";

/** The current state of each job, or an error the caller counts. */
export async function readJobs(host: Host, jobIds: string[]): Promise<CardJob[]> {
  const r = await host.call("media_card_state", { job_ids: jobIds });
  const jobs = r.structuredContent?.jobs as CardJob[] | undefined;
  if (r.isError || !jobs) throw new Error("no state");
  return jobs;
}

export async function showVersion(host: Host, jobId: string, version: CardVersion): Promise<void> {
  const r = await host.call("media_card_show", { job_id: jobId, index: 0, path: version.filePath });
  if (r.isError) throw new Error(textOf(r));
  host.told?.(version);
}

export const POLL_MS = 4_000;
export const MAX_POLL_FAILURES = 5;
export const finished = (job: CardJob) => job.state === "complete" || job.state === "failed";
