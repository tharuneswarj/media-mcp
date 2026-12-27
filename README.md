# Media MCP

A media studio in your MCP client, running on Google's Gemini models — images, video, music, and speech — with a persistent job system so nothing is ever lost, and cost guardrails so an agent can't surprise you with the bill.

Formerly `gemini-media-mcp`. It started as an image-only server whose hook was timeout-safe generation: Gemini image calls routinely take 60–90s, and most MCP clients time out at 60s. It keeps that guarantee across video (Gemini Omni), music (Lyria), speech, half-price batches, multi-turn refinement, brand kits, and a job registry that survives a restart. 19 tools total.

## Features

- **19 tools** across images, video, music, speech, batch, jobs, and info
- **Result card** — in hosts with MCP Apps (such as Claude), results show in the chat as an image or a player, with the cost and priced buttons to extend, make variants or edit
- **Timeout-safe images, always-async video** — image calls race a 50s window and fall back to a background job; video/music/batch are async from the start (jobs can take 11s to 26h) and always resumable
- **Persistent job registry** (`.state/jobs.json`) — survives a restart: batch jobs re-attach their pollers using the remote job name; interrupted image and video jobs are marked failed honestly instead of vanishing
- **Auto-retry with backoff** on overload/quota/network errors (default 3 attempts, configurable). Video, music and speech requests that lose their connection midway are not resent, since Google may already have billed them
- **Cost system** — every generating call returns an `estimated_cost`; calls above a threshold (default $1.00) require `confirm_cost: true`; `max_budget` trims variant/batch counts to fit; a spend ledger is queryable via `media_status` / `media_list_jobs`; optional INR display
- **Image editor** — Edit on an image card opens it in full screen: paint an area or sketch the change, reshape it, remove the background, and repeat on the result. Every edit is a version of the same picture, so closing the editor loses nothing and any version can be picked again. `media_open_editor` opens any local image there
- **Transparent PNGs** — `background: "transparent"` for new images or background removal
- **Multi-turn refinement sessions** (`media_refine_image`) — iterate on an image across turns without re-sending it each time
- **Sketch-over editing** — annotate a copy of an image (arrows, circles, notes) and `media_edit_image` interprets the markup as instructions
- **Reference-image consistency** — up to 14 reference images keep a character, mascot, or product on-model across scenes
- **Brand kits** (`brands.json`) — bundle a reference folder, a one-line style prefix, and generation defaults under a `brand` name; mechanical wiring only, no voice/tone (that stays in your LLM-side brand skills)
- **Batch generation** at 50% of interactive pricing via the Gemini Batch API (up to 100 prompts per call)
- **Poster frames** for completed videos when `ffmpeg` is on PATH (optional, silently skipped otherwise)
- All outputs saved to disk with metadata sidecars (prompt, model, params, cost, job/session id) for full provenance

### Models & pricing

**Images** (per image; batch = 50% off)

| Friendly name | Model ID | Best for | 512px | 1K | 2K | 4K |
|---|---|---|---|---|---|---|
| `nano-banana-3` (default) | `gemini-nano-banana-3` | Best quality for its price, video-to-image | — | $0.0336 | $0.0504 | $0.113 |
| `nano-banana-2` | `gemini-3.1-flash-image` | Previous generation (deprecated by Google), only one with 512px | $0.045 | $0.067 | $0.101 | $0.151 |
| `nano-banana-2-lite` | `gemini-3.1-flash-lite-image` | Drafts, fast iteration (~4s), 1K only | — | $0.0336 | — | — |
| `nano-banana-pro` | `gemini-3-pro-image` | Hero images, precise text rendering, strongest reference consistency | — | $0.134 | $0.134 | $0.24 |

**Video** (per second of output)

| Friendly name | Model ID | Best for | 360p | 720p | 1080p | 4K |
|---|---|---|---|---|---|---|
| `omni` | `gemini-omni-1.2-flash` | 3–15s clips, native audio, conversational editing | $0.023 | $0.07 | $0.104 | $0.209 |

**Audio**

| Friendly name | Model ID | What it does | Cost |
|---|---|---|---|
| `lyria-clip` (default) | `lyria-3-clip-preview` | ~30s music clip, 44.1kHz stereo | $0.04/clip |
| `lyria-4` | `lyria-4` | Full-length song, newest model | $0.10/song |
| `lyria-pro` | `lyria-3-pro-preview` | Full-length song, previous generation | $0.08/song |
| `tts` | `gemini-3.8-flash-tts` | Voiceover, 30 prebuilt voices, `style` control | ~$0.02–0.05 per few hundred words |

