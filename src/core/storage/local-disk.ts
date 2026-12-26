import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { MediaKind, MediaListing, MediaVersion, SavedMedia, Sidecar } from "../../types.js";
import type { SaveMediaInput, StateFiles, StorageAdapter } from "./types.js";

const EXT_FROM_MIME: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
  "video/mp4": "mp4", "video/webm": "webm",
  "audio/wav": "wav", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/ogg": "ogg",
};
const MIME_FROM_EXT: Record<string, string> = Object.fromEntries(
  Object.entries(EXT_FROM_MIME).map(([m, e]) => [e, m])
);
MIME_FROM_EXT["jpeg"] = "image/jpeg";

const KIND_DIRS: Record<MediaKind, string> = { image: "images", video: "videos", audio: "audio" };
const KIND_FROM_EXT: Record<string, MediaKind> = {
  png: "image", jpg: "image", jpeg: "image", webp: "image", gif: "image",
  mp4: "video", webm: "video",
  wav: "audio", mp3: "audio", m4a: "audio", ogg: "audio",
};

/** Pictures that have been edited: their files, oldest first. Kept in .state/versions.json. */
type Stacks = { files: string[]; shown: string }[];
const STACKS = "versions.json";

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 23);
}

export class LocalDiskStorage implements StorageAdapter, StateFiles {
  constructor(readonly rootDir: string) {}

  private ensure(dir: string): void {
    fs.mkdirSync(dir, { recursive: true });
  }

  private parseJson<T>(raw: string): T {
    return JSON.parse(raw.replace(/^﻿/, "")) as T; // strip UTF-8 BOM (hand-authored files often have one)
  }

  async saveMedia(input: SaveMediaInput): Promise<SavedMedia> {
    const bytes = input.bytes instanceof Response ? Buffer.from(await input.bytes.arrayBuffer()) : input.bytes;
    const dir = input.outputDir ?? path.join(this.rootDir, KIND_DIRS[input.kind]);
    this.ensure(dir);
    const ext = EXT_FROM_MIME[input.mimeType] ?? "bin";
    const suffix = input.index !== undefined ? `_opt${input.index + 1}` : "";
    const base = `${input.prefix}_${timestamp()}${suffix}`;
    // Collision loop: two jobs with the same prefix in the same millisecond must never overwrite.
    // "wx" makes create-if-absent atomic — no exists/write race under concurrent saves.
    let filename = `${base}.${ext}`;
    let filePath = path.join(dir, filename);
    for (let v = 2; ; v++) {
      try {
        await fsp.writeFile(filePath, bytes, { flag: "wx" });
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        filename = `${base}_v${v}.${ext}`;
        filePath = path.join(dir, filename);
      }
    }
    if (input.versionOf) await this.addVersion(path.resolve(input.versionOf), path.resolve(filePath));
    return { filePath, filename, mimeType: input.mimeType, url: null };
  }

  private async addVersion(source: string, file: string): Promise<void> {
    const stacks = (await this.readState<Stacks>(STACKS)) ?? [];
    let stack = stacks.find((s) => s.files.includes(source));
    if (!stack) stacks.push((stack = { files: [source], shown: source }));
    stack.files.push(file);
    stack.shown = file;
    await this.writeStateAtomic(STACKS, stacks);
  }

  async versions(filePath: string): Promise<MediaVersion[]> {
    const own = path.resolve(filePath);
    const stack = (await this.readState<Stacks>(STACKS))?.find((s) => s.files.includes(own)) ?? { files: [own], shown: own };
    const found: MediaVersion[] = [];
    for (const file of stack.files) {
      const info = await this.readRange(file, 0, 0);
      if (info) found.push({ filePath: file, mimeType: info.mimeType, size: info.size, shown: file === stack.shown, sidecar: (await this.readSidecar(file)) ?? undefined });
    }
    if (found.length && !found.some((v) => v.shown)) found[found.length - 1].shown = true; // the shown file was deleted
    return found;
  }

  async showVersion(filePath: string): Promise<void> {
    const own = path.resolve(filePath);
    const stacks = (await this.readState<Stacks>(STACKS)) ?? [];
    const stack = stacks.find((s) => s.files.includes(own));
    if (!stack) return;
    stack.shown = own;
    await this.writeStateAtomic(STACKS, stacks);
  }

  private sidecarPath(mediaFilePath: string): string {
    const ext = path.extname(mediaFilePath);
    return ext ? mediaFilePath.slice(0, -ext.length) + ".json" : `${mediaFilePath}.json`;
  }

  async writeSidecar(mediaFilePath: string, sidecar: Sidecar): Promise<void> {
    fs.writeFileSync(this.sidecarPath(mediaFilePath), JSON.stringify(sidecar, null, 2));
  }

  async readSidecar(mediaFilePath: string): Promise<Sidecar | null> {
    const p = this.sidecarPath(mediaFilePath);
    if (!fs.existsSync(p)) return null;
    try {
      return this.parseJson<Sidecar>(fs.readFileSync(p, "utf8"));
    } catch {
      console.error(`[storage] corrupt JSON ignored: ${p}`);
      return null;
    }
  }

  async readFileAsBase64(filePath: string): Promise<{ base64Data: string; mimeType: string } | null> {
    const ext = path.extname(filePath).toLowerCase().slice(1);
    try {
      const bytes = await fsp.readFile(filePath);
      return {
        base64Data: bytes.toString("base64"),
        mimeType: MIME_FROM_EXT[ext] ?? "application/octet-stream",
      };
    } catch {
      return null;
    }
  }

