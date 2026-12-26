import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Deps, MediaBlob } from "../types.js";
import { ASPECT_RATIOS, IMAGE_MODELS, MAX_REFERENCE_IMAGES, resolveModel, unsupportedResolution } from "../constants.js";
import { applyBrand } from "../config.js";
import { checkBudget, estimateCost, fitCountToBudget, formatCost } from "../core/cost.js";
import { generateImageContent, refineImage } from "../core/gemini/images.js";
import { enhancePrompt } from "../core/gemini/prompt-enhancer.js";
import { uploadFileAndWait } from "../core/gemini/files.js";
import { errorResult, generateWithRetries, jsonBlock, runInteractiveImage, saveResult, startJob } from "./shared.js";
import type { ImageResolution } from "../constants.js";
import { CARD_META } from "./card.js";

const RESOLUTIONS = ["512px", "1K", "2K", "4K"] as const;

const common = {
  model: z.string().optional().describe("Model: 'nano-banana-3' (default), 'nano-banana-2-lite' (drafts, ~4s, cheapest), 'nano-banana-pro' (hero images, text rendering), 'nano-banana-2' (previous generation), or a raw model ID."),
  aspect_ratio: z.enum(ASPECT_RATIOS).optional().describe(`Aspect ratio: ${ASPECT_RATIOS.join(", ")}. E.g. '4:5' Instagram portrait, '9:16' story/reel.`),
  resolution: z.enum(RESOLUTIONS).optional().describe("Output resolution (uppercase K): 512px (nano-banana-2 only), 1K (default), 2K, 4K. nano-banana-2-lite is 1K only. Higher costs more — don't pay 4K for social-media output."),
  background: z.enum(["auto", "transparent"]).optional().describe("'transparent' returns a PNG cutout with real transparency (nano-banana-3 only, same price). Don't mention a white or checkered background in the prompt. Repeat it on every edit that should stay transparent."),
  brand: z.string().optional().describe("Brand kit name from brands.json — merges reference folder, style prefix, and defaults. Explicit args win."),
  prefix: z.string().optional().describe("Filename prefix, e.g. 'product-hero-001'."),
  output_dir: z.string().optional().describe("Absolute directory to save into (bypasses the default images/ folder)."),
  confirm_cost: z.boolean().optional().describe("Set true to approve calls whose estimate exceeds the confirmation threshold."),
};

/** brand → merged params, or an error string listing available kits. */
function mergeBrand<T extends { prompt: string; aspect_ratio?: string; model?: string; resolution?: string; reference_folder?: string }>(
  deps: Deps, params: T, brand: string | undefined
): T | string {
  if (!brand) return params;
  const kit = deps.brands[brand];
  if (!kit) return `Unknown brand kit '${brand}'. Available: ${Object.keys(deps.brands).join(", ") || "(none — create brands.json in the media dir)"}`;
  return applyBrand(params, kit);
}

/** An explicit unsupported size is an error; one that only came from a brand kit is dropped. */
function resolutionError(model: string, merged: { resolution?: string }, explicit: string | undefined): string | undefined {
  const problem = unsupportedResolution(model, merged.resolution);
  if (problem && !explicit) {
    merged.resolution = undefined;
    return undefined;
  }
  return problem;
}

/** Transparency needs Nano Banana 3: an explicit other model is an error, a brand kit's default gives way. */
function pickModel(merged: { model?: string }, params: { model?: string; background?: string }): { model: string; background?: "transparent" } | string {
  if (params.background !== "transparent") return { model: resolveModel(merged.model, "image") };
  const model = IMAGE_MODELS["nano-banana-3"].id;
  if (params.model && resolveModel(params.model, "image") !== model) return "Transparent backgrounds need model 'nano-banana-3'. Leave model out, or drop background.";
  return { model, background: "transparent" };
}

