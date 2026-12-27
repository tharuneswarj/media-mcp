# Changelog

## 3.4.0 — 2026-12-26

### Added
- Versions: every edit is kept as a version of the same picture, with the original always there. Closing the editor, or the card reloading, no longer loses the edit. One that is still running finishes and shows up in the card. Pick any version to make it the current one.
- Library page: the same editor as in Claude, search, favourites, and a Deleted view with undo. A picture and its versions are one tile. Laid out for computer and phone.
- "Open in library" on an image card, in the Cloudflare version.

### Changed
- Deleting in the library moves files to Deleted first. Only "Delete for good" removes them from storage.
- Cloudflare: a database migration joins earlier edits to the picture they came from. `npm run deploy` applies it.

## 3.3.0 — 2026-12-25

### Added
- A Cloudflare version in `cloud/`, for Claude on the web and phone. It runs the same tools and editor, behind a Google sign-in that accepts one account. Files are kept in R2, with a library page to preview, download, upload, delete and sort them into folders. Work runs in Cloudflare Workflows, so videos and batches finish after Claude has answered. A daily spending cap refuses anything above it. See [cloud/README.md](cloud/README.md).

### Changed
- Every tool runs its jobs through the same code, and storage and job records can be swapped. The local version behaves as before.

## 3.2.0 — 2026-12-25

### Added
- Image editor: Edit on an image card opens it in full screen. Paint over an area or sketch on the image, say what to change, pick a new shape or size, or remove the background, then go again on the result. Earlier versions stay one click away. Apply shows its price and starts the edit directly; it is the only card button that spends.
- `media_open_editor` opens any local PNG, JPEG or WebP in the editor, for free.
- `background: "transparent"` on the image tools returns a PNG with real transparency, for new images and for cutting the subject out of an existing one. Nano Banana 3 only, at the normal price.

## 3.1.0 — 2026-12-25

### Added
- Results show in a card inside Claude and other hosts that support MCP Apps: the image, or a player for video and audio, with its details and cost. The card follows a running job by itself. Buttons to extend, make variants or edit show the price first, and hand the request to Claude in the chat instead of spending by themselves. Hosts without MCP Apps work as before.
- Speech is recorded as a job, so it counts in the spend ledger.

## 3.0.0 — 2026-12-25

Renamed: gemini-media-mcp → **media-mcp**. Every tool prefix changes from `gemini_` to `media_`. The media folder, spend ledger, sessions and environment variables stay as they are.

### Fixed
- Video works on a live model again. Google shut down `gemini-omni-flash-preview` and every Veo 3.1 preview on 2026-10-22; video now uses `gemini-omni-1.2-flash` ($0.07/s at 720p, down from $0.10).
- An image size the chosen model doesn't support is rejected before any paid call. One that only came from a brand kit is dropped instead.
- Video, music and speech errors show Google's own message instead of a bare HTTP code.
- A video, song or speech request whose connection drops is no longer sent again, because Google may already have billed it. Google's library was resending these up to 4 times by itself, on top of this server's own 3 attempts. A song that fails to download is downloaded again, not generated again.
- A brand kit's image model no longer blocks `media_generate_video`.

### Changed
- Default image model is `nano-banana-3`. `nano-banana-2` stays available; Google has deprecated it.
- Speech uses `gemini-3.8-flash-tts` (the 3.1 preview shuts down on 2027-01-30) and has a `style` param. Text is read verbatim, so bracketed style cues no longer belong in it.
- Speech estimates use the rates that start on 2027-01-01. Google charges half that until then.
- Video length defaults to 8s and is always sent, so the cost estimate matches the request.

### Added
- `media_extend_video` on Omni: 3–10s per call, up to 30s in total, from a session or a file.
- `last_frame` works again, for clips up to 10s. Reference images for video go from 3 to 6.
- Edits and extensions fall back to uploading the local file when the upstream session has expired.
- `lyria-4` music model. Video resolutions 360p, 1080p and 4K, and clips up to 15s.

### Breaking
- Tool names, as above.
- Veo is gone, with the `veo*` model names and the `negative_prompt` param. Put anything to avoid in the prompt.

## 2.0.0 — 2026-07-12

Repo renamed: gemini-image-mcp → **gemini-media-mcp**.

### Fixed
- Dead model IDs: `gemini-3.1-flash-image-preview` / `gemini-3-pro-image-preview` were shut down by Google on 2026-06-25. Migrated to GA IDs `gemini-3.1-flash-image` / `gemini-3-pro-image`.

### Added
- Video: `gemini_generate_video` (Omni default; Veo 3.1 for first/last frame, refs, 1080p/4K), `gemini_extend_video`, `gemini_edit_video` (conversational).
- Audio: `gemini_generate_music` (Lyria 3), `gemini_generate_speech` (TTS).
- Batch: `gemini_batch_generate` at 50% pricing, up to 100 prompts per job, with per-item partial-failure reporting (failed/filtered items surfaced individually instead of failing the whole batch).
- Multi-turn image refinement sessions: `gemini_refine_image`, with automatic fallback to a fresh session (re-sending the last output) if the upstream interaction expires.
- Persistent job registry (`.state/jobs.json`) with startup resume: Veo and batch jobs re-attach their pollers via the remote operation/job name after a restart; a spend ledger accumulates per-job estimated cost. `gemini_get_job` / `gemini_list_jobs` / `gemini_status`.
- `gemini_status`: service-health dashboard combining a free reachability ping, recent job failure-rate analysis (detects overload streaks), in-flight jobs, and the spend ledger — plus an optional `deep: true` real end-to-end probe generation (~$0.03).
- Cost system: per-call `estimated_cost` on every generating response, `confirm_cost` gate above a configurable threshold (default $1.00), `max_budget` trimming on variants/batch, optional INR display via `COST_DISPLAY_INR_RATE`.
- Info tools: `gemini_list_models` (live pricing across all modalities), `gemini_list_media` (replaces `gemini_list_images`), `gemini_brand_kits` (hot-reloads `brands.json` on every call, no restart needed).
- Brand kits (`brands.json`) — reference folder + style prefix + generation defaults under a `brand` name; mechanical wiring only, explicit call args always win.
- Metadata sidecars next to every generated file (prompt, model, params, cost, job/session id, source files) for full provenance.
- Resolution control (`512px`/`1K`/`2K`/`4K`) and `thinking_level` on image generation; new `nano-banana-2-lite` draft model.
- `enhance_prompt` flag — routes a terse prompt through a cheap flash-lite pass and returns the expansion for transparency.
- Video-to-image: pull a styled still/cover frame from a local video via `video_path` on `gemini_generate_image`.
- Poster-frame extraction for completed videos via `gemini_get_job`, when `ffmpeg` is available on PATH (soft dependency, silently skipped otherwise).
- Reliability hardening: auto-retry with exponential backoff on overload/quota/network errors (`RETRY_MAX_ATTEMPTS`, default 3) shared across every background runner (image, video, music, batch); a session-busy guard on `gemini_edit_video` prevents a second concurrent edit from forking the session; inline media responses cap at ~4MB (image bytes) / ~5.6M base64 chars to avoid blowing client/context limits, falling back to a file-path note above that.

### Breaking
- `gemini_list_images` → `gemini_list_media`.
- Default output dir: `~/gemini-images` → `~/gemini-media`, with type subfolders (`images/`, `videos/`, `audio/`). `IMAGE_OUTPUT_DIR` is still honored as a fallback if the new `MEDIA_OUTPUT_DIR` is unset.
- Node package renamed to `gemini-media-mcp`.