  async uploadSource(filePath: string): Promise<string | null> {
    return fs.existsSync(filePath) ? filePath : null;
  }

  async readRange(filePath: string, offset: number, length: number): Promise<{ bytes: Buffer; size: number; mimeType: string } | null> {
    let handle: fsp.FileHandle | undefined;
    try {
      handle = await fsp.open(filePath, "r");
      const { size } = await handle.stat();
      const bytes = Buffer.alloc(Math.max(0, Math.min(length, size - offset)));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset);
      return { bytes: bytes.subarray(0, bytesRead), size, mimeType: MIME_FROM_EXT[path.extname(filePath).toLowerCase().slice(1)] ?? "application/octet-stream" };
    } catch {
      return null;
    } finally {
      await handle?.close();
    }
  }

  private statePath(name: string): string {
    return path.join(this.rootDir, ".state", name);
  }

  async readState<T>(name: string): Promise<T | null> {
    const p = this.statePath(name);
    if (!fs.existsSync(p)) return null;
    try {
      return this.parseJson<T>(fs.readFileSync(p, "utf8"));
    } catch {
      // Quarantine the corrupt ledger so the next writeStateAtomic doesn't overwrite it forever.
      const quarantine = `${p}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(p, quarantine);
        console.error(`[storage] corrupt JSON quarantined: ${p} -> ${quarantine}`);
      } catch {
        console.error(`[storage] corrupt JSON ignored (quarantine rename failed): ${p}`);
      }
      return null;
    }
  }

  // Deliberately sync-bodied: JobRegistry.persist() relies on run-to-completion for snapshot atomicity — do not convert to fs/promises without adding serialization upstream.
  async writeStateAtomic(name: string, data: unknown): Promise<void> {
    const p = this.statePath(name);
    this.ensure(path.dirname(p));
    const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, p);
  }

  async readRootJson<T>(name: string): Promise<T | null> {
    const p = path.join(this.rootDir, name);
    if (!fs.existsSync(p)) return null;
    try {
      return this.parseJson<T>(fs.readFileSync(p, "utf8"));
    } catch {
      console.error(`[storage] corrupt JSON ignored: ${p}`);
      return null;
    }
  }

  fileExistsAtRoot(name: string): boolean {
    return fs.existsSync(path.join(this.rootDir, name));
  }

  async loadReferenceImages(folderPath: string, maxImages: number): Promise<Array<{ base64Data: string; mimeType: string; filename: string }>> {
    if (!fs.existsSync(folderPath)) return [];
    const cap = Math.max(0, Math.floor(maxImages));
    const names = (await fsp.readdir(folderPath))
      .filter((f) => KIND_FROM_EXT[path.extname(f).toLowerCase().slice(1)] === "image");
    const stated = await Promise.all(
      names.map(async (f) => {
        const filePath = path.join(folderPath, f);
        return { f, filePath, modified: (await fsp.stat(filePath)).mtimeMs };
      })
    );
    const files = stated
      .sort((a, b) => b.modified - a.modified)
      .slice(0, cap);
    const out: Array<{ base64Data: string; mimeType: string; filename: string }> = [];
    for (const { f, filePath } of files) {
      const read = await this.readFileAsBase64(filePath);
      if (read) out.push({ ...read, filename: f });
    }
    return out;
  }

  async listReferenceFolders(baseDir?: string): Promise<Array<{ name: string; path: string; imageCount: number }>> {
    const base = baseDir ?? path.join(this.rootDir, "references");
    if (!fs.existsSync(base)) return [];
    const countImages = (dir: string): number =>
      fs.readdirSync(dir).filter((f) => {
        const p = path.join(dir, f);
        return fs.statSync(p).isFile() && KIND_FROM_EXT[path.extname(f).toLowerCase().slice(1)] === "image";
      }).length;
    const results: Array<{ name: string; path: string; imageCount: number }> = [];
    for (const entry of fs.readdirSync(base)) {
      const entryPath = path.join(base, entry);
      if (!fs.statSync(entryPath).isDirectory()) continue;
      const direct = countImages(entryPath);
      if (direct > 0) results.push({ name: entry, path: entryPath, imageCount: direct });
      for (const sub of fs.readdirSync(entryPath)) {
        const subPath = path.join(entryPath, sub);
        if (!fs.statSync(subPath).isDirectory()) continue;
        const n = countImages(subPath);
        if (n > 0) results.push({ name: `${entry}/${sub}`, path: subPath, imageCount: n });
      }
    }
    return results;
  }

  async listMedia(opts: { outputDir?: string; type?: MediaKind | "all"; limit: number }): Promise<MediaListing[]> {
    const type = opts.type ?? "all";
    const dirs = opts.outputDir
      ? [opts.outputDir]
      : type === "all"
        ? Object.values(KIND_DIRS).map((d) => path.join(this.rootDir, d))
        : [path.join(this.rootDir, KIND_DIRS[type])];

    const results: MediaListing[] = [];
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir)) {
        const ext = path.extname(file).toLowerCase().slice(1);
        const kind = KIND_FROM_EXT[ext];
        if (!kind) continue;
        if (type !== "all" && kind !== type) continue;
        const filePath = path.join(dir, file);
        const stats = fs.statSync(filePath);
        if (!stats.isFile()) continue;
        const sidecar = await this.readSidecar(filePath);
        results.push({
          filename: file,
          filePath,
          kind,
          size: stats.size,
          created: stats.birthtime,
          promptSnippet: sidecar?.prompt?.slice(0, 100),
        });
      }
    }
    return results.sort((a, b) => b.created.getTime() - a.created.getTime()).slice(0, opts.limit);
  }
}
