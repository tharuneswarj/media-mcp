/** Small DOM helpers and the icons, for the card, the editor and the library page. */
const ICONS = {
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
  area: '<path d="m9.1 11.9 8.7-8.7a2.1 2.1 0 0 1 3 3l-8.7 8.7"/><path d="M7.1 14.9c-1.7 0-3 1.4-3 3 0 1.4-2.1 1.5-1.6 2 1.1 1.1 2.5 2.1 4.1 2.1 2.2 0 4-1.8 4-4a3 3 0 0 0-3.5-3.1Z"/>',
  pencil: '<path d="M17 3a2.8 2.8 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/>',
  undo: '<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-15-6.7L3 13"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  open: '<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  stack: '<path d="m12 3 9 5-9 5-9-5Z"/><path d="m3 13 9 5 9-5"/>',
  heart: '<path d="M19 14c1.5-1.5 3-3.2 3-5.5A5.5 5.5 0 0 0 12 5a5.5 5.5 0 0 0-10 3.5c0 2.3 1.5 4 3 5.5l7 7Z"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
  video: '<rect x="2" y="6" width="14" height="12" rx="2"/><path d="m16 11 6-4v10l-6-4"/>',
  audio: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  play: '<path d="M7 4v16l13-8z" fill="currentColor"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  trash: '<path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  restore: '<path d="M3 7v6h6"/><path d="M5.5 17.5A9 9 0 1 0 6 6.3L3 9"/>',
};
export type IconName = keyof typeof ICONS;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter((c) => c !== ""));
  return node;
}

export function icon(name: IconName): Node {
  const t = document.createElement("template");
  t.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;
  return t.content.firstChild as Node;
}

export function button(label: string, onClick: () => void, opts: { icon?: IconName; className?: string; iconOnly?: boolean } = {}): HTMLButtonElement {
  const b = el("button", `button ${opts.className ?? ""}`.trim(), ...(opts.icon ? [icon(opts.icon)] : []), ...(opts.iconOnly ? [] : [el("span", "", label)]));
  if (opts.iconOnly) { b.setAttribute("aria-label", label); b.classList.add("round"); }
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

export const press = (b: Element, on: boolean) => b.setAttribute("aria-pressed", String(on));
export const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const versionName = (i: number) => (i ? `Version ${i + 1}` : "Original");
/** What a version's request says in a list. */
export const versionNote = (v: { note: string; from?: number }, i: number) =>
  (i ? `${v.note || "Edited"}${v.from === undefined ? "" : ` (from ${versionName(v.from).toLowerCase()})`}` : "As it was made");

const asDataUrl = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

/** Some hosts allow only data: in the card, others only blob:. Try the lighter one first. */
export function setSource(media: HTMLImageElement | HTMLMediaElement, blob: Blob, failed: () => void = () => {}): void {
  const url = URL.createObjectURL(blob);
  media.onerror = () => {
    media.onerror = failed;
    asDataUrl(blob).then((data) => { media.src = data; }, failed);
  };
  media.src = url;
}