> **Model ID drift:** Google retires model IDs regularly (v3 exists because every video model in v2.0 was shut down on 2026-10-22). If a call fails with an `invalid_model` error, run `media_list_models`, check the current IDs at [aistudio.google.com/docs/models](https://aistudio.google.com/docs/models), and pass the raw model ID via the `model` argument.

## Install

This installs the local version, for Claude Desktop and Claude Code. To use it on claude.ai and your phone as well, see [the Cloudflare version](cloud/README.md).

```bash
git clone https://github.com/tharuneswarj/media-mcp.git
cd media-mcp
npm install
npm run build
```

You'll need a Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey). **Paid tier is required** — there is no free tier on any image, video, or music model (the prompt-enhancer text model is the one exception with a free tier).

## MCP configuration

### Claude Desktop

Add to `claude_desktop_config.json` (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "media": {
      "command": "node",
      "args": ["/absolute/path/to/media-mcp/dist/index.js"],
      "env": {
        "GEMINI_API_KEY": "your-api-key-here",
        "MEDIA_OUTPUT_DIR": "/optional/custom/output/dir",
        "COST_CONFIRM_THRESHOLD_USD": "1.00",
        "COST_DISPLAY_INR_RATE": "90"
      }
    }
  }
}
```

If you already have other servers configured, add the `"media"` entry inside the existing `"mcpServers"` object.

### Claude Code

```bash
claude mcp add media -e GEMINI_API_KEY=your-api-key-here -- node /absolute/path/to/media-mcp/dist/index.js
```

Restart your client after adding the server.

## Environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `GEMINI_API_KEY` | Yes | — | Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey) |
| `MEDIA_OUTPUT_DIR` | No | `~/gemini-media` | Root directory for generated media. Legacy `IMAGE_OUTPUT_DIR` is still honored as a fallback if `MEDIA_OUTPUT_DIR` is unset |
| `COST_CONFIRM_THRESHOLD_USD` | No | `1.00` | Calls estimated above this require `confirm_cost: true` |
| `COST_DISPLAY_INR_RATE` | No | (none) | If set, cost fields also show an approximate INR conversion, e.g. `$1.00 (~₹90.00)` |
| `RETRY_MAX_ATTEMPTS` | No | `3` | Auto-retry attempts on overload/quota/network errors in background jobs |

## Tool reference

### Images

| Tool | What it does | Key args |
|---|---|---|
| `media_generate_image` | Text→image (also video→image via `video_path`) | `prompt`, `model`, `aspect_ratio`, `resolution`, `thinking_level`, `enhance_prompt`, `brand`, `video_path`, `prefix`, `output_dir`, `confirm_cost` |
| `media_edit_image` | Edit existing image(s) with a text instruction (sketch-over pattern supported) | `prompt`, `image_paths[]` (or `image_path`), `model`, `aspect_ratio`, `resolution`, `brand`, `prefix`, `output_dir`, `confirm_cost` |
| `media_generate_with_references` | Generate keeping a character/mascot/product consistent across scenes | `prompt`, `reference_folder` or `reference_paths`, `max_references` (1–14, default 5), `model`, `aspect_ratio`, `resolution`, `brand`, `prefix`, `output_dir`, `confirm_cost` |
| `media_generate_variants` | 2–4 parallel takes of the same prompt, all background | `prompt`, `count` (2–4, default 3), `max_budget`, `model`, `aspect_ratio`, `resolution`, `brand`, `prefix`, `output_dir`, `confirm_cost` |
| `media_refine_image` | Multi-turn refinement session without re-sending the image each turn | `instruction`, `session_id` or `image_path` (start), `model`, `aspect_ratio`, `resolution`, `brand`, `prefix`, `output_dir`, `confirm_cost` |
| `media_open_editor` | Show a local image in the card, ready to paint on and correct by hand (free) | `image_path` |

Every image tool above that generates also takes `background: "transparent"` (Nano Banana 3 only).

### Video

| Tool | What it does | Key args |
|---|---|---|
| `media_generate_video` | Text→video / image→video; returns a `job_id` immediately | `prompt`, `first_frame` (+ optional `last_frame`) or `reference_paths` (≤6), `aspect_ratio` (`16:9`\|`9:16`), `resolution` (`360p`\|`720p` default\|`1080p`\|`4k`), `duration_seconds` (3–15, default 8), `enhance_prompt`, `brand`, `prefix`, `output_dir`, `confirm_cost` |
| `media_extend_video` | Continue a video by 3–10s per call, up to 30s total | `prompt`, `session_id` or `video_path` (≤10s if this server didn't make it), `duration_seconds` (default 8), `prefix`, `output_dir`, `confirm_cost` |
| `media_edit_video` | Conversational video editing via Omni | `instruction`, `video_path` (start) or `session_id` (continue), `prefix`, `output_dir`, `confirm_cost` |

### Audio

| Tool | What it does | Key args |
|---|---|---|
| `media_generate_music` | Generate music via Lyria (background job) | `prompt`, `model` (`lyria-clip` default \| `lyria-4` \| `lyria-pro`), `prefix`, `output_dir`, `confirm_cost` |
| `media_generate_speech` | Text-to-speech voiceover (synchronous) | `text` (read verbatim), `style`, `voice` (default Kore), `prefix`, `output_dir`, `confirm_cost` |

### Batch

| Tool | What it does | Key args |
|---|---|---|
| `media_batch_generate` | Up to 100 image prompts in one job at 50% price | `prompts[]` (string or `{prompt, aspect_ratio}`), `model`, `resolution`, `aspect_ratio`, `max_budget`, `prefix`, `output_dir`, `confirm_cost` |

### Jobs & info

| Tool | What it does | Key args |
|---|---|---|
| `media_get_job` | Status/result of one background job (image resumes inline; video returns a poster frame) | `job_id` |
| `media_list_jobs` | Recent jobs across all kinds, with the spend ledger | `state`, `limit` |
| `media_status` | Health + spend dashboard: API reachability, recent failure rates, in-flight jobs, spend | `deep` (runs a real ~$0.03 probe generation), `confirm_cost` |
| `media_list_media` | Generated images/video/audio, newest first, with sidecar prompt snippets | `type`, `output_dir`, `limit` |
| `media_list_models` | All models across every modality with live pricing | — |
| `media_list_references` | Reference-image folders and their counts | `references_dir` |
| `media_brand_kits` | List brand kits from `brands.json` (re-read on every call) | — |

## File layout

```
<MEDIA_OUTPUT_DIR>/                default: ~/gemini-media
  images/                          generated + edited images
  videos/                          mp4 outputs (+ poster frames if ffmpeg present)
  audio/                           music + speech
  references/<name>/               reference-image folders (for consistency + brand kits)
  .state/
    jobs.json                      job registry + spend ledger
    sessions.json                  refinement/edit session map
  brands.json                      brand kits (optional, user-authored)
