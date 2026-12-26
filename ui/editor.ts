/**
 * The image editor, in Claude and on the library page: paint an area or sketch on the image, say what
 * to change, and press Apply. Each result is saved as the next version, so nothing is lost by closing.
 */
import type { CardJob, CardVersion } from "../src/tools/card.js";
import { button, el, icon, pause, press, setSource, versionName } from "./dom.js";
import { finished, MAX_POLL_FAILURES, readJobs, showVersion, textOf, type Host } from "./shared.js";
import { VersionList } from "./versions.js";

type Size = "1K" | "2K" | "4K";
type Tool = "area" | "sketch";
interface Stroke { tool: Tool; width: number; points: [number, number][] } // all as shares of the image's width and height

const POLL_MS = 2_000;
// Google's limits for a hard mask's base image. Anything else goes as a red-marked copy instead.
const MASK_MIN_SIDE = 512, MASK_MAX_SIDE = 2048, MASK_MAX_RATIO = 8;
const MARKED_MAX_SIDE = 1536;
const RED = "#ff2d2d";
const TABS = ["Draw", "Shape", "Size", "Background"];

function strokePath(g: CanvasRenderingContext2D, s: Stroke, w: number, h: number): void {
  g.lineCap = g.lineJoin = "round";
  g.lineWidth = s.width * w;
  g.beginPath();
  s.points.forEach(([x, y], i) => (i ? g.lineTo(x * w, y * h) : g.moveTo(x * w, y * h)));
  if (s.points.length === 1) g.lineTo(s.points[0][0] * w + 0.01, s.points[0][1] * h);
  g.stroke();
}

function canvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = el("canvas");
  c.width = Math.round(w);
  c.height = Math.round(h);
  return [c, c.getContext("2d") as CanvasRenderingContext2D];
}

/** Areas are drawn on their own layer first, so crossing strokes don't get darker. */
function drawMarks(g: CanvasRenderingContext2D, strokes: Stroke[], w: number, h: number): void {
  const areas = strokes.filter((s) => s.tool === "area");
  if (areas.length) {
    const [layer, lg] = canvas(w, h);
    lg.strokeStyle = RED;
    areas.forEach((s) => strokePath(lg, s, w, h));
    g.globalAlpha = 0.45;
    g.drawImage(layer, 0, 0);
    g.globalAlpha = 1;
  }
  g.strokeStyle = RED;
  strokes.filter((s) => s.tool === "sketch").forEach((s) => strokePath(g, s, w, h));
}

function markup(image: ImageBitmap, strokes: Stroke[], shapeChanges: boolean): { mask?: string; marked?: string } {
  if (!strokes.length) return {};
  const { width: w, height: h } = image;
  const [short, long] = [Math.min(w, h), Math.max(w, h)];
  const maskable = short >= MASK_MIN_SIDE && long <= MASK_MAX_SIDE && long / short <= MASK_MAX_RATIO;
  if (maskable && !shapeChanges && strokes.every((s) => s.tool === "area")) {
    const [c, g] = canvas(w, h);
    g.fillRect(0, 0, w, h);
    g.strokeStyle = "#fff";
    strokes.forEach((s) => strokePath(g, s, w, h));
    return { mask: c.toDataURL("image/png").split(",")[1] };
  }
  const scale = Math.min(1, MARKED_MAX_SIDE / long);
  const [c, g] = canvas(w * scale, h * scale);
  g.fillStyle = "#fff";
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(image, 0, 0, c.width, c.height);
  drawMarks(g, strokes, c.width, c.height);
  return { marked: c.toDataURL("image/jpeg", 0.88).split(",")[1] };
}

function hasTransparency(image: ImageBitmap): boolean {
  const [, g] = canvas(64, 64);
  g.drawImage(image, 0, 0, 64, 64);
  return g.getImageData(0, 0, 64, 64).data.some((v, i) => i % 4 === 3 && v < 16);
}

