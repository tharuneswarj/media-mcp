/** The result card. Reads jobs through the server's app-only tools; never starts paid work itself. */
import { App, applyDocumentTheme, applyHostStyleVariables, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import type { CardAction, CardFile, CardJob, CardPicture, CardVersion } from "../src/tools/card.js";
import { button, el, icon, pause, setSource, versionName, versionNote } from "./dom.js";
import { openEditor, type Editor } from "./editor.js";
import { finished, MAX_POLL_FAILURES, POLL_MS, readJobs, showVersion, textOf, type Host, type Result } from "./shared.js";
import { VersionList } from "./versions.js";

const ASK_BEFORE_BYTES = 40 * 1024 * 1024;
const CHUNKS = [500 * 1024, 90 * 1024]; // some hosts cap a tool result near 150,000 characters

const app = new App({ name: "media-card", version: "2.0.0" }, { availableDisplayModes: ["inline", "fullscreen"] });
const root = document.getElementById("root") as HTMLElement;
const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(bytes < 10_485_760 ? 1 : 0)} MB`;

const loaded = new Map<string, Promise<Blob>>();
type Progress = (share: number) => void;

async function readChunks(args: Record<string, unknown>, chunk: number, onProgress?: Progress): Promise<Blob> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (let offset = 0, size = 1, type = ""; ;) {
    const r = (await app.callServerTool({ name: "media_card_file", arguments: { ...args, offset, length: chunk } })) as Result;
    const part = r.structuredContent as { data?: string; size: number; mimeType: string } | undefined;
    if (r.isError || !part?.data) throw new Error("The file could not be read.");
    const bytes = Uint8Array.from(atob(part.data), (c) => c.charCodeAt(0));
    parts.push(bytes);
    offset += bytes.length;
    ({ size, mimeType: type } = part);
    onProgress?.(offset / size);
    if (offset >= size) return new Blob(parts, { type });
  }
}

function load(jobId: string, index: number, file: CardFile, small = false, onProgress?: Progress): Promise<Blob> {
  const key = `${file.filePath}\n${small}`;
  let blob = loaded.get(key);
  if (!blob) {
    const args = { job_id: jobId, index, path: file.filePath, ...(small ? { small } : {}) };
    blob = readChunks(args, CHUNKS[0], onProgress).catch(() => readChunks(args, CHUNKS[1], onProgress));
    blob.catch(() => loaded.delete(key));
    loaded.set(key, blob);
  }
  return blob;
}

const told = new Map<string, string>(); // job id → the file Claude believes this card shows
function tell(jobId: string, version: CardVersion): void {
  if (told.get(jobId) === version.filePath) return;
  told.set(jobId, version.filePath);
  void app.updateModelContext({ content: [{ type: "text", text: `The image in the result card is now this version: ${version.filePath}${version.note ? ` (${version.note})` : ""}. Use it when the user refers to this image.` }] }).catch(() => undefined);
}

const hostFor = (jobId: string): Host => ({
  call: (name, args) => app.callServerTool({ name, arguments: args }) as Promise<Result>,
  load: (id, version, small) => load(id, 0, version, small),
  told: (version) => tell(jobId, version),
});

const canExpand = () => app.getHostContext()?.availableDisplayModes?.includes("fullscreen");

/** Buttons that write a request, with its price, into the chat. */
function asker(row: HTMLElement, note: HTMLElement): (action: CardAction) => void {
  return (action) => {
    const all = row.querySelectorAll("button");
    all.forEach((b) => { b.disabled = true; });
    void app.sendMessage({ role: "user", content: [{ type: "text", text: action.message }] }).catch(() => ({ isError: true })).then((r) => {
      note.textContent = r.isError ? "That didn't reach the chat. You can type the request instead." : "Asked Claude in the chat.";
      if (r.isError) all.forEach((b) => { b.disabled = false; });
    });
  };
}

async function editInChat(edit: NonNullable<CardJob["edit"]>, note: HTMLElement): Promise<void> {
  const ok = await app.updateModelContext({ content: [{ type: "text", text: edit.context }] }).then((r) => !(r as Result).isError, () => false);
  note.textContent = ok ? edit.hint : "Tell Claude in the chat what to change.";
}

// ── Images: the shown version, all versions below it, and the editor ─────────
class PictureCard {
  readonly element: HTMLElement;
  private img = el("img", "see-through");
  private frame = el("div", "frame", this.img);
  private name = el("strong");
  private request = el("span", "quiet");
  private status = el("span", "status");
  private note = el("p", "quiet");
  private row = el("div", "actions");
  private list: VersionList<CardVersion & { key: string }>;
  private host: Host;
  private drawn = "";

  constructor(private job: CardJob, private picture: CardPicture) {
    this.host = hostFor(job.job_id);
    told.set(job.job_id, told.get(job.job_id) ?? job.files[0]?.filePath ?? "");
    this.list = new VersionList((img, v) => void load(job.job_id, 0, v, true).then((blob) => setSource(img, blob), () => undefined), (i) => void this.pick(i));
    this.list.element.classList.add("strip");
    this.status.setAttribute("role", "status");
    // As large as the frame allows, whichever copy is showing.
    this.img.addEventListener("load", () => { this.img.style.width = `min(100cqw, 100cqh * ${this.img.naturalWidth / this.img.naturalHeight})`; });
    this.buttons();
    this.element = el("article", "", this.frame, el("div", "about", el("div", "", this.name, this.request), this.status), this.list.element, this.row, this.note);
    this.update(job, picture);
  }

  private buttons(): void {
    const { editor, edit, variants } = this.job, { library } = this.picture;
    if (editor && canExpand()) this.row.append(button("Edit", () => void editPicture(this.job), { icon: "pencil", className: "solid" }));
    else if (edit) this.row.append(button("Edit", () => void editInChat(this.job.edit ?? edit, this.note), { icon: "pencil", className: "solid" }));
    // The place for one more: the library where there is one, or else variants.
    if (library) this.row.append(button("Open in library", () => void app.openLink({ url: library }).catch(() => ({ isError: true })).then((r) => { if (r.isError) this.note.textContent = library; }), { icon: "open" }));
    else if (variants) this.row.append(button(variants.label, () => asker(this.row, this.note)(variants)));
  }

  update(job: CardJob, picture: CardPicture): void {
    const failed = this.picture.making && !picture.making && picture.versions.length === this.picture.versions.length ? this.picture.making.job_id : undefined;
    this.job = job;
    this.picture = picture;
    const { versions, shown, making } = picture, version = versions[shown];
    this.name.textContent = versionName(shown);
    this.request.textContent = shown ? versionNote(version, shown) : version.note;
    this.request.title = version.note;
    this.status.classList.toggle("busy", !!making);
    this.status.replaceChildren(...(making ? [`Making ${versionName(versions.length).toLowerCase()}`] : [icon("check"), "Saved"]));
    this.img.classList.toggle("pulse", !!making);
    this.list.element.hidden = versions.length < 2 && !making;
    this.list.update(versions.map((v) => ({ ...v, key: v.filePath })), shown, making?.note);
    tell(job.job_id, version);
    if (failed) void readJobs(this.host, [failed]).then(([edit]) => { if (edit?.error) this.note.textContent = `The edit wasn't made. ${edit.error}`; }, () => undefined);
    void this.draw(version);
  }

  private async draw(version: CardVersion): Promise<void> {
    const mine = (this.drawn = version.filePath);
    if (this.img.dataset.path === mine) return;
    const put = (blob: Blob) => {
      this.img.alt = version.note || version.filename;
      setSource(this.img, blob, () => this.lost(version));
    };
    if (!this.img.src) void load(this.job.job_id, 0, version, true).then((blob) => { if (this.drawn === mine && this.img.dataset.path !== mine) put(blob); }, () => undefined);
    try {
      const blob = await load(this.job.job_id, 0, version);
      if (this.drawn !== mine) return;
      this.img.dataset.path = mine;
      put(blob);
    } catch {
      if (this.drawn === mine) this.lost(version);
    }
  }

  private lost(version: CardVersion): void {
    this.note.textContent = `Can't show this here. The file is saved at ${version.filePath}`;
  }

  private async pick(index: number): Promise<void> {
    if (index === this.picture.shown) return;
    const before = this.picture;
    this.update(this.job, { ...before, shown: index });
    try {
      await showVersion(this.host, this.job.job_id, before.versions[index]);
    } catch {
      this.update(this.job, { ...before, making: undefined });
      this.note.textContent = "Couldn't switch the version.";
    }
  }
}

