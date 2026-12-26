/** The library page: everything made or uploaded, with the same editor as the card in Claude. */
import type { CardJob, CardVersion } from "../src/tools/card.js";
import { button, el, icon, pause, press, versionName, type IconName } from "./dom.js";
import { openEditor, type Editor } from "./editor.js";
import type { LibraryChange, LibraryData, LibraryItem, LibraryVersion } from "./library-data.js";
import { readJobs, textOf, type Host, type Result } from "./shared.js";
import { VersionList } from "./versions.js";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const KINDS = { Images: "image", Videos: "video", Audio: "audio" } as const;
const MAKING_POLL_MS = 3_000;
const FILM_EACH_SIDE = 8;

let data = JSON.parse($("data").textContent ?? "") as LibraryData;
/** All, Favourites, a kind, Deleted, or "/" and a folder's name. */
let view = "All";
let query = "", selecting = false, open: string | undefined, editing: { id: string; editor: Editor } | undefined;
const picked = new Set<string>();
const phone = matchMedia("(max-width: 720px)");

// ── Talking to the server ────────────────────────────────────────────────────
async function send(url: string, init?: RequestInit): Promise<Response> {
  const r = await fetch(url, init);
  if (r.status === 401) { location.reload(); await new Promise(() => undefined); } // signed out: back to the sign-in page
  if (!r.ok) throw new Error((await r.text()).slice(0, 200));
  return r;
}
const post = (method: string, url: string, body: unknown) => send(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const address = (kind: "f" | "t", path: string) => `/${kind}/${path.split("/").map(encodeURIComponent).join("/")}`;
const shownOf = (item: LibraryItem) => item.versions[item.shown];
const itemOf = (id: string | undefined) => data.items.find((i) => i.id === id);

let changes = 0; // so that an answer from before a change doesn't undo it on the screen
async function reload(): Promise<void> {
  const before = changes;
  const next = (await (await send("/api/library")).json()) as LibraryData;
  if (before !== changes) return;
  data = next;
  render();
}

/** Change the page at once, then the server. If that fails, show what the server has. */
async function change(c: LibraryChange): Promise<void> {
  changes++;
  for (const item of data.items) {
    if (!c.ids.includes(item.id)) continue;
    if (c.folder !== undefined) item.folder = c.folder;
    if (c.favourite !== undefined) item.favourite = c.favourite;
    if (c.deleted !== undefined) item.deleted = c.deleted;
    if (c.shown !== undefined) item.shown = item.versions.findIndex((v) => v.path === c.shown);
  }
  render();
  try {
    await post("PATCH", "/api/files", c);
    changes++;
  } catch {
    say("Couldn't save that change");
    await reload().catch(() => undefined);
  }
}

// ── A message at the bottom, with a way back ─────────────────────────────────
let toastTimer = 0, undo: (() => void) | undefined;
function say(text: string, back?: () => void): void {
  const toast = $("toast"), [words, act] = toast.children as unknown as [HTMLElement, HTMLButtonElement];
  words.textContent = text;
  act.hidden = !back;
  undo = back;
  if (toast.matches(":popover-open")) toast.hidePopover(); // shown again, it is above any dialog opened since
  toast.showPopover();
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.hidePopover(), back ? 7_000 : 3_000);
}
$("toast").querySelector("button")?.addEventListener("click", () => { $("toast").hidePopover(); undo?.(); });

