/**
 * media-mcp — the result card: an MCP App (ui/card.*) that shows or plays a generated file in the
 * chat. Hosts without MCP Apps ignore all of this and keep using the plain tool results.
 *
 * The card finds its jobs from the job_id / job_ids in the tool result's JSON, then reads
 * everything through the two app-only tools below. It never starts paid work itself: its
 * buttons write a message with the price in it, and Claude makes the call. The one exception is
 * Apply in the image editor (editor.ts).
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Deps, JobRecord } from "../types.js";
import { IMAGE_MODELS, MUSIC_MODELS, OMNI_MAX_TOTAL_SECONDS, TTS_MODEL_ID, VIDEO_MODELS, type ImageResolution, type VideoResolution } from "../constants.js";
import { estimateCost, formatCost } from "../core/cost.js";
import { errorResult } from "./shared.js";

const CARD_URI = "ui://media-mcp/card.html";
export const APP_ONLY = { ui: { resourceUri: CARD_URI, visibility: ["app"] } };

/** Spread into a tool's config to show its result in the card. */
export const CARD_META = { ui: { resourceUri: CARD_URI } };

const MODEL_NAMES = new Map<string, string>([
  ...[IMAGE_MODELS, VIDEO_MODELS, MUSIC_MODELS].flatMap((r) => Object.values(r)).map((m) => [m.id, m.name] as const),
  [TTS_MODEL_ID, "Gemini 3.8 TTS"],
]);
export const EDITOR_SIZES = ["1K", "2K", "4K"] as const;
const EDITOR_SHAPES = ["1:1", "4:5", "3:4", "4:3", "16:9", "9:16"] as const;
const VARIANT_COUNT = 3;
const MAX_CHUNK = 512 * 1024;

export interface CardFile { filename: string; filePath: string; mimeType: string; size: number }
export interface CardVersion extends CardFile {
  /** The request that made it. */
  note: string;
  /** Position of the version it was made from, when that isn't the one before it. */
  from?: number;
}
/** A picture with all its edits, oldest first. */
export interface CardPicture {
  versions: CardVersion[];
  shown: number;
  /** The next version, if one is being made. */
  making?: { job_id: string; note: string };
  /** Where to find it in the library page. */
  library?: string;
}
export interface CardAction { label: string; message: string }
export interface CardJob {
  job_id: string;
  state: JobRecord["state"];
  kind: "image" | "video" | "audio";
  prompt: string;
  details: string;
  cost: string;
  error?: string;
  files: CardFile[];
  /** Ready-to-send requests, each labelled with its price. */
  extend?: CardAction[];
  variants?: CardAction;
  edit?: { context: string; hint: string };
  /** Images only. Read from the storage each time, so a card that Claude reloads shows the latest edit again. */
  picture?: CardPicture;
  /** Images only: what the full-screen editor needs. */
  editor?: { prices: Record<(typeof EDITOR_SIZES)[number], string>; shapes: readonly string[] };
}

type Params = {
  resolution?: string; duration_seconds?: number; total_seconds?: number; aspect_ratio?: string; voice?: string;
  source_images?: unknown; references_used?: unknown; refinement?: unknown; video_path?: unknown; brand?: string;
};

const nameOf = (filePath: string) => filePath.split(/[\\/]/).at(-1) ?? filePath;
const short = (text: string) => (text.length > 200 ? `${text.slice(0, 200)}…` : text);

/** The file a card tool may use: a job's own output, or another version of it. */
export async function versionPath(deps: Deps, at: { job_id: string; index: number; path?: string }): Promise<string | undefined> {
  const own = (await deps.registry.get(at.job_id))?.outputs.at(at.index);
  if (!own || !at.path || at.path === own) return own;
  return (await deps.storage.versions(own)).find((v) => v.filePath === at.path)?.filePath;
}