const VIDEO_MIME: Record<string, string> = { mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime" };

function videoMimeFromPath(p: string): string {
  const ext = p.slice(p.lastIndexOf(".") + 1).toLowerCase();
  return VIDEO_MIME[ext] ?? "video/mp4";
}

async function readImages(deps: Deps, paths: string[]): Promise<MediaBlob[] | string> {
  const blobs: MediaBlob[] = [];
  for (const p of paths) {
    const img = await deps.storage.readFileAsBase64(p);
    if (!img) return `Could not read image: '${p}'.`;
    blobs.push({ base64Data: img.base64Data, mimeType: img.mimeType });
  }
  return blobs;
}

export function registerImageTools(server: McpServer, deps: Deps): void {
  // ── media_generate_image ──────────────────────────────────────────────────
  server.registerTool("media_generate_image", {
    _meta: CARD_META,
    title: "Generate Image with Gemini",
    description: `Generate an image from a text prompt (Nano Banana family). Also does video-to-image: pass video_path to pull a styled still/cover from a video.

Saves to disk + returns the image inline. Cost appears in every response (estimated_cost). Draft cheaply with model:'nano-banana-2-lite', finalize with the default or 'nano-banana-pro'.
If generation exceeds ~50s you get status:"pending" with a job_id — the image still saves in the background (with auto-retry on overload). Check media_get_job.
Prompting: describe the scene narratively (subject, camera, lighting, mood); state any exact text to render. Or set enhance_prompt:true to have a cheap text model expand your prompt (the expansion is returned so you can learn/reuse it).`,
    inputSchema: z.object({
      prompt: z.string().min(1).max(5000).describe("Descriptive generation prompt."),
      enhance_prompt: z.boolean().optional().describe("Expand a terse prompt via flash-lite before generating (~free)."),
      video_path: z.string().optional().describe("Local video file — generate an image FROM this video (cover frames, style pulls). Large videos may exceed the interactive window during upload — prefer short clips (<20MB)."),
      thinking_level: z.enum(["minimal", "high"]).optional().describe("'minimal' is the cost saver; nano-banana-3 defaults to medium."),
      ...common,
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const merged = mergeBrand(deps, params, params.brand);
    if (typeof merged === "string") return errorResult(merged);
    const picked = pickModel(merged, params);
    if (typeof picked === "string") return errorResult(picked);
    const { model, background } = picked;
    const badRes = resolutionError(model, merged, params.resolution);
    if (badRes) return errorResult(badRes);
    const est = estimateCost({ kind: "image", model, resolution: merged.resolution as ImageResolution | undefined });
    const budget = checkBudget(est, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);

    let prompt = merged.prompt;
    let promptNote: Record<string, unknown> = {};
    if (params.enhance_prompt) {
      const e = await enhancePrompt(deps, prompt, "image");
      prompt = e.prompt;
      if (e.enhanced) promptNote = { enhanced_prompt: prompt };
    }

    const opts = { model, aspectRatio: merged.aspect_ratio, resolution: merged.resolution, thinkingLevel: params.thinking_level, background };
    let videoFileUri: string | undefined;
    return runInteractiveImage(deps, {
      makePromise: async () => {
        // Uploading is free, and part of the job so a slow one can't use up the reply window.
        videoFileUri ??= params.video_path && (await uploadFileAndWait(deps, params.video_path, videoMimeFromPath(params.video_path))).uri;
        return generateImageContent(deps, { prompt, videoFileUri }, opts);
      },
      prefix: merged.prefix ?? "gemini",
      outputDir: merged.output_dir,
      prompt, model, estimatedCost: est,
      params: { aspect_ratio: merged.aspect_ratio, resolution: merged.resolution, background, brand: params.brand, video_path: params.video_path, ...promptNote },
      extra: promptNote,
    });
  });

  // ── media_edit_image ──────────────────────────────────────────────────────
  server.registerTool("media_edit_image", {
    _meta: CARD_META,
    title: "Edit Image with Gemini",
    description: `Edit existing image(s) with a text instruction: background swaps, lighting, object add/remove, style transfer, combining multiple inputs.

SKETCH-OVER WORKFLOW: draw arrows/circles/notes on a copy of the image (any tool), pass the annotated image here with an instruction like "apply the annotated changes: replace the circled lamp with a plant; brighten the area marked by the arrow" — the model interprets the markup. Works because Nano Banana reads annotations as semantic instructions.
Multiple image_paths let you combine/compose (e.g. put product from image 1 into scene of image 2). For iterative refinement chains, prefer media_refine_image (no image re-send per turn).
Background removal: background:'transparent' with "Keep the subject exactly as it is and remove everything behind it." If the user wants to paint or draw on the image themselves, open it with media_open_editor.`,
    inputSchema: z.object({
      prompt: z.string().min(1).max(5000).describe("What to change."),
      image_paths: z.array(z.string()).max(MAX_REFERENCE_IMAGES).optional().describe("Source image path(s). First is the primary edit target."),
      image_path: z.string().optional().describe("Back-compat alias for a single source image."),
      ...common,
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const paths = params.image_paths ?? (params.image_path ? [params.image_path] : []);
    if (paths.length === 0) return errorResult("Provide image_paths (or image_path).");
    const merged = mergeBrand(deps, params, params.brand);
    if (typeof merged === "string") return errorResult(merged);
    const images = await readImages(deps, paths);
    if (typeof images === "string") return errorResult(images);
    const picked = pickModel(merged, params);
    if (typeof picked === "string") return errorResult(picked);
    const { model, background } = picked;
    const badRes = resolutionError(model, merged, params.resolution);
    if (badRes) return errorResult(badRes);
    const est = estimateCost({ kind: "image", model, resolution: merged.resolution as ImageResolution | undefined });
    const budget = checkBudget(est, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);
    const opts = { model, aspectRatio: merged.aspect_ratio, resolution: merged.resolution, background };
    return runInteractiveImage(deps, {
      makePromise: () => generateImageContent(deps, { prompt: merged.prompt, images }, opts),
      prefix: merged.prefix ?? "edited",
      outputDir: merged.output_dir,
      prompt: merged.prompt, model, estimatedCost: est, sourceFiles: paths, versionOf: paths.length === 1 ? paths[0] : undefined,
      params: { aspect_ratio: merged.aspect_ratio, resolution: merged.resolution, background, brand: params.brand, source_images: paths },
    });
  });

  // ── media_generate_with_references ───────────────────────────────────────
  server.registerTool("media_generate_with_references", {
    _meta: CARD_META,
    title: "Generate Image with Reference Images",
    description: `Generate keeping a character/mascot/product consistent with reference images (up to 14; nano-banana-pro strongest: 6 object + 5 character refs).

Give 3-5 clean refs from different angles/expressions. Describe the NEW scene referencing "this character"/"this product". Combine with brand kits: brand:'tiny-leaves' auto-attaches that kit's reference folder.`,
    inputSchema: z.object({
      prompt: z.string().min(1).max(5000).describe("What to generate, referencing the subject in the reference images."),
      reference_folder: z.string().optional().describe("Folder of reference images (all loaded, newest first, up to max_references)."),
      reference_paths: z.array(z.string()).optional().describe("Explicit reference image paths (instead of a folder)."),
      max_references: z.number().int().min(1).max(MAX_REFERENCE_IMAGES).optional().describe("Default 5."),
      ...common,
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const merged = mergeBrand(deps, params, params.brand);
    if (typeof merged === "string") return errorResult(merged);
    const maxRefs = params.max_references ?? 5;
    let refs: MediaBlob[];
    if (merged.reference_folder) {
      const loaded = await deps.storage.loadReferenceImages(merged.reference_folder, maxRefs);
      if (loaded.length === 0) return errorResult(`No images found in reference folder '${merged.reference_folder}'.`, "Check media_list_references for available folders.");
      refs = loaded;
    } else if (params.reference_paths?.length) {
      const read = await readImages(deps, params.reference_paths.slice(0, maxRefs));
      if (typeof read === "string") return errorResult(read);
      refs = read;
    } else {
      return errorResult("Provide reference_folder or reference_paths (or a brand with a reference_folder).");
    }
    const picked = pickModel(merged, params);
    if (typeof picked === "string") return errorResult(picked);
    const { model, background } = picked;
    const badRes = resolutionError(model, merged, params.resolution);
    if (badRes) return errorResult(badRes);
    const est = estimateCost({ kind: "image", model, resolution: merged.resolution as ImageResolution | undefined });
    const budget = checkBudget(est, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);
    const opts = { model, aspectRatio: merged.aspect_ratio, resolution: merged.resolution, background };
    return runInteractiveImage(deps, {
      makePromise: () => generateImageContent(deps, { prompt: merged.prompt, images: refs }, opts),
      prefix: merged.prefix ?? "ref-gen",
      outputDir: merged.output_dir,
      prompt: merged.prompt, model, estimatedCost: est,
      params: { aspect_ratio: merged.aspect_ratio, resolution: merged.resolution, background, brand: params.brand, references_used: refs.length },
    });
  });

  // ── media_generate_variants ──────────────────────────────────────────────
  server.registerTool("media_generate_variants", {
    _meta: CARD_META,
    title: "Generate Multiple Image Variants",
    description: `Fire 2-4 parallel generations of the same prompt (background jobs) and pick the best. All save to disk as they finish; returns job ids immediately.
max_budget (USD) trims the count to fit — e.g. 4 lite drafts under $0.15. For bigger runs (5+ images) use media_batch_generate instead (no count cap, 50% cheaper).`,
    inputSchema: z.object({
      prompt: z.string().min(1).max(5000),
      count: z.number().int().min(2).max(4).optional().describe("How many variants (default 3)."),
      max_budget: z.number().positive().optional().describe("USD cap across all variants — count is trimmed to fit."),
      ...common,
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const merged = mergeBrand(deps, params, params.brand);
    if (typeof merged === "string") return errorResult(merged);
    const picked = pickModel(merged, params);
    if (typeof picked === "string") return errorResult(picked);
    const { model, background } = picked;
    const badRes = resolutionError(model, merged, params.resolution);
    if (badRes) return errorResult(badRes);
    const unit = estimateCost({ kind: "image", model, resolution: merged.resolution as ImageResolution | undefined });
    let count = params.count ?? 3;
    let trimNote: string | undefined;
    if (params.max_budget !== undefined) {
      const fit = fitCountToBudget(unit, count, params.max_budget);
      count = fit.count;
      trimNote = fit.message;
      if (count === 0) return errorResult(`max_budget $${params.max_budget} does not cover even one image at ${formatCost(unit, deps.config)}.`);
    }
    const total = unit * count;
    const budget = checkBudget(total, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);

    const opts = { model, aspectRatio: merged.aspect_ratio, resolution: merged.resolution, background };
    const jobIds: string[] = [];
    for (let i = 0; i < count; i++) {
      const job = await deps.registry.create({
        kind: "image-bg", model, prompt: merged.prompt, estimatedCost: unit,
        meta: { prefix: `${merged.prefix ?? "variant"}`, variantIndex: i, outputDir: merged.output_dir, params: { aspect_ratio: merged.aspect_ratio, resolution: merged.resolution, background } },
      });
      jobIds.push(job.id);
      await startJob(deps, job, async () => {
        const result = await generateWithRetries(deps, job.id, () => generateImageContent(deps, { prompt: merged.prompt }, opts));
        const saved = await saveResult(deps, result, {
          kind: "image", prefix: merged.prefix ?? "variant", outputDir: merged.output_dir,
          params: { aspect_ratio: merged.aspect_ratio, resolution: merged.resolution, background, variant: i + 1 },
          estimatedCost: unit, jobId: job.id, variantIndex: i,
        });
        return { outputs: saved.map((f) => f.filePath) };
      });
    }
    return {
      content: [jsonBlock({
        status: "generating",
        variants: count,
        job_ids: jobIds,
        estimated_total_cost: total,
        estimated_cost_display: formatCost(total, deps.config),
        note: trimNote,
        tip: "Variants save as they finish. Check media_list_jobs or media_list_media in 30-90s.",
      })],
    };
  });

  // ── media_refine_image ───────────────────────────────────────────────────
  server.registerTool("media_refine_image", {
    _meta: CARD_META,
    title: "Refine Image (multi-turn session)",
    description: `Iteratively refine an image across turns WITHOUT re-sending it each time (Interactions API sessions).
Start: pass image_path (any local image) + instruction → returns session_id.
Continue: pass session_id + the next instruction ("make the sky warmer", "now add the logo top-right").
On continuation turns the session's original model is used; the model param is ignored.
If the upstream session expires, the tool automatically restarts from the last output and tells you.`,
    inputSchema: z.object({
      instruction: z.string().min(1).max(2000).describe("The refinement instruction for this turn."),
      session_id: z.string().optional().describe("Continue an existing refinement session."),
      image_path: z.string().optional().describe("Start a new session from this image."),
      ...common,
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const merged = mergeBrand(deps, { ...params, prompt: params.instruction }, params.brand);
    if (typeof merged === "string") return errorResult(merged);
    // Continuation turns run on the SESSION's model (refineImage chains it regardless of the
    // model param) — price and record against that, not whatever the caller passed this turn.
    const session = params.session_id ? await deps.sessions.get(params.session_id) : undefined;
    const sessionModel = session?.model, source = session?.lastOutputPath ?? params.image_path;
    const picked = pickModel(merged, { model: sessionModel ?? params.model, background: params.background });
    if (typeof picked === "string") return errorResult(picked);
    const { background } = picked;
    const model = sessionModel ?? picked.model;
    const badRes = resolutionError(model, merged, params.resolution);
    if (badRes) return errorResult(badRes);
    const est = estimateCost({ kind: "image", model, resolution: merged.resolution as ImageResolution | undefined });
    const budget = checkBudget(est, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);

    let sessionModelUsed = model, startedFresh = false;
    return runInteractiveImage(deps, {
      makePromise: async () => {
        const r = await refineImage(deps, {
          sessionId: params.session_id, imagePath: params.image_path,
          instruction: merged.prompt, aspectRatio: merged.aspect_ratio, resolution: merged.resolution, background, model,
        });
        sessionModelUsed = r.interactionModel;
        startedFresh = r.startedFresh;
        return r.result;
      },
      prefix: merged.prefix ?? "refined", outputDir: merged.output_dir,
      prompt: params.instruction, model, estimatedCost: est, sourceFiles: source ? [source] : undefined, versionOf: source,
      params: { aspect_ratio: merged.aspect_ratio, resolution: merged.resolution, background, refinement: true },
      // The session id lands in the job, so a lost response is recoverable via media_get_job.
      after: async ({ interactionId }, saved) => {
        let sessionId = params.session_id;
        if (interactionId) {
          const last = { lastInteractionId: interactionId, lastOutputPath: saved[0].filePath };
          if (sessionId && !startedFresh) await deps.sessions.update(sessionId, last);
          else sessionId = (await deps.sessions.create({ model: sessionModelUsed, mediaKind: "image", ...last })).sessionId;
        }
        return { sessionId, startedFresh: startedFresh || undefined };
      },
    });
  });
}