let editing: Editor | undefined;

/** Edits are saved as they are made, so the card only has to read the picture again afterwards. */
async function editPicture(job: CardJob): Promise<void> {
  if (editing) return;
  const [now] = await readJobs(hostFor(job.job_id), [job.job_id]).catch(() => [job]); // it may have been edited elsewhere
  if (editing || !now?.picture) return;
  const close = () => {
    document.removeEventListener("displaymode", onMode);
    editing?.destroy();
    editing = undefined;
    document.body.classList.remove("editing");
    root.hidden = false;
    void app.requestDisplayMode({ mode: "inline" }).catch(() => undefined);
    void follow(following);
  };
  const onMode = () => { if (app.getHostContext()?.displayMode === "inline") close(); };
  const first = now.picture.versions[0];
  editing = openEditor(hostFor(job.job_id), now, { title: first.note || first.filename, close });
  root.hidden = true;
  document.body.classList.add("editing");
  document.body.append(editing.element);
  await app.requestDisplayMode({ mode: "fullscreen" }).catch(() => undefined);
  if (editing) document.addEventListener("displaymode", onMode);
}

// ── Video, audio, and anything not finished ──────────────────────────────────
function mediaBox(job: CardJob, index: number, file: CardFile): HTMLElement {
  const box = el("div", "media");
  const waiting = (text: string, busy = true) => el("div", `wait ${job.kind}${busy ? " pulse" : ""}`, text);
  const failed = () => box.replaceChildren(waiting(`Can't show this here. The file is saved at ${file.filePath}`, false));
  const show = async () => {
    const note = waiting(`Loading ${megabytes(file.size)}`);
    box.replaceChildren(note);
    try {
      const blob = await load(job.job_id, index, file, false, (share) => { note.textContent = `Loading ${Math.round(share * 100)}%`; });
      const media = job.kind === "image" ? el("img") : el(job.kind);
      if (media instanceof HTMLImageElement) media.alt = job.prompt;
      else {
        media.controls = true;
        media.setAttribute("aria-label", job.prompt);
        if (media instanceof HTMLVideoElement) media.playsInline = true;
      }
      setSource(media, blob, failed);
      box.replaceChildren(media);
    } catch {
      failed();
    }
  };
  if (file.size > ASK_BEFORE_BYTES) {
    const ask = waiting("", false);
    ask.append(button(`Load ${megabytes(file.size)}`, () => void show()));
    box.append(ask);
  } else void show();
  return box;
}