const files = (n: number) => (n === 1 ? "File" : `${n} files`);
function setDeleted(ids: string[], deleted: boolean): void {
  leaveOpen(ids);
  stopSelecting();
  void change({ ids, deleted });
  say(`${files(ids.length)} ${deleted ? "deleted" : "restored"}`, () => void change({ ids, deleted: !deleted }));
}
async function deleteForGood(ids: string[]): Promise<void> {
  leaveOpen(ids);
  stopSelecting();
  changes++;
  data.items = data.items.filter((i) => !ids.includes(i.id));
  render();
  try {
    await post("DELETE", "/api/files", { ids });
    say(`${files(ids.length)} deleted for good`);
  } catch {
    say("Couldn't delete");
  }
  changes++;
  await reload().catch(() => undefined);
}
function moveTo(ids: string[], folder: string): void {
  const before = data.items.filter((i) => ids.includes(i.id)).map((i) => ({ id: i.id, folder: i.folder }));
  $<HTMLDialogElement>("mover").close();
  stopSelecting();
  void change({ ids, folder });
  say(folder ? `Moved to ${folder}` : "Taken out of the folder", () => {
    for (const name of new Set(before.map((b) => b.folder))) void change({ ids: before.filter((b) => b.folder === name).map((b) => b.id), folder: name });
  });
}

// ── What is shown ────────────────────────────────────────────────────────────
function inView(item: LibraryItem, name: string): boolean {
  if (name === "Deleted" || item.deleted) return item.deleted && name === "Deleted";
  if (name === "All") return true;
  if (name === "Favourites") return item.favourite;
  return name in KINDS ? item.kind === KINDS[name as keyof typeof KINDS] : `/${item.folder}` === name;
}
function visible(): LibraryItem[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return data.items.filter((i) => {
    if (!inView(i, view)) return false;
    const text = words.length ? [i.name, i.folder, ...i.versions.flatMap((v) => [v.note, v.path])].join(" ").toLowerCase() : "";
    return words.every((w) => text.includes(w));
  });
}
const folderNames = () => [...new Set(data.items.filter((i) => i.folder && !i.deleted).map((i) => i.folder))].sort((a, b) => a.localeCompare(b));

// The real shape is known once a picture has loaded. It is remembered, so the page doesn't move next time.
const SHAPES_KEY = "media-shapes";
const shapes: Record<string, number> = (() => { try { return JSON.parse(localStorage.getItem(SHAPES_KEY) ?? "{}") as Record<string, number>; } catch { return {}; } })();
function ratioOf(item: LibraryItem): number {
  const known = shapes[shownOf(item).path];
  if (known) return known;
  const [w, h] = (item.shape ?? "").split(":").map(Number);
  return w && h ? w / h : item.kind === "image" ? 1 : item.kind === "video" ? 16 / 9 : 4 / 3;
}
let shapeTimer = 0;
function learnShape(path: string, width: number, height: number): boolean {
  const ratio = Math.min(3, Math.max(0.4, width / height));
  if (!width || !height || Math.abs((shapes[path] ?? 0) - ratio) < 0.01) return false;
  shapes[path] = Math.round(ratio * 1000) / 1000;
  clearTimeout(shapeTimer);
  shapeTimer = window.setTimeout(() => {
    const kept = new Set(data.items.flatMap((i) => i.versions.map((v) => v.path)));
    for (const p of Object.keys(shapes)) if (!kept.has(p)) delete shapes[p];
    try { localStorage.setItem(SHAPES_KEY, JSON.stringify(shapes)); } catch { /* full or blocked: only the first layout moves */ }
    if (phone.matches) renderItems(); // the two columns are balanced by height
  }, 400);
  return true;
}

const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
const dayName = (iso: string) => {
  const day = new Date(iso), start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const ago = Math.round((start(new Date()) - start(day)) / 86_400_000);
  return ago <= 0 ? "Today" : ago === 1 ? "Yesterday" : day.toLocaleDateString("en-GB", { day: "numeric", month: "long", ...(day.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) });
};

