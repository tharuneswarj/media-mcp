/** The list of a picture's versions, newest first, used beside the picture in all three places. */
import { el, press, versionName, versionNote } from "./dom.js";

export interface ListedVersion { key: string; note: string; from?: number }

export class VersionList<V extends ListedVersion> {
  readonly element = el("div", "versions");
  private rows = new Map<string, HTMLButtonElement>();
  private next = el("div", "version making", el("span", "thumb pulse"), el("span", "words", el("strong"), el("span", "quiet")));

  constructor(private thumbnail: (img: HTMLImageElement, version: V) => void, private pick: (index: number) => void) {
    this.element.setAttribute("role", "group");
    this.element.setAttribute("aria-label", "Versions");
  }

  update(versions: V[], shown: number, making?: string, disabled = false): void {
    const current = new Map<string, HTMLButtonElement>();
    versions.forEach((v, i) => {
      let row = this.rows.get(v.key);
      if (!row) {
        const img = el("img", "thumb");
        img.alt = "";
        this.thumbnail(img, v);
        row = el("button", "version", img, el("span", "words", el("strong"), el("span", "quiet")));
        row.type = "button";
        row.addEventListener("click", () => this.pick(Number((row as HTMLElement).dataset.index)));
      }
      row.dataset.index = String(i);
      row.setAttribute("aria-label", versionName(i));
      const [name, note] = row.querySelectorAll(".words > *");
      name.textContent = versionName(i);
      note.textContent = versionNote(v, i);
      press(row, i === shown);
      row.disabled = disabled;
      current.set(v.key, row);
    });
    this.rows = current;
    const [name, note] = this.next.querySelectorAll(".words > *");
    name.textContent = versionName(versions.length);
    note.textContent = making ?? "";
    const order: HTMLElement[] = [...(making === undefined ? [] : [this.next]), ...[...current.values()].reverse()];
    // Rows already in place stay put, so the keyboard's focus isn't lost.
    if (order.length !== this.element.children.length || order.some((n, i) => this.element.children[i] !== n)) this.element.replaceChildren(...order);
  }
}
