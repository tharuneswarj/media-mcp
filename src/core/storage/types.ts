import type { Awaitable, MediaKind, MediaListing, MediaVersion, SavedMedia, Sidecar } from "../../types.js";

/** Bytes in memory, or a download to pass along without holding it all. */
export type MediaSource = Buffer | Response;

export interface SaveMediaInput {
  bytes: MediaSource;
  mimeType: string;
  kind: MediaKind;
  prefix: string;
  outputDir?: string; // absolute path override — file goes directly here, no kind subfolder
  index?: number;     // for variants: appends _optN
  versionOf?: string; // the file this one was edited from; it joins that picture's versions
}

export interface StorageAdapter {
  /** Root media directory (for display/messages). */
  readonly rootDir: string;
  saveMedia(input: SaveMediaInput): Promise<SavedMedia>;
  writeSidecar(mediaFilePath: string, sidecar: Sidecar): Promise<void>;
  readSidecar(mediaFilePath: string): Promise<Sidecar | null>;
  readFileAsBase64(filePath: string): Promise<{ base64Data: string; mimeType: string } | null>;
  /** Part of a file, with its full size. Null when the file is gone. Length 0 just looks it up. */
  readRange(filePath: string, offset: number, length: number): Promise<{ bytes: Buffer; size: number; mimeType: string } | null>;
  /** Every version of the picture a file belongs to, oldest first: just the file itself if it was never edited. */
  versions(filePath: string): Promise<MediaVersion[]>;
  /** Make a version the one shown for its picture. A new version is shown by itself. */
  showVersion(filePath: string): Promise<void>;
  /** A small copy of an image, where the storage can make one. */
  readThumbnail?(filePath: string): Promise<{ bytes: Buffer; mimeType: string } | null>;
  /** Where the user finds this file in the library page, if there is one. */
  libraryLink?(filePath: string): string;
  /** What the Files API takes for this file: a path on disk, or its contents. Null when the file is gone. */
  uploadSource(filePath: string): Promise<string | Blob | null>;
  /** A link the user can open, where files aren't on their own disk. */
  link?(filePath: string): Promise<string>;
  /** Space used, where it is limited or billed. */
  usage?(): Promise<{ used: string; warning?: string }>;
  /** User-authored JSON at the media root (brands.json). */
  readRootJson<T>(name: string): Promise<T | null>;
  /** True if a file exists directly under the media root (e.g. brands.json) — used to distinguish "missing" from "present but parsed to nothing". */
  fileExistsAtRoot(name: string): Awaitable<boolean>;
  listMedia(opts: { outputDir?: string; type?: MediaKind | "all"; limit: number }): Promise<MediaListing[]>;
  /** Load up to maxImages from a reference folder (newest first). */
  loadReferenceImages(folderPath: string, maxImages: number): Promise<Array<{ base64Data: string; mimeType: string; filename: string }>>;
  /** Scan a base dir (default <root>/references) for folders containing images, two levels deep. */
  listReferenceFolders(baseDir?: string): Promise<Array<{ name: string; path: string; imageCount: number }>>;
}

/** JSON state files (jobs.json, sessions.json) for the local job and session stores. */
export interface StateFiles {
  readState<T>(name: string): Promise<T | null>;
  writeStateAtomic(name: string, data: unknown): Promise<void>;
}