function actions(job: CardJob): HTMLElement[] {
  const row = el("div", "actions"), note = el("p", "quiet"), ask = asker(row, note);
  const main = () => {
    const { extend, edit } = job;
    row.replaceChildren();
    if (extend?.length) row.append(button("Extend", () => row.replaceChildren(...extend.map((a) => button(a.label, () => ask(a))), button("Back", main))));
    if (edit) row.append(button("Edit", () => void editInChat(edit, note)));
    if (job.kind === "video" && !root.classList.contains("many") && canExpand()) {
      row.append(button("Expand", () => {
        const full = app.getHostContext()?.displayMode === "fullscreen";
        void app.requestDisplayMode({ mode: full ? "inline" : "fullscreen" }).catch(() => undefined);
      }, { className: "expand" }));
    }
  };
  main();
  return row.childElementCount ? [row, note] : [];
}

function draw(job: CardJob): HTMLElement {
  const card = el("article");
  if (job.error) card.append(el("p", "bad", job.error));
  else if (job.state !== "complete") {
    card.append(el("div", "media", el("div", `wait pulse ${job.kind}`, job.state === "retrying" ? "Google is busy, trying again" : `Making your ${job.kind}`)));
  }
  job.files.forEach((file, i) => card.append(mediaBox(job, i, file)));
  card.append(el("p", "prompt", job.prompt));
  const meta = el("p", "meta quiet", el("span", "", job.details));
  if (job.state !== "failed" && job.cost) meta.append(el("strong", "", `About ${job.cost}`));
  card.append(meta);
  if (job.files.length) card.append(...actions(job));
  return card;
}