// ── The tiles ────────────────────────────────────────────────────────────────
class Tile {
  readonly element: HTMLElement;
  private view = el("button", "view");
  private name = el("span", "name");
  private check = el("input");
  private pick = el("label", "pick", this.check);
  private heart = el("button", "heart", icon("heart"));
  private path = "";
  constructor(public item: LibraryItem) {
    this.view.type = this.heart.type = "button";
    this.check.type = "checkbox";
    this.heart.setAttribute("aria-label", "Favourite");
    this.element = el("div", `tile ${item.kind}`, this.view, this.pick, this.heart, this.name);
    this.view.addEventListener("click", () => { if (selecting || (picked.size && phone.matches)) toggle(this.item.id); else openViewer(this.item.id); });
    this.check.addEventListener("change", () => toggle(this.item.id));
    this.heart.addEventListener("click", () => void change({ ids: [this.item.id], favourite: !this.item.favourite }));
  }
  update(item: LibraryItem): void {
    this.item = item;
    const { path } = shownOf(item);
    this.element.style.setProperty("--r", String(ratioOf(item)));
    this.element.classList.toggle("picked", picked.has(item.id));
    this.check.checked = picked.has(item.id);
    this.check.setAttribute("aria-label", `Select ${item.name.slice(0, 100)}`);
    this.view.setAttribute("aria-label", `Open ${item.name.slice(0, 100)}`);
    this.name.textContent = this.name.title = item.name;
    this.heart.hidden = item.deleted;
    press(this.heart, item.favourite);
    if (path !== this.path) {
      this.path = path;
      this.view.replaceChildren(this.media(path));
    }
    this.view.querySelectorAll(".badge").forEach((b) => b.remove());
    if (item.versions.length > 1) this.view.append(el("span", "badge left", icon("stack"), `${item.versions.length} versions`));
    if (item.kind !== "image") this.view.append(el("span", "badge right", icon("play"), item.seconds ? clock(item.seconds) : item.kind === "video" ? "Video" : "Audio"));
    this.view.firstElementChild?.classList.toggle("pulse", item.making !== undefined);
  }
  private media(path: string): HTMLElement {
    if (this.item.kind === "audio") return el("span", "sound", icon("audio"));
    const learn = (w: number, h: number) => { if (learnShape(path, w, h)) this.element.style.setProperty("--r", String(ratioOf(this.item))); };
    if (this.item.kind === "video") {
      const video = el("video");
      Object.assign(video, { preload: "metadata", muted: true, playsInline: true, tabIndex: -1 });
      video.addEventListener("loadedmetadata", () => learn(video.videoWidth, video.videoHeight));
      video.src = `${address("f", path)}#t=0.1`;
      return video;
    }
    const img = el("img");
    img.loading = "lazy";
    img.alt = "";
    img.addEventListener("load", () => learn(img.naturalWidth, img.naturalHeight));
    img.src = address("t", path);
    return img;
  }
}
const tiles = new Map<string, Tile>();

function renderItems(): void {
  const items = visible();
  for (const id of [...tiles.keys()]) if (!itemOf(id)) tiles.delete(id);
  const elements = items.map((item) => {
    let tile = tiles.get(item.id);
    if (!tile) tiles.set(item.id, (tile = new Tile(item)));
    tile.update(item);
    return tile.element;
  });
  const top = scrollY;
  if (phone.matches) {
    const columns = [el("div"), el("div")], heights = [0, 0];
    items.forEach((item, i) => {
      const to = heights[0] <= heights[1] ? 0 : 1;
      columns[to].append(elements[i]);
      heights[to] += 1 / ratioOf(item) + 0.22;
    });
    $("items").replaceChildren(...(items.length ? [el("div", "columns", ...columns)] : []));
  } else {
    const days = new Map<string, HTMLElement[]>();
    items.forEach((item, i) => { const day = dayName(item.updated); days.set(day, [...(days.get(day) ?? []), elements[i]]); });
    $("items").replaceChildren(...[...days].map(([day, of]) => el("section", "", el("h2", "", day), el("div", "row", ...of))));
  }
  if (scrollY !== top) scrollTo(0, top);
  $("items").classList.toggle("picking", selecting || picked.size > 0);
  $("empty").hidden = items.length > 0;
  const any = data.items.some((i) => !i.deleted);
  $("empty-title").textContent = any || view === "Deleted" ? "Nothing here" : "No files yet";
  $("empty-act").textContent = any ? "Show everything" : "Upload a file";
  $("empty-act").hidden = !any && view === "Deleted";
}

