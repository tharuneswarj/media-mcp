/** What the server sends the library page. */
export interface LibraryVersion { path: string; size: number; created: string; note: string; from?: number }

/** One tile: a picture with all its edits, a video or a sound. */
export interface LibraryItem {
  /** The first version's path. It stays the same when the item is edited or moved. */
  id: string;
  kind: "image" | "video" | "audio";
  name: string;
  folder: string;
  favourite: boolean;
  deleted: boolean;
  /** When the newest version was made. */
  updated: string;
  versions: LibraryVersion[]; // oldest first
  shown: number;
  /** The request for the next version, while it is being made. */
  making?: string;
  resolution?: string;
  seconds?: number;
  /** As asked for, like "4:5"; a first guess for the layout. */
  shape?: string;
}

export interface LibraryData { items: LibraryItem[]; used: string; warning?: string }

/** The body of PATCH /api/files. */
export interface LibraryChange { ids: string[]; folder?: string; favourite?: boolean; deleted?: boolean; shown?: string }