async function describePicture(deps: Deps, file: string): Promise<CardPicture | undefined> {
  const found = await deps.storage.versions(file);
  if (!found.length) return undefined;
  const paths = found.map((v) => v.filePath);
  const versions = await Promise.all(found.map(async (v, i): Promise<CardVersion> => {
    const from = paths.indexOf(v.sidecar?.source_files?.[0] ?? "");
    // The job has the request as the user wrote it; the sidecar has what was sent to Google.
    const request = v.sidecar?.job_id ? (await deps.registry.get(v.sidecar.job_id))?.prompt : undefined;
    return { filename: nameOf(v.filePath), filePath: v.filePath, mimeType: v.mimeType, size: v.size, note: short(request ?? v.sidecar?.prompt ?? ""), ...(from >= 0 && from < i - 1 ? { from } : {}) };
  }));
  let making: CardPicture["making"];
  for (const job of await deps.registry.incomplete()) {
    const source = job.meta?.versionOf as string | undefined;
    if (source && (await deps.storage.versions(source))[0]?.filePath === paths[0]) making = { job_id: job.id, note: short(job.prompt) };
  }
  return { versions, shown: found.findIndex((v) => v.shown), making, library: deps.storage.libraryLink?.(paths[0]) };
}

export async function describeJob(deps: Deps, job: JobRecord): Promise<CardJob> {
  const kind = job.kind.startsWith("video") ? "video" : job.kind === "music" || job.kind === "speech" ? "audio" : "image";
  const files: CardFile[] = [];
  for (const filePath of job.state === "complete" ? job.outputs : []) {
    const info = await deps.storage.readRange(filePath, 0, 0);
    if (info) files.push({ filename: nameOf(filePath), filePath, mimeType: info.mimeType, size: info.size });
  }
  const picture = kind === "image" && job.state === "complete" && job.outputs[0] ? await describePicture(deps, job.outputs[0]) : undefined;
  const first = picture?.versions[picture.shown] ?? files.at(0);
  const p: Params = (first && (await deps.storage.readSidecar(first.filePath))?.params) ?? (job.meta?.params as Params | undefined) ?? {};
  const seconds = p.total_seconds ?? p.duration_seconds;
  const cost = (usd: number) => formatCost(usd, deps.config);
  const card: CardJob = {
    job_id: job.id, state: job.state, kind, files,
    prompt: short(job.prompt), picture,
    details: [seconds && `${seconds}s`, p.resolution, p.aspect_ratio, p.voice, MODEL_NAMES.get(job.model) ?? job.model].filter(Boolean).join(" · "),
    cost: job.kind === "opened" ? "" : cost(job.estimatedCost),
    error: job.state === "failed" ? [job.error?.message, job.error?.guidance].filter(Boolean).join(" ") || "Generation failed."
      : job.state === "complete" && !first ? "The file has been moved or deleted." : undefined,
  };
  if (!first) return card;

  if (kind === "video" && job.model === VIDEO_MODELS.omni.id) {
    const resolution = (p.resolution ?? "720p") as VideoResolution;
    const price = (s: number | undefined, r: VideoResolution) => cost(estimateCost({ kind: "video", model: job.model, resolution: r, durationSeconds: s }));
    if (seconds) {
      card.extend = [3, 5, 10].filter((s) => seconds + s <= OMNI_MAX_TOTAL_SECONDS).map((s) => ({
        label: `+${s}s · ${price(s, resolution)}`,
        message: `Extend this video by ${s} seconds, for about ${price(s, resolution)}: ${first.filePath}\nCarry the action on naturally.`,
      }));
    }
    card.edit = {
      context: `The user picked this video in the result card. Their next message describes the change they want. Use media_edit_video with video_path: ${first.filePath}`,
      hint: `Now type the change in the chat. An edit costs about ${price(p.total_seconds, "720p")}.`,
    };
  } else if (kind === "image") {
    const price = (size: ImageResolution) => cost(estimateCost({ kind: "image", model: IMAGE_MODELS["nano-banana-3"].id, resolution: size }));
    card.editor = { prices: { "1K": price("1K"), "2K": price("2K"), "4K": price("4K") }, shapes: EDITOR_SHAPES };
    const unit = estimateCost({ kind: "image", model: job.model || IMAGE_MODELS["nano-banana-3"].id, resolution: p.resolution as ImageResolution | undefined });
    card.edit = {
      context: `The user picked this image in the result card. Their next message describes the change they want. Use media_edit_image with image_path: ${first.filePath}`,
      hint: `Now type the change in the chat. An edit costs about ${cost(unit)}.`,
    };
    // Variants repeat a text prompt, so they only make sense for images made from one.
    if (!p.source_images && !p.references_used && !p.refinement && !p.video_path && job.prompt.length <= 5000) {
      const total = cost(unit * VARIANT_COUNT);
      card.variants = {
        label: `${VARIANT_COUNT} variants · ${total}`,
        message: `Make ${VARIANT_COUNT} variants of this image with the same prompt and settings, for about ${total}: ${first.filePath}`,
      };
    }
  }
  return card;
}

