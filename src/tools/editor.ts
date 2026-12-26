/**
 * media-mcp — the image editor inside the result card (ui/editor.ts), and the free tool that opens
 * it on any local image.
 *
 * Unlike the card's other buttons, Apply starts the edit directly, so rounds can follow each other
 * without a trip through the chat. That is allowed only because the user presses a button that
 * shows the price; media_card_edit is hidden from the model, which has media_edit_image.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Deps } from "../types.js";
import { ASPECT_RATIOS, IMAGE_MODELS } from "../constants.js";
import { estimateCost } from "../core/cost.js";
import { generateImageContent, type ImageInput } from "../core/gemini/images.js";
import { APP_ONLY, CARD_META, EDITOR_SIZES, versionPath } from "./card.js";
import { errorResult, jsonBlock, runInteractiveImage } from "./shared.js";

const MODEL = IMAGE_MODELS["nano-banana-3"].id;
const MAX_MARKUP_CHARS = 8_000_000; // ~6 MB of image
const PNG_START = "iVBORw0KGgo"; // base64 of the PNG signature

interface EditRequest {
  instruction?: string; mask?: string; marked?: string;
  aspect_ratio?: string; remove_background?: boolean;
}

export function editPrompt(r: EditRequest): string {
  const lines: string[] = [];
  if (r.marked) lines.push("Image 1 is the original. Image 2 is a copy the user drew on in red. Shaded red areas show where to make the change; red lines and sketches show what to add or alter there. Apply the change to image 1, keep everything else the same, and leave no red marks in the result.");
  if (r.instruction) lines.push(r.instruction);
  if (r.mask) lines.push("Change only the masked area and blend it naturally with its surroundings.");
  if (r.remove_background) lines.push("Keep the main subject exactly as it is, at the same size and position in the frame, with clean edges, and remove everything behind it.");
  if (r.aspect_ratio) lines.push(`Reframe the image to ${r.aspect_ratio} by extending the scene naturally into the new space. Keep the existing content undistorted, and add no borders or bars.`);
  return lines.join("\n");
}

export function registerEditor(server: McpServer, deps: Deps): void {
  server.registerTool("media_open_editor", {
    _meta: CARD_META,
    title: "Open Image in the Editor",
    description: `Show a local image in the result card, where the user can open the editor to paint over an area, sketch a change, reshape it or remove its background. Free: nothing is generated until the user presses Apply there.

Use when the user wants to mark up, draw on or correct an image by hand. Results of the image tools already have the same Edit button. Needs a client that shows MCP Apps, such as Claude Desktop; elsewhere use media_edit_image.`,
    inputSchema: z.object({ image_path: z.string().describe("Local PNG, JPEG or WebP file.") }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ image_path }) => {
    const info = await deps.storage.readRange(image_path, 0, 0);
    if (!info) return errorResult(`Could not read image: '${image_path}'.`);
    if (!["image/png", "image/jpeg", "image/webp"].includes(info.mimeType)) return errorResult("The editor opens PNG, JPEG and WebP images.");
    const job = await deps.registry.create({
      kind: "opened", model: "", prompt: image_path.split(/[\\/]/).at(-1) ?? image_path, estimatedCost: 0,
      meta: { params: { source_images: [image_path] } },
    });
    await deps.registry.update(job.id, { state: "complete", outputs: [image_path] });
    return { content: [jsonBlock({ status: "open", job_id: job.id, note: "The image is shown to the user with an Edit button. Edits they make there save as new files, kept together as versions of this image." })] };
  });

  server.registerTool("media_card_edit", {
    title: "Result card: edit",
    description: "Used by the image editor when the user presses Apply. Not for direct use; call media_edit_image instead.",
    // The source is one of the versions of a job's image, like in media_card_file.
    inputSchema: z.object({
      job_id: z.string(), index: z.number().int().min(0), path: z.string().optional(),
      instruction: z.string().trim().min(1).max(4000).optional(),
      mask: z.string().max(MAX_MARKUP_CHARS).startsWith(PNG_START).optional(),
      marked: z.string().max(MAX_MARKUP_CHARS).optional(),
      aspect_ratio: z.enum(ASPECT_RATIOS).optional(),
      resolution: z.enum(EDITOR_SIZES),
      transparent: z.boolean().optional(),
      remove_background: z.boolean().optional(),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    _meta: APP_ONLY,
  }, async (r) => {
    if (r.mask && r.marked) return errorResult("Send a mask or a marked copy, not both.");
    if ((r.mask || r.marked) && !r.instruction) return errorResult("Say what to change in the marked area.");
    if (!r.instruction && !r.aspect_ratio && !r.remove_background) return errorResult("Nothing to change.");
    const path = await versionPath(deps, r);
    const source = path ? await deps.storage.readFileAsBase64(path) : null;
    if (!path || !source) return errorResult("The file has been moved or deleted.");

    const images: ImageInput[] = [{ ...source, ...(r.mask ? { role: "base_image" as const } : {}) }];
    if (r.mask) images.push({ base64Data: r.mask, mimeType: "image/png", role: "mask" });
    if (r.marked) images.push({ base64Data: r.marked, mimeType: "image/jpeg" });
    const background = r.transparent || r.remove_background ? "transparent" as const : undefined;
    const label = r.instruction ?? [r.remove_background && "Remove the background", r.aspect_ratio && `Reshape to ${r.aspect_ratio}`].filter(Boolean).join(", ");
    return runInteractiveImage(deps, {
      makePromise: () => generateImageContent(deps, { prompt: editPrompt(r), images }, { model: MODEL, aspectRatio: r.aspect_ratio, resolution: r.resolution, background }),
      prefix: "edited", prompt: label, model: MODEL, sourceFiles: [path], versionOf: path,
      estimatedCost: estimateCost({ kind: "image", model: MODEL, resolution: r.resolution }),
      params: { aspect_ratio: r.aspect_ratio, resolution: r.resolution, background, source_images: [path], masked: !!r.mask || undefined },
      waitMs: 0, // the editor polls the job, so a slow edit can't hit the host's tool timeout
    });
  });
}
