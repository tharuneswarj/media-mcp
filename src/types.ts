import type { GoogleGenAI } from "@google/genai";
import type { BrandKit, Config } from "./config.js";
import type { StorageAdapter } from "./core/storage/types.js";

// ── Errors ───────────────────────────────────────────────────────────────────
export type ErrorKind =
  | "safety" | "quota" | "overloaded" | "invalid_model"
  | "expired_session" | "invalid_input" | "network" | "interrupted" | "unknown";

export interface ClassifiedError {
  kind: ErrorKind;
  message: string;   // what happened
  guidance: string;  // what to do about it
}

// ── Generation results (core layer) ─────────────────────────────────────────
export interface MediaBlob {
  base64Data: string;
  mimeType: string;
}

// Not a discriminated union: always guard error access with ?. — success=false implies error is set by convention, not by the type system.
export interface GenResult {
  success: boolean;
  model: string;
  prompt: string;
  media: MediaBlob[];
  textResponse?: string;
  interactionId?: string; // set when produced via the Interactions API
  error?: ClassifiedError;
}

// ── Storage layer ────────────────────────────────────────────────────────────
// NOTE: distinct from ModelKind in constants.ts — music and tts both produce MediaKind "audio".
export type MediaKind = "image" | "video" | "audio";

export interface SavedMedia {
  filePath: string;
  filename: string;
  mimeType: string;
  url: string | null; // always null on local disk; R2 presigned URL later
}

export interface Sidecar {
  prompt: string;
  model: string;
  params: Record<string, unknown>;
  estimated_cost: number;
  created: string;
  job_id?: string;
  session_id?: string;
  source_files?: string[];
}

export interface MediaListing {
  filename: string;
  filePath: string;
  kind: MediaKind;
  size: number;
  created: Date;
  promptSnippet?: string; // from sidecar, if present
}

/** One version of a picture that may have been edited. */
export interface MediaVersion {
  filePath: string;
  mimeType: string;
  size: number;
  shown: boolean;
  sidecar?: Sidecar;
}

// ── Jobs ─────────────────────────────────────────────────────────────────────
// "opened" is a local image the user opened in the editor: free, already complete.
// "video-veo" is only read from v2.0 ledgers; nothing creates it any more.
export type JobKind = "image-bg" | "video-veo" | "video-omni" | "music" | "speech" | "batch" | "opened";
export type JobState = "pending" | "running" | "retrying" | "complete" | "failed";

export interface JobRecord {
  id: string;
  kind: JobKind;
  state: JobState;
  model: string;
  prompt: string;
  remoteRef?: string; // batch job name / remote file name
  attempts: number;
  estimatedCost: number;
  created: string; // ISO
  updated: string; // ISO
  outputs: string[]; // absolute file paths
  error?: ClassifiedError;
  meta?: Record<string, unknown>; // prefix, outputDir, params — whatever finalization needs
}

// ── Sessions (multi-turn refinement) ─────────────────────────────────────────
export interface SessionRecord {
  sessionId: string;
  model: string;
  lastInteractionId: string;
  mediaKind: MediaKind;
  lastOutputPath: string;
  created: string;
  updated: string;
}

// ── Stores and job running (files on a PC, or D1 and Workflows in the cloud) ─
export type Awaitable<T> = T | Promise<T>;

export interface JobStore {
  create(input: { kind: JobKind; model: string; prompt: string; estimatedCost: number; meta?: Record<string, unknown> }): Promise<JobRecord>;
  update(id: string, patch: Partial<JobRecord>): Promise<JobRecord>;
  get(id: string): Awaitable<JobRecord | undefined>;
  list(opts?: { state?: JobState; limit?: number }): Awaitable<JobRecord[]>;
  incomplete(): Awaitable<JobRecord[]>;
  spendSummary(): Awaitable<{ todayUsd: number; totalUsd: number; failedUsd: number; jobs: number }>;
}

export interface SessionStoreLike {
  create(input: Pick<SessionRecord, "model" | "mediaKind" | "lastInteractionId" | "lastOutputPath">): Promise<SessionRecord>;
  get(id: string): Awaitable<SessionRecord | undefined>;
  update(id: string, patch: Partial<Pick<SessionRecord, "lastInteractionId" | "lastOutputPath">>): Promise<SessionRecord>;
}

export interface JobRunner {
  /** Run a job's work outside the request. `work` handles its own errors and never rejects. */
  start(jobId: string, work: () => Promise<void>): Awaitable<void>;
  /** Call `check` every `everyMs` until it returns true. */
  poll(jobId: string, check: () => Promise<boolean>, everyMs: number): Awaitable<void>;
  /** Wait until the job is finished, or for `ms` at most. */
  settle(jobId: string, ms: number): Promise<void>;
}

// ── Dependency injection ─────────────────────────────────────────────────────
export interface Deps {
  config: Config;
  storage: StorageAdapter;
  registry: JobStore;
  sessions: SessionStoreLike;
  runner: JobRunner;
  /** The built result card (ui/card.*). */
  cardHtml: () => Awaitable<string>;
  /** First frame of a video; absent where ffmpeg can't run. */
  poster?: { available(): boolean; extract(path: string): MediaBlob | null };
  /** Prompts already expanded for the job being run, so they aren't expanded (and changed) twice. */
  enhancedPrompt?: string;
  ai: GoogleGenAI;
  brands: Record<string, BrandKit>; // loaded from brands.json at startup
}