export function registerCard(server: McpServer, deps: Deps): void {
  server.registerResource("media-card", CARD_URI, { mimeType: "text/html;profile=mcp-app", description: "Result card for generated media" }, async () => ({
    contents: [{
      uri: CARD_URI, mimeType: "text/html;profile=mcp-app", text: await deps.cardHtml(),
      _meta: { ui: { csp: { resourceDomains: ["blob:"] }, prefersBorder: true } },
    }],
  }));

  server.registerTool("media_card_state", {
    title: "Result card: state",
    description: "Used by the result card to refresh itself. Not for direct use; call media_get_job instead.",
    inputSchema: z.object({ job_ids: z.array(z.string()).min(1).max(8) }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: APP_ONLY,
  }, async ({ job_ids }) => {
    const found = (await Promise.all(job_ids.map((id) => deps.registry.get(id)))).filter((j): j is JobRecord => !!j);
    const jobs = await Promise.all(found.map((j) => describeJob(deps, j)));
    return { content: [{ type: "text", text: `${jobs.length} job(s)` }], structuredContent: { jobs } };
  });

  server.registerTool("media_card_file", {
    title: "Result card: file",
    description: "Used by the result card to load a finished file in pieces. Not for direct use.",
    // A path counts only if it is a version of the job's own image, so the card can only read files this server made.
    inputSchema: z.object({
      job_id: z.string(), index: z.number().int().min(0), offset: z.number().int().min(0),
      length: z.number().int().min(1).max(MAX_CHUNK), path: z.string().optional(),
      small: z.boolean().optional().describe("A small copy, or the file itself where there is none."),
    }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: APP_ONLY,
  }, async ({ offset, length, small, ...at }) => {
    const path = await versionPath(deps, at);
    const copy = path && small ? await deps.storage.readThumbnail?.(path) : null;
    const part = copy ? { ...copy, bytes: copy.bytes.subarray(offset, offset + length), size: copy.bytes.length } : path ? await deps.storage.readRange(path, offset, length) : null;
    if (!part) return errorResult("The file has been moved or deleted.");
    return { content: [{ type: "text", text: `${part.bytes.length} bytes` }], structuredContent: { data: part.bytes.toString("base64"), size: part.size, mimeType: part.mimeType } };
  });

  server.registerTool("media_card_show", {
    title: "Result card: show a version",
    description: "Used by the result card when the user picks another version of an image. Not for direct use.",
    inputSchema: z.object({ job_id: z.string(), index: z.number().int().min(0), path: z.string() }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: APP_ONLY,
  }, async (at) => {
    const path = await versionPath(deps, at);
    if (!path) return errorResult("The file has been moved or deleted.");
    await deps.storage.showVersion(path);
    return { content: [{ type: "text", text: "Shown." }] };
  });
}
