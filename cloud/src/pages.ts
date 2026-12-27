/**
 * The pages people see: signing in, approving a connection, and the library.
 * They wear the look of the owner's own tools: near-black on white, hairlines, one blue, Geist.
 */
import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
import libraryHtml from "../../dist/ui/library.html";
import type { LibraryData } from "../../ui/library-data.js";

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const CSS = `
@font-face { font-family: Geist; font-weight: 400; font-display: swap; src: url(/fonts/geist-400.woff2) format("woff2"); }
@font-face { font-family: Geist; font-weight: 500; font-display: swap; src: url(/fonts/geist-500.woff2) format("woff2"); }
@font-face { font-family: Geist; font-weight: 600; font-display: swap; src: url(/fonts/geist-600.woff2) format("woff2"); }
:root {
  color-scheme: light dark;
  --ground: light-dark(#fafafa, #0a0a0b); --surface: light-dark(#fff, #141416); --fill: light-dark(#f1f1f3, #212125);
  --hairline: light-dark(#e8e8ea, #27272b); --line: light-dark(#d2d2d7, #3a3a41);
  --ink: light-dark(#111113, #f4f4f5); --ink-2: light-dark(#63636b, #a1a1aa); --on-ink: light-dark(#fff, #111113);
  --blue: light-dark(#1d4fd7, #86a8ff); --blue-soft: light-dark(#edf2ff, #17213d);
  --bad: light-dark(#bf251d, #ff8a82); --warn: light-dark(#8a5200, #f0b54d); --warn-fill: light-dark(#fff4de, #2b200c);
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--ground); color: var(--ink); font: 400 14px/20px Geist, system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
h1 { margin: 0; font-size: 28px; line-height: 34px; font-weight: 600; letter-spacing: -0.9px; }
h2 { margin: 0; font-size: 16px; line-height: 24px; font-weight: 600; letter-spacing: -0.2px; }
p { margin: 0; } strong { font-weight: 600; }
a { color: inherit; text-decoration: none; }
button, input { font: inherit; color: inherit; margin: 0; }
svg { width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
[hidden] { display: none !important; }
.quiet { color: var(--ink-2); font-size: 13px; line-height: 18px; }
.button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 36px; padding: 0 14px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); font-weight: 500; white-space: nowrap; cursor: pointer; }
.button:hover { background: var(--fill); }
.button.solid { background: var(--ink); border-color: var(--ink); color: var(--on-ink); }
.button.solid:hover { opacity: 0.88; }
.button.flat { border-color: transparent; background: none; color: var(--ink-2); padding: 0 10px; }
.button.flat:hover { background: var(--fill); color: var(--ink); }
.button.bad { color: var(--bad); }
.button:disabled { opacity: 0.5; cursor: default; }

.door { min-height: 100dvh; display: grid; place-items: center; padding: 24px 16px; }
.door > div { width: 100%; max-width: 380px; padding: 24px; display: grid; gap: 20px; background: var(--surface); border: 1px solid var(--hairline); border-radius: 12px; }
.door .mark { width: 44px; height: 44px; display: grid; place-items: center; border-radius: 8px; background: var(--fill); }
.door .mark svg { width: 22px; height: 22px; }
.door .words { display: grid; gap: 6px; }
.door .button { height: 44px; width: 100%; }
.door form { display: grid; gap: 8px; }
.facts { margin: 0; border-top: 1px solid var(--hairline); }
.facts div { display: flex; justify-content: space-between; gap: 16px; padding: 11px 0; border-bottom: 1px solid var(--hairline); }
.facts dt { color: var(--ink-2); } .facts dd { margin: 0; font-weight: 500; text-align: right; overflow-wrap: anywhere; }
.warning { padding: 10px 12px; border-radius: 8px; background: var(--warn-fill); color: var(--warn); }

`;

const MARK = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/></svg>';

function respond(html: string, nonce: string, opts: { status?: number; headers?: Headers } = {}): Response {
  const headers = opts.headers ?? new Headers();
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("referrer-policy", "same-origin");
  headers.set("x-content-type-options", "nosniff");
  // No form-action: browsers apply it to the redirects after Allow too, which would block the way back to Claude.
  headers.set("content-security-policy", `default-src 'none'; img-src 'self' blob: data:; media-src 'self'; font-src 'self'; connect-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`);
  return new Response(html, { status: opts.status, headers });
}

/** A single card in the middle of the page. */
function door(title: string, body: string, opts?: { status?: number; headers?: Headers }): Response {
  const nonce = crypto.randomUUID();
  return respond(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title><style nonce="${nonce}">${CSS}</style></head>
<body><main class="door"><div><span class="mark">${MARK}</span>${body}</div></main></body></html>`, nonce, opts);
}

export const messagePage = (title: string, text: string, status = 400): Response =>
  door(title, `<div class="words"><h2>${escape(title)}</h2><p class="quiet">${escape(text)}</p></div><a class="button" href="/">Go to Media</a>`, { status });

export const signInPage = (): Response =>
  door("Media", `<div class="words"><h1>Media</h1><p class="quiet">Images, video and audio made with Claude</p></div><a class="button solid" href="/login">Sign in with Google</a>`);

export function consentPage(app: ConsentDescription, handle: string, headers: Headers): Response {
  return door(`Connect ${app.clientName}`, `<div class="words"><h2>Connect ${escape(app.clientName)} to Media?</h2>
<p class="quiet">It can make media on your Gemini key, up to your daily cap, and see your files.</p></div>
<dl class="facts"><div><dt>Published by</dt><dd>${app.clientDomain ? escape(app.clientDomain) : "Not verified"}</dd></div><div><dt>Access goes to</dt><dd>${escape(app.redirectHost)}</dd></div></dl>
${app.redirectIsLoopback ? `<p class="warning">That is an app on your own computer. Continue only if you just started this from it.</p>` : ""}
<form method="post"><input type="hidden" name="handle" value="${escape(handle)}">
<button class="button solid" name="decision" value="approve">Allow and sign in with Google</button><button class="button flat" name="decision" value="deny">Don't allow</button></form>`, { headers });
}

/** The library (ui/library.*), with its data in the page, so it doesn't start empty. */
export function libraryPage(data: LibraryData): Response {
  const nonce = crypto.randomUUID();
  const json = JSON.stringify(data).replaceAll("<", "\\u003c");
  return respond(libraryHtml.replaceAll("__NONCE__", nonce).replace("__DATA__", () => json), nonce);
}