/** A row of choices, one of them pressed. */
class Segments {
  private buttons: HTMLButtonElement[];
  readonly element: HTMLElement;
  constructor(label: string, options: readonly string[], public value: string, private changed: () => void) {
    this.buttons = options.map((o) => {
      const b = el("button", "", o);
      b.type = "button";
      b.addEventListener("click", () => { this.value = o; this.changed(); });
      return b;
    });
    this.element = el("div", "segments", ...this.buttons);
    this.element.setAttribute("role", "group");
    this.element.setAttribute("aria-label", label);
  }
  refresh(disabled = false): void {
    for (const b of this.buttons) { press(b, b.textContent === this.value); b.disabled = disabled; }
  }
}

export interface Editor { element: HTMLElement; destroy(): void }

/** `job` must have a picture. `close` is called by the button; the owner of the page then takes the editor away. */
export function openEditor(host: Host, job: CardJob, opts: { title: string; close: () => void; done?: string }): Editor {
  const setup = job.editor;
  if (!setup || !job.picture) throw new Error("This image can't be edited.");
  let picture = job.picture, strokes: Stroke[] = [], tool: Tool = "area", tab = TABS[0];
  let image: ImageBitmap | undefined, original: ImageBitmap | undefined, seeThrough = false, comparing = false;
  let busy: string | undefined; // the request being made
  let turn = 0, loading = false, gone = false;
  const bitmap = async (v: CardVersion, small = false) => createImageBitmap(await host.load(job.job_id, v, small));

  const [board] = canvas(1, 1);
  board.setAttribute("role", "img");
  const tag = el("span", "tag", "Original"), note = el("p", "note");
  const stage = el("div", "stage", board, note, tag);
  const status = el("span", "status");
  status.setAttribute("role", "status");
  const label = el("strong", "phone");
  const list = new VersionList<CardVersion & { key: string }>(
    (img, v) => void host.load(job.job_id, v, true).then((blob) => setSource(img, blob), () => undefined),
    (i) => void pick(i),
  );

  const tabs = new Segments("Tools", TABS, tab, () => { tab = tabs.value; refresh(); });
  tabs.element.classList.add("tabs");
  const tools = { area: button("Paint area", () => setTool("area"), { icon: "area" }), sketch: button("Sketch", () => setTool("sketch"), { icon: "pencil" }) };
  const brush = el("input");
  Object.assign(brush, { type: "range", min: "2", max: "25", value: "8" });
  brush.setAttribute("aria-label", "Brush size");
  const undo = button("Undo", () => { strokes.pop(); refresh(); }, { icon: "undo", className: "flat" });
  const compare = button("Compare", () => undefined, { icon: "eye", className: "compare wide" });
  compare.title = "Hold to see the original";
  const draw = el("div", "group draw", tools.area, tools.sketch, brush, undo, compare);

  const text = el("textarea");
  text.maxLength = 4000;
  text.enterKeyHint = "done";
  text.setAttribute("aria-label", "What to change");
  text.addEventListener("input", () => refresh());
  text.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    if (matchMedia("(pointer: coarse)").matches) text.blur(); // on a phone, Enter only puts the keyboard away
    else void run();
  });
  const apply = button("Apply", () => void run(), { className: "solid" });
  const problem = el("p", "bad");
  problem.setAttribute("role", "alert");
  const ask = el("div", "ask", problem, text, apply);

  const shape = new Segments("Shape", ["Same", ...setup.shapes], "Same", () => refresh());
  const size = new Segments("Size", Object.keys(setup.prices), "1K", () => refresh());
  const cut = el("input");
  cut.type = "checkbox";
  cut.addEventListener("change", () => refresh());
  const cutBox = el("label", "tick cut", cut, "Remove background");
  const options = el("div", "options",
    el("div", "group shape", el("span", "quiet wide", "Shape"), shape.element), el("div", "group size", el("span", "quiet wide", "Size"), size.element), cutBox);

  const work = el("div", "work", el("div", "head", el("h2", "wide", "Versions"), label, status), stage, list.element, tabs.element, draw, options, ask);
  const title = el("h1", "", opts.title);
  const view = el("section", "editor", el("header", "", title, opts.done ? button(opts.done, opts.close) : button("Close the editor", opts.close, { icon: "close", iconOnly: true, className: "flat" })), work);
  view.setAttribute("aria-label", "Image editor");

  const phone = matchMedia("(max-width: 720px)");
  phone.addEventListener("change", refresh);

  function setTool(next: Tool): void {
    tool = next;
    refresh();
  }

  function paint(): void {
    const from = comparing && original ? original : image;
    board.hidden = !from;
    if (!from) return;
    const ratio = window.devicePixelRatio || 1;
    const fit = Math.min(stage.clientWidth / from.width, stage.clientHeight / from.height);
    const w = Math.max(1, from.width * fit), h = Math.max(1, from.height * fit);
    board.style.width = `${w}px`;
    board.style.height = `${h}px`;
    if (board.width !== Math.round(w * ratio) || board.height !== Math.round(h * ratio)) {
      board.width = Math.round(w * ratio);
      board.height = Math.round(h * ratio);
    }
    const g = board.getContext("2d") as CanvasRenderingContext2D;
    g.clearRect(0, 0, board.width, board.height);
    g.imageSmoothingQuality = "high";
    g.drawImage(from, 0, 0, board.width, board.height);
    if (!comparing) drawMarks(g, strokes, board.width, board.height);
  }

  function refresh(): void {
    const ready = busy === undefined && !!image && !loading;
    work.dataset.tab = tab;
    list.element.classList.toggle("strip", phone.matches);
    tabs.refresh();
    for (const [name, b] of Object.entries(tools)) { press(b, name === tool); b.disabled = !ready; }
    for (const input of [brush, text, cut]) input.disabled = !ready;
    shape.refresh(!ready);
    size.refresh(!ready);
    undo.hidden = !strokes.length;
    undo.disabled = !ready;
    compare.hidden = picture.shown === 0;
    cutBox.hidden = seeThrough;
    tag.hidden = !comparing;
    text.placeholder = strokes.length ? "Change in the marked area" : "What should change?";
    (apply.firstChild as Element).textContent = `Apply ${setup?.prices[size.value as Size] ?? ""}`;
    apply.disabled = !ready || !(text.value.trim() || (!strokes.length && (shape.value !== "Same" || cut.checked)));
    stage.classList.toggle("busy", busy !== undefined);
    status.classList.toggle("busy", busy !== undefined);
    status.replaceChildren(...(busy !== undefined ? [`Making ${versionName(picture.versions.length).toLowerCase()}`] : [icon("check"), "Saved"]));
    label.textContent = versionName(picture.shown);
    list.update(picture.versions.map((v) => ({ ...v, key: v.filePath })), picture.shown, busy, busy !== undefined);
    paint();
  }

  /** Draw the shown version. The one before it stays visible until it is there. */
  async function show(): Promise<void> {
    const mine = ++turn, version = picture.versions[picture.shown];
    loading = true;
    strokes = [];
    refresh();
    try {
      if (!image) void bitmap(version, true).then((small) => { if (loading && mine === turn && !gone) { image = small; paint(); } }, () => undefined);
      const full = await bitmap(version);
      if (mine !== turn || gone) return;
      image = full;
      if (!picture.shown) original = full;
      board.setAttribute("aria-label", `${opts.title}, ${versionName(picture.shown).toLowerCase()}`);
      const long = Math.max(full.width, full.height);
      size.value = long > 3000 ? "4K" : long > 1500 ? "2K" : "1K";
      shape.value = "Same";
      cut.checked = false;
      seeThrough = hasTransparency(full);
      note.textContent = "";
    } catch {
      if (mine !== turn) return;
      image = undefined;
      note.textContent = "The image could not be loaded.";
    }
    loading = false;
    refresh();
  }

  async function pick(index: number): Promise<void> {
    if (index === picture.shown || busy !== undefined) return;
    const before = picture.shown;
    picture = { ...picture, shown: index };
    problem.textContent = "";
    const shown = show();
    try {
      await showVersion(host, job.job_id, picture.versions[index]);
      await shown;
    } catch {
      problem.textContent = "Couldn't switch the version.";
      picture = { ...picture, shown: before };
      void show();
    }
  }

  async function run(): Promise<void> {
    if (!image || apply.disabled) return;
    const words = text.value.trim();
    const args = {
      job_id: job.job_id, index: 0, path: picture.versions[picture.shown].filePath, resolution: size.value,
      ...(words ? { instruction: words } : {}),
      ...(shape.value === "Same" ? {} : { aspect_ratio: shape.value }),
      ...(cut.checked ? { transparent: true, remove_background: true } : seeThrough ? { transparent: true } : {}),
      ...markup(image, strokes, shape.value !== "Same"),
    };
    busy = words || [cut.checked && "Remove the background", shape.value !== "Same" && `Reshape to ${shape.value}`].filter(Boolean).join(", ");
    problem.textContent = "";
    refresh();
    try {
      const r = await host.call("media_card_edit", args);
      if (r.isError) throw new Error(textOf(r).replace(/^Error: /, ""));
      await follow((JSON.parse(textOf(r)) as { job_id: string }).job_id);
      text.value = "";
    } catch (e) {
      // The marks and the text stay, so the user can adjust and try again.
      problem.textContent = e instanceof Error ? e.message : "The edit didn't go through.";
    }
    busy = undefined;
    if (!gone) refresh();
  }

  /** Wait for an edit, then show it. */
  async function follow(editId: string): Promise<void> {
    for (let failures = 0; !gone;) {
      let now: CardJob | undefined, edit: CardJob | undefined;
      try {
        const jobs = await readJobs(host, [job.job_id, editId]);
        now = jobs.find((j) => j.job_id === job.job_id);
        edit = jobs.find((j) => j.job_id === editId);
        failures = 0;
      } catch {
        if (++failures >= MAX_POLL_FAILURES) throw new Error("Can't reach the media server. If the edit finishes, it is still saved.");
      }
      if (gone) return;
      if (edit && finished(edit)) {
        if (edit.error) throw new Error(edit.error);
        if (!now?.picture) throw new Error("The image has been moved or deleted.");
        picture = now.picture;
        busy = undefined;
        host.told?.(picture.versions[picture.shown]);
        await show();
        return;
      }
      await pause(POLL_MS);
    }
  }

  let stroke: Stroke | undefined;
  const at = (e: PointerEvent): [number, number] => {
    const r = board.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
  };
  board.addEventListener("pointerdown", (e) => {
    if (!image || busy !== undefined || loading || comparing || e.button || stroke) return;
    e.preventDefault();
    board.setPointerCapture(e.pointerId);
    // A sketch line is a quarter of the area brush, so one slider suits both.
    stroke = { tool, width: Number(brush.value) / (tool === "area" ? 100 : 400), points: [at(e)] };
    strokes.push(stroke);
    refresh();
  });
  board.addEventListener("pointermove", (e) => {
    if (!stroke) return;
    stroke.points.push(at(e));
    paint();
  });
  for (const end of ["pointerup", "pointercancel"]) board.addEventListener(end, () => { stroke = undefined; });

  const hold = async (on: boolean) => {
    if (on === comparing) return;
    comparing = on;
    if (on && !original) original = await bitmap(picture.versions[0]).catch(() => undefined);
    tag.hidden = !comparing || !original;
    paint();
  };
  compare.addEventListener("pointerdown", (e) => { if (!e.button) { compare.setPointerCapture(e.pointerId); void hold(true); } });
  for (const end of ["pointerup", "pointercancel", "blur", "keyup"]) compare.addEventListener(end, () => void hold(false));
  compare.addEventListener("keydown", (e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); void hold(true); } });

  const watch = new ResizeObserver(paint);
  watch.observe(stage);
  void show();
  const { making } = picture;
  if (making) { // started before the editor was closed
    busy = making.note;
    refresh();
    follow(making.job_id).catch((e: Error) => { problem.textContent = e.message; }).finally(() => { busy = undefined; if (!gone) refresh(); });
  }
  return { element: view, destroy() { gone = true; watch.disconnect(); phone.removeEventListener("change", refresh); view.remove(); } };
}
