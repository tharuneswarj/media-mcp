import type { ClassifiedError, Deps, GenResult, JobRecord, MediaKind, SavedMedia } from "../types.js";
import { INLINE_IMAGE_MAX_BYTES, SAFE_TIMEOUT_MS } from "../constants.js";
import { formatCost } from "../core/cost.js";
import { classifyGeminiError, isRetryable, JobError } from "../core/errors.js";

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ToolResult {
  content: ContentBlock[];
  isError?: boolean;
  [key: string]: unknown; // MCP SDK compatibility
}

export function jsonBlock(obj: unknown): ContentBlock {
  return { type: "text", text: JSON.stringify(obj, null, 2) };
}

export function errorResult(message: string, guidance?: string): ToolResult {
  return { content: [{ type: "text", text: guidance ? `Error: ${message}\nWhat to do: ${guidance}` : `Error: ${message}` }], isError: true };
}

/** Start a job's work outside the request. What `work` returns is stored with the finished job;
 *  what it throws becomes the job's error. */
export async function startJob(deps: Deps, job: JobRecord, work: () => Promise<Pick<JobRecord, "outputs"> & { meta?: Record<string, unknown> }>): Promise<void> {
  await deps.runner.start(job.id, async () => {
    try {
      await deps.registry.update(job.id, { state: "running" });
      const { outputs, meta } = await work();
      // Re-read live meta: `job` was captured at launch and may be stale by now.
      await deps.registry.update(job.id, { state: "complete", outputs, meta: { ...(await deps.registry.get(job.id))?.meta, ...meta } });
      console.error(`[background] ${job.id} complete: ${outputs.join(", ")}`);
    } catch (err) {
      const error = classifyGeminiError(err);
      await deps.registry.update(job.id, { state: "failed", error });
      console.error(`[background] ${job.id} failed: ${error.message}`);
    }
  });
}

/** Give a job `waitMs` to finish, then answer with its files, its error, or "pending". */
export async function answerWithJob(deps: Deps, jobId: string, opts: { waitMs?: number; extra?: Record<string, unknown> } = {}): Promise<ToolResult> {
  await deps.runner.settle(jobId, opts.waitMs ?? SAFE_TIMEOUT_MS);
  const job = await deps.registry.get(jobId);
  if (job?.state === "failed") return errorResult(job.error?.message ?? "Generation failed.", job.error?.guidance);
  const estimated_cost = job?.estimatedCost ?? 0;
  if (job?.state !== "complete") {
    return {
      content: [jsonBlock({
        status: "pending",
        job_id: jobId,
        message: "Generation is taking longer than the interactive window. It continues in the background and will save when done (with auto-retry on overload).",
        estimated_cost,
        tip: "Check media_get_job or media_list_media in ~30-60s.",
        ...opts.extra,
      })],
    };
  }
  const { images, tooLarge } = await inlineImages(deps, job.outputs);
  const meta = (job.meta ?? {}) as { sessionId?: string; startedFresh?: boolean; text?: string };
  return {
    content: [jsonBlock({
      status: "complete",
      model: job.model,
      files: await Promise.all(job.outputs.map((p) => fileInfo(deps, p))),
      estimated_cost,
      estimated_cost_display: formatCost(estimated_cost, deps.config),
      textResponse: meta.text || undefined,
      ...(tooLarge ? { note: "image too large to inline — open the file" } : {}),
      job_id: jobId, session_id: meta.sessionId, started_fresh: meta.startedFresh,
      ...opts.extra,
    }), ...images],
  };
}

export async function fileInfo(deps: Deps, filePath: string): Promise<{ filename: string; filePath: string; url: string | null }> {
  return { filename: filePath.split(/[\\/]/).at(-1) ?? filePath, filePath, url: (await deps.storage.link?.(filePath)) ?? null };
}

/** Image blocks for the chat. Large files are skipped by size before they are read. */
export async function inlineImages(deps: Deps, paths: string[]): Promise<{ images: ContentBlock[]; tooLarge: boolean }> {
  const images: ContentBlock[] = [];
  let tooLarge = false;
  for (const p of paths) {
    const info = await deps.storage.readRange(p, 0, 0);
    if (!info?.mimeType.startsWith("image/")) continue;
    if (info.size > INLINE_IMAGE_MAX_BYTES) { tooLarge = true; continue; }
    const img = await deps.storage.readFileAsBase64(p);
    if (img) images.push({ type: "image", data: img.base64Data, mimeType: img.mimeType });
  }
  return { images, tooLarge };
}