// ── Moving around ────────────────────────────────────────────────────────────
function goTo(name: string): void {
  view = name;
  stopSelecting();
  render();
  scrollTo(0, 0);
}
function renderNav(): void {
  const names = folderNames();
  if (view.startsWith("/") && !names.includes(view.slice(1))) view = "All"; // its last file has left
  const entry = (name: string, sign: IconName) => {
    const b = el("button", "", icon(sign), el("span", "", name.replace(/^\//, "")), el("span", "quiet", String(data.items.filter((i) => inView(i, name)).length)));
    return [name, b] as const;
  };
  const show = (box: HTMLElement, entries: (readonly [string, HTMLButtonElement])[]) => {
    const focused = [...box.children].indexOf(document.activeElement as Element), scroll = box.scrollLeft;
    box.replaceChildren(...entries.map(([name, b]) => { b.type = "button"; press(b, name === view); b.addEventListener("click", () => goTo(name)); return b; }));
    if (focused >= 0) (box.children[focused] as HTMLElement | undefined)?.focus();
    box.scrollLeft = scroll;
  };
  show($("kinds"), [entry("All", "grid"), entry("Favourites", "heart"), entry("Images", "image"), entry("Videos", "video"), entry("Audio", "audio"), entry("Deleted", "trash")]);
  show($("folders"), names.map((n) => entry(`/${n}`, "folder")));
  show($("chips"), ["All", "Favourites", ...names.map((n) => `/${n}`), ...Object.keys(KINDS), "Deleted"].map((n) => [n, el("button", "", n.replace(/^\//, ""))] as const));
  $("folders-title").hidden = !names.length;
  $("folder-names").replaceChildren(...names.map((n) => { const o = el("option"); o.value = n; return o; }));
  $("used").textContent = data.used;
  $("warning").textContent = data.warning ?? "";
  $("warning").hidden = !data.warning;
}

// ── Selecting ────────────────────────────────────────────────────────────────
function toggle(id: string): void {
  if (!picked.delete(id)) picked.add(id);
  renderItems();
  renderBar();
}
function stopSelecting(): void {
  picked.clear();
  selecting = false;
  renderItems();
  renderBar();
}
/** Deleting for good asks once more on the button itself. */
function sureButton(act: () => void): HTMLButtonElement {
  const b = button("Delete for good", () => {
    if (b.classList.contains("bad")) return act();
    b.classList.add("bad");
    (b.lastChild as Element).textContent = "Really delete?";
    setTimeout(() => { b.classList.remove("bad"); (b.lastChild as Element).textContent = "Delete for good"; }, 4_000);
  }, { icon: "trash" });
  return b;
}
function renderBar(): void {
  $("bar").hidden = !picked.size;
  $("select").textContent = selecting ? "Cancel" : "Select";
  $("select").hidden = !data.items.length;
  if (!picked.size) return;
  const ids = [...picked];
  $("count").textContent = phone.matches ? String(ids.length) : `${ids.length} selected`;
  $("bar-acts").replaceChildren(
    button("Select all", () => { for (const i of visible()) picked.add(i.id); renderItems(); renderBar(); }, { className: "flat wide" }),
    ...(view === "Deleted"
      ? [button("Restore", () => setDeleted(ids, false), { icon: "restore" }), sureButton(() => void deleteForGood(ids))]
      : [button("Move", () => askMove(ids), { icon: "folder" }), button("Delete", () => setDeleted(ids, true), { icon: "trash" })]),
    button("Clear the selection", stopSelecting, { icon: "close", iconOnly: true, className: "flat" }),
  );
}
$("select").addEventListener("click", () => { if (selecting) stopSelecting(); else { selecting = true; renderItems(); renderBar(); } });

function askMove(ids: string[]): void {
  const inFolder = data.items.some((i) => ids.includes(i.id) && i.folder);
  const target = (label: string, folder: string) => {
    const b = el("button", "", icon("folder"), label);
    b.type = "button";
    b.addEventListener("click", () => moveTo(ids, folder));
    return b;
  };
  $("targets").replaceChildren(...folderNames().map((n) => target(n, n)), ...(inFolder ? [target("No folder", "")] : []));
  $<HTMLInputElement>("folder-name").value = "";
  $("new-folder").onsubmit = (e) => {
    e.preventDefault();
    const name = $<HTMLInputElement>("folder-name").value.replace(/[\\/]+/g, "-").trim();
    if (name) moveTo(ids, name);
  };
  $<HTMLDialogElement>("mover").showModal();
}

// ── The viewer ───────────────────────────────────────────────────────────────
const viewer = $<HTMLDialogElement>("viewer");
const stage = el("div", "media"), film = el("div", "film"), heart = button("Favourite", () => { const i = itemOf(open); if (i) void change({ ids: [i.id], favourite: !i.favourite }); }, { icon: "heart", iconOnly: true, className: "heart" });
const place = el("span", "place quiet"), title = el("h2"), about = el("p", "quiet"), acts = el("div", "acts"), past = el("div", "past");
const previous = button("Previous", () => step(-1), { icon: "undo", iconOnly: true, className: "step" }), next = button("Next", () => step(1), { icon: "undo", iconOnly: true, className: "step" });
const arrow = (d: string) => { const s = document.createElementNS("http://www.w3.org/2000/svg", "svg"), p = document.createElementNS("http://www.w3.org/2000/svg", "path"); s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("aria-hidden", "true"); p.setAttribute("d", d); s.append(p); return s; };
previous.replaceChildren(arrow("m15 18-6-6 6-6"));
next.replaceChildren(arrow("m9 18 6-6-6-6"));
const shut = button("Close", () => viewer.close(), { icon: "close", iconOnly: true, className: "flat close" });
const show = el("div", "show", previous, stage, next);
viewer.append(show, film, el("header", "", shut, place, heart), el("div", "info", title, about), acts, past);
let list: VersionList<LibraryVersion & { key: string }> | undefined;
let stagePath = "", actsFor = "", link: string | undefined;

function openViewer(id: string): void {
  open = id;
  history.pushState({ viewer: true }, "");
  viewer.showModal();
  renderViewer();
  shut.focus({ preventScroll: true });
}
function leaveOpen(ids: string[]): void {
  if (!open || !ids.includes(open)) return;
  const items = visible(), at = items.findIndex((i) => i.id === open);
  const to = items.slice(at + 1).find((i) => !ids.includes(i.id)) ?? items.slice(0, Math.max(0, at)).reverse().find((i) => !ids.includes(i.id));
  if (to) open = to.id;
  else viewer.close();
}
function step(way: number): void {
  const items = visible(), to = items[items.findIndex((i) => i.id === open) + way];
  if (!to) return;
  open = to.id;
  renderViewer();
}

function renderViewer(): void {
  if (!viewer.open) return;
  const item = itemOf(open);
  if (!item) return viewer.close();
  const items = visible(), at = items.findIndex((i) => i.id === item.id), version = shownOf(item);
  if (version.path !== stagePath) {
    stagePath = version.path;
    link = undefined;
    // Made before it is needed: a browser only lets a page copy or share right after the press.
    void send(`/api/link?${new URLSearchParams({ path: version.path })}`).then((r) => r.text()).then((url) => { if (stagePath === version.path) link = url; }, () => undefined);
    drawStage(item, version.path);
  }
  stage.firstElementChild?.classList.toggle("pulse", item.making !== undefined);
  previous.disabled = at <= 0;
  next.disabled = at < 0 || at >= items.length - 1;
  place.textContent = at < 0 ? "" : `${at + 1} of ${items.length}`;
  title.textContent = item.name;
  const time = new Date(version.created).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  about.textContent = item.making === undefined
    ? [`${dayName(version.created)}, ${time}`, item.seconds && clock(item.seconds), item.resolution, item.folder].filter(Boolean).join(" - ")
    : `Making ${versionName(item.versions.length).toLowerCase()}`;
  heart.hidden = item.deleted;
  press(heart, item.favourite);
  renderActs(item);

  const near = items.slice(Math.max(0, at - FILM_EACH_SIDE), at + FILM_EACH_SIDE + 1);
  film.replaceChildren(...near.map((i) => {
    const small = el("span", "small");
    if (i.kind === "image") { const img = el("img"); img.alt = ""; img.src = address("t", shownOf(i).path); small.append(img); } else small.append(icon(i.kind));
    const b = el("button", "", small);
    b.type = "button";
    b.setAttribute("aria-label", i.name.slice(0, 100));
    press(b, i === item);
    b.addEventListener("click", () => { open = i.id; renderViewer(); });
    return b;
  }));

  if (past.dataset.id !== item.id) {
    past.dataset.id = item.id;
    list = new VersionList((img, v) => { img.src = address("t", v.path); }, (i) => {
      const now = itemOf(open);
      if (now && i !== now.shown) void change({ ids: [now.id], shown: now.versions[i].path });
    });
    past.replaceChildren(el("h3", "", "Versions"), list.element);
  }
  const many = item.versions.length > 1 || item.making !== undefined;
  past.firstElementChild?.toggleAttribute("hidden", !many);
  list?.element.classList.toggle("strip", phone.matches);
  list?.update(many ? item.versions.map((v) => ({ ...v, key: v.path })) : [], item.shown, item.making);

  const after = items[at + 1];
  if (after?.kind === "image") new Image().src = address("f", shownOf(after).path);
}

function drawStage(item: LibraryItem, path: string): void {
  stage.style.setProperty("--r", String(ratioOf(item)));
  if (item.kind === "image") {
    const img = el("img", "see-through");
    img.alt = item.name;
    img.src = address("t", path); // there already; the full picture follows
    const full = new Image();
    full.onload = () => {
      if (stagePath !== path) return;
      learnShape(path, full.naturalWidth, full.naturalHeight);
      stage.style.setProperty("--r", String(full.naturalWidth / full.naturalHeight));
      img.src = full.src;
    };
    full.src = address("f", path);
    stage.replaceChildren(img);
    return;
  }
  const media = el(item.kind);
  media.controls = true;
  media.autoplay = true;
  if (media instanceof HTMLVideoElement) media.playsInline = true;
  media.setAttribute("aria-label", item.name);
  media.src = address("f", path);
  stage.replaceChildren(media);
}

function renderActs(item: LibraryItem): void {
  const { path } = shownOf(item), key = `${item.id}\n${path}\n${item.deleted}\n${item.making !== undefined}`;
  if (key === actsFor) return;
  actsFor = key;
  if (item.deleted) return acts.replaceChildren(button("Restore", () => setDeleted([item.id], false), { icon: "restore" }), sureButton(() => void deleteForGood([item.id])));
  const download = el("a", "button", arrow("M12 15V3M7 10l5 5 5-5M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"), "Download");
  download.href = address("f", path);
  download.download = path.split("/").at(-1) ?? "";
  const share = button("Copy link", () => void shareLink(share), {});
  if (canShare()) (share.lastChild as Element).textContent = "Share";
  share.prepend(arrow("M12 15V3M8 7l4-4 4 4M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"));
  acts.replaceChildren(
    ...(item.kind === "image" && !path.endsWith(".gif") ? [button("Edit", () => void edit(item.id), { icon: "pencil", className: "solid" })] : []),
    download, share, button("Move", () => askMove([item.id]), { icon: "folder" }), button("Delete", () => setDeleted([item.id], true), { icon: "trash" }),
  );
}
const canShare = () => phone.matches && !!navigator.share;
async function shareLink(b: HTMLButtonElement): Promise<void> {
  try {
    link ??= await (await send(`/api/link?${new URLSearchParams({ path: stagePath })}`)).text();
    if (canShare()) await navigator.share({ url: link });
    else {
      await navigator.clipboard.writeText(link);
      say("Link copied. It works for a day");
    }
  } catch (err) {
    if ((err as Error).name !== "AbortError") say("Couldn't copy the link");
  }
  b.blur();
}

/* The browser's Back button closes the viewer or the editor, as people expect on a phone. */
viewer.addEventListener("close", () => {
  const tile = open && tiles.get(open)?.element.querySelector<HTMLElement>(".view");
  open = undefined;
  stagePath = actsFor = "";
  stage.replaceChildren();
  if (history.state?.viewer) history.back();
  if (tile) tile.focus();
});
addEventListener("popstate", () => { if (editing) closeEditor(); else if (viewer.open) viewer.close(); });
viewer.addEventListener("keydown", (e) => {
  if ((e.target as Element).matches("video, audio")) return; // there the arrows seek
  if (e.key === "ArrowLeft") step(-1); else if (e.key === "ArrowRight") step(1);
});
let from: Touch | undefined;
show.addEventListener("touchstart", (e) => { from = e.touches.length === 1 ? e.touches[0] : undefined; }, { passive: true });
show.addEventListener("touchend", (e) => {
  const to = e.changedTouches[0], x = from ? to.clientX - from.clientX : 0, y = from ? to.clientY - from.clientY : 0;
  if ((visualViewport?.scale ?? 1) < 1.05 && Math.abs(x) > 50 && Math.abs(x) > Math.abs(y)) step(x > 0 ? -1 : 1);
}, { passive: true });

// ── The editor ───────────────────────────────────────────────────────────────
const host: Host = {
  call: async (name, args) => (await post("POST", "/api/tool", { name, args })).json() as Promise<Result>,
  load: async (_job, version: CardVersion, small) => (await send(address(small ? "t" : "f", version.filePath))).blob(),
};
async function edit(id: string): Promise<void> {
  const item = itemOf(id);
  if (!item || editing) return;
  let job: CardJob | undefined;
  try {
    const opened = await host.call("media_open_editor", { image_path: shownOf(item).path });
    if (opened.isError) throw new Error(textOf(opened));
    [job] = await readJobs(host, [(JSON.parse(textOf(opened)) as { job_id: string }).job_id]);
    if (!job?.picture) throw new Error("The file has been moved or deleted.");
  } catch (err) {
    return say((err as Error).message.replace(/^Error: /, ""));
  }
  if (editing || open !== id) return;
  const editor = openEditor(host, job, { title: item.name, close: () => history.back(), done: "Done" });
  editing = { id, editor };
  const dialog = $<HTMLDialogElement>("editor");
  dialog.replaceChildren(editor.element);
  dialog.showModal();
  history.pushState({ editor: true }, "");
}
function closeEditor(): void {
  editing?.editor.destroy();
  editing = undefined;
  $<HTMLDialogElement>("editor").close();
  void reload().catch(() => undefined);
}
$("editor").addEventListener("cancel", (e) => { e.preventDefault(); if (editing) history.back(); });

// ── Uploading ────────────────────────────────────────────────────────────────
const upload = $<HTMLDialogElement>("upload"), input = $<HTMLInputElement>("files"), drop = $("drop"), sendButton = $<HTMLButtonElement>("send"), status = $("upload-status");
const chosen = () => {
  const n = input.files?.length ?? 0;
  $("chosen").textContent = !n ? "Choose files or drop them here" : n === 1 ? (input.files?.[0].name ?? "") : `${n} files`;
  sendButton.disabled = !n;
};
function askUpload(): void {
  $<HTMLInputElement>("upload-folder").value = view.startsWith("/") ? view.slice(1) : "";
  status.textContent = "";
  upload.showModal();
}
for (const b of document.querySelectorAll("[data-upload]")) b.addEventListener("click", askUpload);
input.addEventListener("change", chosen);
addEventListener("dragover", (e) => {
  if (!e.dataTransfer?.types.includes("Files")) return;
  e.preventDefault();
  if (!document.querySelector("dialog[open]")) askUpload();
  drop.classList.add("over");
});
addEventListener("dragleave", (e) => { if (!e.relatedTarget) drop.classList.remove("over"); });
addEventListener("drop", (e) => {
  if (!e.dataTransfer?.files.length) return;
  e.preventDefault();
  drop.classList.remove("over");
  if (upload.open) { input.files = e.dataTransfer.files; chosen(); }
});
upload.querySelector("form")?.addEventListener("submit", (e) => {
  e.preventDefault();
  void (async () => {
    const all = [...(input.files ?? [])], folder = $<HTMLInputElement>("upload-folder").value.trim();
    sendButton.disabled = true;
    try {
      for (const [i, file] of all.entries()) {
        status.textContent = `Uploading ${i + 1} of ${all.length}`;
        await send(`/api/files?${new URLSearchParams({ name: file.name, folder })}`, { method: "PUT", body: file }).catch((err: Error) => { throw new Error(`${file.name}: ${err.message}`); });
      }
      input.value = "";
      chosen();
      upload.close();
      await reload();
    } catch (err) {
      status.textContent = (err as Error).message;
      sendButton.disabled = false;
    }
  })();
});

// ── Putting it together ──────────────────────────────────────────────────────
let polling = false;
async function followEdits(): Promise<void> {
  if (polling) return;
  polling = true;
  while (data.items.some((i) => i.making !== undefined) && !editing && !document.hidden) {
    await pause(MAKING_POLL_MS);
    if (!editing) await reload().catch(() => undefined);
  }
  polling = false;
}
function render(): void {
  renderNav();
  for (const id of [...picked]) if (!itemOf(id)) picked.delete(id);
  renderItems();
  renderBar();
  renderViewer();
  void followEdits();
}
$("search-box").prepend(arrow("M4 11a7 7 0 1 0 14 0 7 7 0 1 0-14 0m17 10-4.3-4.3"));
$("search").addEventListener("input", (e) => { query = (e.target as HTMLInputElement).value; picked.clear(); renderItems(); renderBar(); });
const up = () => arrow("M12 3v12M17 8l-5-5-5 5M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"), leave = () => arrow("m16 17 5-5-5-5M21 12H9M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4");
for (const b of document.querySelectorAll("[data-upload]")) b.prepend(up());
drop.prepend(up());
$("logout").prepend(leave());
$("logout-small").append(leave());
for (const id of ["mover", "upload"]) $(id).querySelector("header")?.append(button("Close", () => $<HTMLDialogElement>(id).close(), { icon: "close", iconOnly: true, className: "flat" }));
$("empty-act").addEventListener("click", () => {
  if (!data.items.some((i) => !i.deleted)) return askUpload();
  query = $<HTMLInputElement>("search").value = "";
  goTo("All");
});
phone.addEventListener("change", render);
// Something may have been made in Claude meanwhile.
document.addEventListener("visibilitychange", () => { if (!document.hidden && !editing) void reload().catch(() => undefined); });

if (history.state) history.replaceState(null, "");
const wanted = new URLSearchParams(location.search).get("open");
if (location.search) history.replaceState(null, "", "/");
render();
if (wanted) {
  const item = data.items.find((i) => i.versions.some((v) => v.path === wanted));
  if (item?.deleted) goTo("Deleted");
  if (item) openViewer(item.id); else say("That file is no longer here");
}
