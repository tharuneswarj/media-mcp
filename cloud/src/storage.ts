/** Media files in R2, with one D1 row each for listing, sizes and generation details. */
import type { MediaKind, MediaListing, MediaVersion, SavedMedia, Sidecar } from "../../src/types.js";
import type { SaveMediaInput, StorageAdapter } from "../../src/core/storage/types.js";
import type { LibraryChange, LibraryItem } from "../../ui/library-data.js";
import type { Env } from "./env.js";
import { sign, verify } from "./signing.js";

const TYPES: Record<string, { mime: string; kind: MediaKind }> = {
  png: { mime: "image/png", kind: "image" }, jpg: { mime: "image/jpeg", kind: "image" }, jpeg: { mime: "image/jpeg", kind: "image" },
  webp: { mime: "image/webp", kind: "image" }, gif: { mime: "image/gif", kind: "image" },
  mp4: { mime: "video/mp4", kind: "video" }, webm: { mime: "video/webm", kind: "video" },
  wav: { mime: "audio/wav", kind: "audio" }, mp3: { mime: "audio/mpeg", kind: "audio" }, m4a: { mime: "audio/mp4", kind: "audio" }, ogg: { mime: "audio/ogg", kind: "audio" },
};
const KIND_DIRS: Record<MediaKind, string> = { image: "images", video: "videos", audio: "audio" };
const LINK_SECONDS = 24 * 3600;
const WARN_BYTES = 8e9; // R2 includes 10 GB
export const BRANDS_FILE = "brands.json";

export const typeOf = (name: string) => TYPES[name.split(".").at(-1)?.toLowerCase() ?? ""];

/** A safe key part: no traversal, no hidden folders, nothing a URL or shell would trip on. */
export function cleanPath(path: string): string {
  return path.split(/[\\/]+/).map((p) => p.replace(/[^\p{L}\p{N}._ -]+/gu, "-").replace(/^[.\s]+/, "").trim()).filter(Boolean).join("/");
}

interface Row {
  path: string; kind: MediaKind; mime: string; size: number; created: string; sidecar: string | null; folder: string;
  stack: string; chosen: string; favourite: number; deleted: string | null; // see migrations/0004_versions.sql
}
const lastChosen = (rows: { chosen: string }[]) => rows.reduce((best, r, i) => (r.chosen >= rows[best].chosen ? i : best), 0);

const thumbnailKey = (path: string) => `.thumbnails/${path}.webp`;
const THUMBNAIL_WIDTH = 520;

/** Folders are one level deep. */
export const folderName = (value: string) => cleanPath(value).replaceAll("/", "-").slice(0, 60).trim();

export class CloudStorage implements StorageAdapter {
  readonly rootDir = "";
  constructor(private env: Env, private origin: string) {}

  /** Tools and people may pass a file's path or its link. */
  private key(path: string): string {
    if (path.startsWith(`${this.origin}/f/`)) {
      try { return decodeURIComponent(new URL(path).pathname.slice(3)); } catch { return ""; }
    }
    return path.replace(/^\/+/, "");
  }

  /** Only recorded media can be opened, and not what is in Deleted. */
  private async find(path: string): Promise<Row | null> {
    return this.env.DB.prepare("SELECT * FROM media WHERE path = ? AND deleted IS NULL").bind(this.key(path)).first<Row>();
  }

  /** An edit takes its place among the versions of its picture. */
  private async record(path: string, mime: string, kind: MediaKind, size: number, folder: string, source?: Row | null): Promise<void> {
    const now = new Date().toISOString();
    await this.env.DB.prepare("INSERT OR REPLACE INTO media (path, kind, mime, size, created, chosen, folder, stack, favourite) VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6, ?7, ?8)")
      .bind(path, kind, mime, size, now, source?.folder ?? folder, source?.stack ?? path, source?.favourite ?? 0).run();
  }

  async saveMedia(input: SaveMediaInput): Promise<SavedMedia> {
    const ext = Object.keys(TYPES).find((e) => TYPES[e].mime === input.mimeType) ?? "bin";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
    const suffix = input.index === undefined ? "" : `_opt${input.index + 1}`;
    const prefix = cleanPath(input.prefix).replaceAll("/", "-") || input.kind;
    const filename = `${prefix}_${stamp}${suffix}_${crypto.randomUUID().slice(0, 6)}.${ext}`;
    const filePath = `${cleanPath(input.outputDir ?? "") || KIND_DIRS[input.kind]}/${filename}`;
    // R2 takes a stream only when it knows the length; otherwise hold the file in memory.
    const body = input.bytes instanceof Response
      ? (input.bytes.body && input.bytes.headers.get("content-length") && !input.bytes.headers.get("content-encoding") ? input.bytes.body : await input.bytes.arrayBuffer())
      : input.bytes;
    const stored = await this.env.MEDIA.put(filePath, body as ReadableStream | ArrayBuffer, { httpMetadata: { contentType: input.mimeType } });
    await this.record(filePath, input.mimeType, input.kind, stored.size, folderName(input.outputDir ?? ""), input.versionOf ? await this.find(input.versionOf) : null);
    return { filePath, filename, mimeType: input.mimeType, url: await this.link(filePath) };
  }