// ── Following the jobs ───────────────────────────────────────────────────────
const cards = new Map<string, { state: string; element: HTMLElement; picture?: PictureCard }>();
let generation = 0;
let following: string[] = [];

function render(jobs: CardJob[]): void {
  root.classList.toggle("many", jobs.length > 1);
  for (const job of jobs) {
    const old = cards.get(job.job_id);
    if (job.picture && !job.error) {
      if (old?.picture) { old.picture.update(job, job.picture); continue; }
    } else if (old?.state === job.state && !old.picture) continue; // so a poll doesn't restart playback
    const picture = job.picture && !job.error ? new PictureCard(job, job.picture) : undefined;
    const next = { state: job.state, picture, element: picture?.element ?? draw(job) };
    cards.set(job.job_id, next);
    if (old) old.element.replaceWith(next.element);
    else root.append(next.element);
  }
}

function message(text: string, className = "quiet"): void {
  generation++;
  following = [];
  cards.clear();
  root.replaceChildren(el("p", className, text));
}

async function follow(jobIds: string[]): Promise<void> {
  const mine = ++generation;
  if (jobIds.join() !== following.join()) { cards.clear(); told.clear(); }
  following = jobIds;
  for (let failures = 0; mine === generation;) {
    try {
      const jobs = await readJobs(hostFor(""), jobIds);
      if (mine !== generation) return;
      failures = 0;
      if (!jobs.length) return message("This result is no longer in the media server's history.");
      if (!cards.size) root.replaceChildren();
      render(jobs);
      if (jobs.every((job) => finished(job) && !job.picture?.making)) return;
    } catch {
      if (mine !== generation) return;
      if (++failures >= MAX_POLL_FAILURES) return cards.size ? undefined : message("Can't reach the media server. The file still saves to your media folder.", "bad");
    }
    await pause(POLL_MS);
  }
}

app.ontoolinput = () => { if (!following.length) message("Starting"); };
app.ontoolresult = (result) => {
  const text = textOf(result as Result);
  if (result.isError) return message(text, "bad");
  try {
    const { job_id, job_ids } = JSON.parse(text) as { job_id?: string; job_ids?: string[] };
    const ids = job_ids ?? (job_id ? [job_id] : []);
    if (ids.length) return void follow(ids);
  } catch { /* not a job result */ }
  message("Nothing to show for this result.");
};
// The picture may have been edited on the library page or in another chat meanwhile.
document.addEventListener("visibilitychange", () => { if (!document.hidden && !editing && following.length) void follow(following); });

function applyContext(ctx: McpUiHostContext): void {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.displayMode) {
    document.body.classList.toggle("fullscreen", ctx.displayMode === "fullscreen");
    document.dispatchEvent(new Event("displaymode")); // the host can leave full screen without our button
  }
  const s = ctx.safeAreaInsets;
  if (s) document.body.style.padding = `${s.top}px ${s.right}px ${s.bottom}px ${s.left}px`;
}
app.onhostcontextchanged = applyContext;

await app.connect();
applyContext(app.getHostContext() ?? {});