```

Every generated file gets a sidecar, `<same-basename>.json`, right beside it: `{ prompt, model, params, estimated_cost, created, job_id, session_id?, source_files? }`. `media_list_media` reads these for prompt snippets, and they're what makes "regenerate that one but in 4:5" possible after the fact.

**Per-call override:** every generating tool accepts `output_dir` — an absolute path that receives the file directly, with no type subfolder. Use it to route an asset straight into a project folder instead of the default media tree.

## Cost controls

Every generating response carries `estimated_cost` (and `estimated_cost_display`, with INR if configured). Calls estimated above `COST_CONFIRM_THRESHOLD_USD` (default $1.00 — e.g. 4K video for 8s ≈ $1.67) return an error stating the estimate instead of running, until you pass `confirm_cost: true`. `max_budget` on variants/batch computes count × unit price and trims to fit, telling you what it trimmed.

**Worked example — 10 drafts under $0.40:**

```json
{
  "tool": "media_batch_generate",
  "arguments": {
    "prompts": ["product shot, angle 1", "product shot, angle 2", "... 8 more"],
    "model": "nano-banana-2-lite",
    "max_budget": 0.40,
    "prefix": "drafts"
  }
}
```

10 lite images batched at $0.0168 each (half of the $0.0336 interactive price) comes to $0.168 — comfortably under budget, and `max_budget` would trim the list automatically if it didn't fit.

Spend is visible any time via `media_status` (today/total) or `media_list_jobs` (same ledger, alongside per-job detail). The ledger buckets "today" by UTC.

## Troubleshooting

**Tool returned `status: "pending"` — where's my media?**
Normal. Image calls that exceed the 50s interactive window (and all video/music/batch calls, which are async from the start) keep running in the background with auto-retry on overload. Poll `media_get_job` with the returned `job_id`, or check `media_list_jobs` / `media_list_media`.

**"This call is estimated at $X... Re-run with confirm_cost: true"**
That's the cost guardrail working as intended, not a bug. Either pass `confirm_cost: true` to approve the spend, or lower resolution/duration/count to bring the estimate under the threshold.

**`invalid_model` / model-not-found errors**
Preview model IDs drift — Google renames or retires them (this is exactly what broke v1). Run `media_list_models` for the current registry, cross-check [aistudio.google.com/docs/models](https://aistudio.google.com/docs/models), and pass the raw model ID via the `model` argument if needed.

**"GEMINI_API_KEY environment variable is required"**
The server exits at startup without a key. Set it in your MCP config's `env` block and restart the client. Note there's no free tier for media models — a paid AI Studio tier is required or every call will fail regardless of the key being valid.

**Safety-filtered / no media returned**
The prompt or an input image was filtered. Rephrase — avoid real-person likenesses and anything that reads as unsafe content.

**A note on watermarking**
All media generated through Gemini and Lyria carries Google's SynthID watermark. This is applied upstream and isn't something this server can disable.

## License

MIT © Tharun Eswar