  /** Store a file sent from the library page. Returns its path, or null for an unsupported type. */
  async upload(folder: string, name: string, body: ReadableStream): Promise<string | null> {
    if (name === BRANDS_FILE) {
      const text = await new Response(body).text();
      JSON.parse(text); // refuse a broken file here, where the user sees why
      await this.env.MEDIA.put(BRANDS_FILE, text);
      return BRANDS_FILE;
    }
    const type = typeOf(name);
    const file = cleanPath(name).replaceAll("/", "-");
    if (!type || !file) return null;
    const dir = `uploads/${folder ? `${folder}/` : ""}`;
    // A second photo.png must not replace the first.
    const path = (await this.env.MEDIA.head(dir + file)) ? `${dir}${file.replace(/(\.[^.]+)$/, `-${crypto.randomUUID().slice(0, 6)}$1`)}` : dir + file;
    const stored = await this.env.MEDIA.put(path, body, { httpMetadata: { contentType: type.mime } });
    await this.record(path, type.mime, type.kind, stored.size, folder);
    return path;
  }

  /** Delete items for good, with all their versions. Only what is in Deleted. */
  async remove(ids: string[]): Promise<void> {
    const { results } = await this.env.DB.prepare("SELECT path FROM media WHERE deleted IS NOT NULL AND stack IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).all<{ path: string }>();
    const paths = results.map((r) => r.path);
    for (let i = 0; i < paths.length; i += 500) { // R2 takes 1,000 keys at a time
      const some = paths.slice(i, i + 500);
      await this.env.MEDIA.delete([...some, ...some.map(thumbnailKey)]);
      await this.env.DB.prepare("DELETE FROM media WHERE path IN (SELECT value FROM json_each(?))").bind(JSON.stringify(some)).run();
    }
  }

  async change({ ids, folder, favourite, deleted, shown }: LibraryChange): Promise<void> {
    await this.env.DB.prepare(
      `UPDATE media SET folder = COALESCE(?2, folder), favourite = COALESCE(?3, favourite),
         deleted = CASE ?4 WHEN 1 THEN COALESCE(deleted, ?5) WHEN 0 THEN NULL ELSE deleted END
       WHERE stack IN (SELECT value FROM json_each(?1))`
    ).bind(JSON.stringify(ids), folder ?? null, favourite === undefined ? null : Number(favourite), deleted === undefined ? null : Number(deleted), new Date().toISOString()).run();
    if (shown !== undefined) await this.showVersion(shown);
  }

  async versions(path: string): Promise<MediaVersion[]> {
    const { results } = await this.env.DB.prepare("SELECT * FROM media WHERE deleted IS NULL AND stack = (SELECT stack FROM media WHERE path = ?) ORDER BY created, path").bind(this.key(path)).all<Row>();
    const shown = lastChosen(results);
    return results.map((r, i) => ({ filePath: r.path, mimeType: r.mime, size: r.size, shown: i === shown, sidecar: r.sidecar ? (JSON.parse(r.sidecar) as Sidecar) : undefined }));
  }

  async showVersion(path: string): Promise<void> {
    await this.env.DB.prepare("UPDATE media SET chosen = ? WHERE path = ?").bind(new Date().toISOString(), this.key(path)).run();
  }

  async readThumbnail(path: string): Promise<{ bytes: Buffer; mimeType: string } | null> {
    const row = await this.find(path);
    const small = row?.kind === "image" ? await this.thumbnail(row.path) : null;
    return small && { bytes: Buffer.from(await small.arrayBuffer()), mimeType: "image/webp" };
  }

  libraryLink(path: string): string {
    return `${this.origin}/?${new URLSearchParams({ open: path })}`;
  }

  /** Everything the library page shows, newest first. */
  async library(): Promise<LibraryItem[]> {
    interface Found extends Omit<Row, "sidecar"> { note: string | null; source: string | null; resolution: string | null; shape: string | null; seconds: number | null }
    const [{ results }, running] = await Promise.all([
      // The job has the request as the user wrote it; the sidecar has what was sent to Google.
      this.env.DB.prepare(
        `SELECT m.path, m.kind, m.size, m.created, m.chosen, m.folder, m.stack, m.favourite, m.deleted,
           substr(COALESCE(json_extract(j.data, '$.prompt'), json_extract(m.sidecar, '$.prompt')), 1, 400) AS note,
           json_extract(m.sidecar, '$.source_files[0]') AS source, json_extract(m.sidecar, '$.params.resolution') AS resolution, json_extract(m.sidecar, '$.params.aspect_ratio') AS shape,
           COALESCE(json_extract(m.sidecar, '$.params.total_seconds'), json_extract(m.sidecar, '$.params.duration_seconds')) AS seconds
         FROM media m LEFT JOIN jobs j ON j.id = json_extract(m.sidecar, '$.job_id') ORDER BY m.created, m.path`
      ).all<Found>(),
      this.env.DB.prepare("SELECT json_extract(data, '$.meta.versionOf') AS source, substr(json_extract(data, '$.prompt'), 1, 400) AS note FROM jobs WHERE state IN ('pending', 'running', 'retrying') AND created > ?")
        .bind(new Date(Date.now() - 3600_000).toISOString()).all<{ source: string | null; note: string }>(),
    ]);
    const stacks = new Map<string, Found[]>();
    for (const row of results) {
      const stack = stacks.get(row.stack);
      if (stack) stack.push(row); else stacks.set(row.stack, [row]);
    }
    const making = new Map(running.results.filter((r) => r.source).map((r) => [this.key(r.source as string), r.note]));
    return [...stacks].map(([id, rows]) => {
      const first = rows[0], last = rows[rows.length - 1], shown = lastChosen(rows), of = rows[shown];
      return {
        id, kind: first.kind, name: first.note || (first.path.split("/").at(-1) ?? first.path), folder: last.folder, favourite: !!last.favourite, deleted: !!first.deleted,
        updated: last.created, shown, making: rows.map((r) => making.get(r.path)).find((note) => note !== undefined),
        resolution: of.resolution ?? undefined, seconds: of.seconds ?? undefined, shape: of.shape ?? undefined,
        versions: rows.map((r, i) => {
          const from = r.source ? rows.findIndex((o) => o.path === this.key(r.source as string)) : -1;
          return { path: r.path, size: r.size, created: r.created, note: r.note ?? "", ...(from >= 0 && from < i - 1 ? { from } : {}) };
        }),
      };
    }).sort((a, b) => (a.updated < b.updated ? 1 : -1));
  }

  async folders(kind?: MediaKind): Promise<{ name: string; count: number }[]> {
    const { results } = await this.env.DB.prepare("SELECT folder AS name, COUNT(*) AS count FROM media WHERE folder <> '' AND deleted IS NULL AND (?1 IS NULL OR kind = ?1) GROUP BY folder ORDER BY folder COLLATE NOCASE")
      .bind(kind ?? null).all<{ name: string; count: number }>();
    return results;
  }

  async writeSidecar(path: string, sidecar: Sidecar): Promise<void> {
    await this.env.DB.prepare("UPDATE media SET sidecar = ? WHERE path = ?").bind(JSON.stringify(sidecar), path).run();
  }

  async readSidecar(path: string): Promise<Sidecar | null> {
    const row = await this.find(path);
    return row?.sidecar ? (JSON.parse(row.sidecar) as Sidecar) : null;
  }

  async readFileAsBase64(path: string): Promise<{ base64Data: string; mimeType: string } | null> {
    const row = await this.find(path);
    const object = row && (await this.env.MEDIA.get(row.path));
    return object ? { base64Data: Buffer.from(await object.arrayBuffer()).toString("base64"), mimeType: row.mime } : null;
  }

  async readRange(path: string, offset: number, length: number): Promise<{ bytes: Buffer; size: number; mimeType: string } | null> {
    const row = await this.find(path);
    if (!row) return null;
    const wanted = Math.max(0, Math.min(length, row.size - offset));
    if (!wanted) return { bytes: Buffer.alloc(0), size: row.size, mimeType: row.mime };
    const object = await this.env.MEDIA.get(row.path, { range: { offset, length: wanted } });
    return object && { bytes: Buffer.from(await object.arrayBuffer()), size: row.size, mimeType: row.mime };
  }

  async uploadSource(path: string): Promise<Blob | null> {
    const row = await this.find(path);
    const object = row && (await this.env.MEDIA.get(row.path));
    return object ? new Blob([await object.arrayBuffer()], { type: row.mime }) : null;
  }

  async link(path: string): Promise<string> {
    const expires = Math.floor(Date.now() / 1000) + LINK_SECONDS;
    const signature = await sign(this.env.SIGNING_KEY, "file", `${path}\n${expires}`);
    return `${this.origin}/f/${path.split("/").map(encodeURIComponent).join("/")}?e=${expires}&s=${signature}`;
  }

  /** A small version of an image for the library's grid, made on first view and kept. The original if that fails. */
  private async thumbnail(path: string): Promise<R2ObjectBody | null> {
    const kept = await this.env.MEDIA.get(thumbnailKey(path));
    if (kept) return kept;
    try {
      const original = await this.env.MEDIA.get(path);
      if (!original) return null;
      const small = await this.env.IMAGES.input(original.body).transform({ width: THUMBNAIL_WIDTH, fit: "scale-down" }).output({ format: "image/webp", quality: 80 });
      await this.env.MEDIA.put(thumbnailKey(path), await small.response().arrayBuffer(), { httpMetadata: { contentType: "image/webp" } });
      return this.env.MEDIA.get(thumbnailKey(path));
    } catch (err) {
      console.warn(`No thumbnail for ${path}: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  /** Answer a file link (/f/) or its thumbnail (/t/), which needs a signature unless the owner is signed in. Supports ranges, which video players need. */
  async serve(request: Request, owner: boolean): Promise<Response> {
    const url = new URL(request.url);
    const path = decodeURIComponent(url.pathname.slice(3)), expires = Number(url.searchParams.get("e"));
    if (!owner && (!(expires > Date.now() / 1000) || !(await verify(this.env.SIGNING_KEY, "file", `${path}\n${expires}`, url.searchParams.get("s") ?? "")))) {
      return new Response("This link has expired. Ask Claude for a new one.", { status: 403 });
    }
    const small = url.pathname.startsWith("/t/") ? await this.thumbnail(path) : null;
    if (small) return new Response(small.body, { headers: { "content-type": "image/webp", "cache-control": "private, max-age=86400", "x-content-type-options": "nosniff" } });
    const object = typeOf(path) && (await this.env.MEDIA.get(path, { range: request.headers })); // not brands.json or a job's own files
    if (!object) return new Response("This file has been deleted.", { status: 404 });
    const headers = new Headers({
      "content-type": typeOf(path)?.mime ?? "application/octet-stream", "accept-ranges": "bytes", etag: object.httpEtag,
      "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'",
    });
    const range = object.range as { offset?: number; length?: number } | undefined;
    if (!request.headers.has("range") || !range) {
      headers.set("content-length", String(object.size));
      return new Response(object.body, { headers });
    }
    const start = range.offset ?? 0, length = range.length ?? object.size - start;
    headers.set("content-range", `bytes ${start}-${start + length - 1}/${object.size}`);
    headers.set("content-length", String(length));
    return new Response(object.body, { status: 206, headers });
  }

  async usage(): Promise<{ used: string; warning?: string }> {
    const bytes = (await this.env.DB.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM media").first<{ n: number }>())?.n ?? 0;
    return {
      used: `${(bytes / 1e9).toFixed(2)} GB of the 10 GB included with Cloudflare R2`,
      ...(bytes > WARN_BYTES ? { warning: `Nearly full. Delete files you don't need at ${this.origin}, or Cloudflare bills a small amount for the extra space.` } : {}),
    };
  }

  async readRootJson<T>(name: string): Promise<T | null> {
    const object = await this.env.MEDIA.get(name);
    return object ? object.json<T>() : null;
  }

  async fileExistsAtRoot(name: string): Promise<boolean> {
    return !!(await this.env.MEDIA.head(name));
  }

  async listMedia(opts: { outputDir?: string; type?: MediaKind | "all"; limit: number }): Promise<MediaListing[]> {
    const dir = cleanPath(opts.outputDir ?? "");
    const type = opts.type && opts.type !== "all" ? opts.type : null;
    const { results } = await this.env.DB.prepare(
      "SELECT * FROM media WHERE deleted IS NULL AND (?1 IS NULL OR kind = ?1) AND (?2 = '' OR folder = ?2 OR substr(path, 1, length(?2) + 1) = ?2 || '/') ORDER BY created DESC LIMIT ?3"
    ).bind(type, dir, opts.limit).all<Row>();
    return results.map((r) => ({
      filename: r.path.split("/").at(-1) ?? r.path, filePath: r.path, kind: r.kind, size: r.size, created: new Date(r.created),
      promptSnippet: r.sidecar ? (JSON.parse(r.sidecar) as Sidecar).prompt.slice(0, 100) : undefined,
    }));
  }

  async loadReferenceImages(folder: string, max: number): Promise<Array<{ base64Data: string; mimeType: string; filename: string }>> {
    const out: Array<{ base64Data: string; mimeType: string; filename: string }> = [];
    for (const f of (await this.listMedia({ outputDir: folder, type: "image", limit: Math.max(0, Math.floor(max)) }))) {
      const read = await this.readFileAsBase64(f.filePath);
      if (read) out.push({ ...read, filename: f.filename });
    }
    return out;
  }

  /** Any folder with images in it can keep a character or product consistent. */
  async listReferenceFolders(): Promise<Array<{ name: string; path: string; imageCount: number }>> {
    return (await this.folders("image")).map(({ name, count }) => ({ name, path: name, imageCount: count }));
  }
}