const BACKOFF_MS = [5_000, 15_000, 45_000];

/** Retry a GenResult-returning call on retryable classified errors (overload/quota/network); throw the last failure. */
export async function generateWithRetries(deps: Deps, jobId: string, fn: () => Promise<GenResult>): Promise<GenResult> {
  for (let attempt = 1; ; attempt++) {
    if (attempt > 1) await deps.registry.update(jobId, { state: "retrying", attempts: attempt });
    const result = await fn();
    if (result.success) return result;
    const error: ClassifiedError = result.error ?? { kind: "unknown", message: "Generation failed.", guidance: "Re-run the generation." };
    if (!isRetryable(error.kind) || attempt >= deps.config.retryMaxAttempts) throw new JobError(error);
    await new Promise((r) => setTimeout(r, BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)]));
  }
}

/** Save every media blob in a result + sidecars. Returns saved files. */
export async function saveResult(
  deps: Deps,
  result: GenResult,
  opts: {
    kind: MediaKind; prefix: string; outputDir?: string;
    params: Record<string, unknown>; estimatedCost: number;
    jobId?: string; sessionId?: string; sourceFiles?: string[]; versionOf?: string; variantIndex?: number;
  }
): Promise<SavedMedia[]> {
  const saved: SavedMedia[] = [];
  for (let i = 0; i < result.media.length; i++) {
    const blob = result.media[i];
    const file = await deps.storage.saveMedia({
      bytes: Buffer.from(blob.base64Data, "base64"),
      mimeType: blob.mimeType,
      kind: opts.kind,
      prefix: opts.prefix,
      outputDir: opts.outputDir,
      index: opts.variantIndex ?? (result.media.length > 1 ? i : undefined),
      versionOf: opts.versionOf,
    });
    await deps.storage.writeSidecar(file.filePath, {
      prompt: result.prompt,
      model: result.model,
      params: opts.params,
      estimated_cost: opts.estimatedCost,
      created: new Date().toISOString(),
      job_id: opts.jobId,
      session_id: opts.sessionId,
      source_files: opts.sourceFiles,
    });
    saved.push(file);
  }
  return saved;
}

/** One image job from start to answer: retries, saving and the 50s window for a direct reply. */
export async function runInteractiveImage(
  deps: Deps,
  opts: {
    makePromise: () => Promise<GenResult>;
    prefix: string; outputDir?: string; prompt: string; model: string;
    estimatedCost: number; params: Record<string, unknown>; sourceFiles?: string[];
    /** The one image this is an edit of. The result becomes its next version, unless it goes to a folder of its own. */
    versionOf?: string;
    /** Extra fields surfaced in BOTH the pending and complete responses (e.g. enhanced_prompt). */
    extra?: Record<string, unknown>;
    /** How long to wait before answering "pending"; 0 answers at once. */
    waitMs?: number;
    /** After success: extra job meta, such as a session id. */
    after?: (result: GenResult, saved: SavedMedia[]) => Promise<Record<string, unknown>>;
  }
): Promise<ToolResult> {
  const versionOf = opts.outputDir ? undefined : opts.versionOf;
  const job = await deps.registry.create({
    kind: "image-bg", model: opts.model, prompt: opts.prompt, estimatedCost: opts.estimatedCost,
    meta: { prefix: opts.prefix, outputDir: opts.outputDir, params: opts.params, versionOf },
  });
  await startJob(deps, job, async () => {
    const result = await generateWithRetries(deps, job.id, opts.makePromise);
    const saved = await saveResult(deps, result, {
      kind: "image", prefix: opts.prefix, outputDir: opts.outputDir, params: opts.params,
      estimatedCost: opts.estimatedCost, jobId: job.id, sourceFiles: opts.sourceFiles, versionOf,
    });
    return { outputs: saved.map((s) => s.filePath), meta: { text: result.textResponse, ...(await opts.after?.(result, saved)) } };
  });
  return answerWithJob(deps, job.id, { waitMs: opts.waitMs, extra: opts.extra });
}
