// Runs the Worker locally with real D1, R2, KV and Workflows, against fake Gemini and Google servers.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "../../node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "../../node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js";
import { PNG, VIDEO, startFakes } from "./fakes.mjs";

const PORT = 8790, FAKES = 8791, BASE = `http://localhost:${PORT}`, CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const dir = mkdtempSync(join(tmpdir(), "media-mcp-cloud-"));
const store = ["--persist-to", join(dir, "state")];
const fakes = await startFakes(FAKES);
writeFileSync(join(dir, "env"), [
  "GEMINI_API_KEY=test", "GOOGLE_CLIENT_ID=id", "GOOGLE_CLIENT_SECRET=secret", "ALLOWED_GOOGLE_EMAIL=Owner@example.com", `SIGNING_KEY=${"k".repeat(40)}`, "DAILY_CAP_USD=2.5", "RETRY_MAX_ATTEMPTS=3",
  `GEMINI_BASE_URL=http://127.0.0.1:${FAKES}`, `GOOGLE_AUTH_URL=http://127.0.0.1:${FAKES}/google/auth`, `GOOGLE_TOKEN_URL=http://127.0.0.1:${FAKES}/google/token`,
].join("\n"));
const wranglerEnv = { ...process.env, WRANGLER_HIDE_BANNER: "true", WRANGLER_SEND_METRICS: "false", CI: "1" };
execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "DB", "--local", ...store], { env: wranglerEnv, stdio: "pipe" });
let log = "", worker;
async function startWorker() {
  worker = spawn("npx", ["wrangler", "dev", "--port", String(PORT), "--env-file", join(dir, "env"), ...store], { env: wranglerEnv, detached: true });
  for (const s of [worker.stdout, worker.stderr]) s.on("data", (d) => { log += d; });
  for (let i = 0; !(await fetch(BASE).then((r) => r.ok, () => false)); i++) {
    if (i > 60) throw new Error(`The Worker did not start:\n${log}`);
    await wait(1000);
  }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log(`✓ ${name}`); } catch (err) { failures++; console.log(`✗ ${name}\n  ${err.stack}`); }
}

/** A browser as far as sign-in is concerned: keeps cookies, doesn't follow redirects. */
function browser() {
  const jar = new Map();
  const go = async (url, init = {}) => {
    const res = await fetch(new URL(url, BASE), { redirect: "manual", ...init, headers: { ...init.headers, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } });
    for (const c of res.headers.getSetCookie()) { const [, k, v] = /^([^=]+)=([^;]*)/.exec(c); if (v) jar.set(k, v); else jar.delete(k); }
    return res;
  };
  return Object.assign(go, { jar });
}
const post = (url, body) => fetch(BASE + url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const register = (redirect) => post("/register", { client_name: "Claude", redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }).then((r) => r.json());

/** Everything claude.ai does to connect. Returns the token response, or the page that stopped it. */
async function connect(redirect = CLAUDE, decision = "approve") {
  const client = await register(redirect), verifier = randomBytes(32).toString("base64url"), go = browser();
  const query = new URLSearchParams({
    response_type: "code", client_id: client.client_id, redirect_uri: redirect, state: "st", scope: "media offline_access", resource: `${BASE}/mcp`,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  });
  const page = await go(`/authorize?${query}`), html = await page.text();
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
  if (!handle) return { page, html };
  const approved = await go("/authorize", { method: "POST", headers: { origin: BASE }, body: new URLSearchParams({ handle, decision }) });
  const google = new URL(approved.headers.get("location"));
  if (!google.pathname.startsWith("/google/auth")) return { denied: google };
  const back = await go(`/callback?${new URLSearchParams({ code: "c", state: google.searchParams.get("state") })}`);
  if (back.status !== 302) return { page: back, html: await back.text() };
  const done = new URL(back.headers.get("location"));
  assert.equal(done.origin + done.pathname, redirect);
  const token = await fetch(`${BASE}/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: done.searchParams.get("code"), redirect_uri: redirect, client_id: client.client_id, code_verifier: verifier, resource: `${BASE}/mcp` }) });
  return { client, token: await token.json() };
}

try {
  await startWorker();

  let token;
  await check("without a token, /mcp points to the sign-in", async () => {
    const res = await post("/mcp", {});
    assert.equal(res.status, 401);
    const meta = await fetch(/resource_metadata="([^"]+)"/.exec(res.headers.get("www-authenticate"))[1]).then((r) => r.json());
    assert.equal(meta.resource, `${BASE}/mcp`);
    const server = await fetch(`${BASE}/.well-known/oauth-authorization-server`).then((r) => r.json());
    assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
  });
  await check("the owner can connect, and refresh", async () => {
    const { client, token: t } = await connect();
    assert.ok(t.access_token && t.refresh_token, JSON.stringify(t));
    token = t.access_token;
    const again = await fetch(`${BASE}/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: client.client_id }) }).then((r) => r.json());
    assert.ok(again.access_token);
    token = again.access_token;
  });
  await check("Claude Code on the owner's computer can connect", async () => assert.ok((await connect("http://localhost:4545/callback")).token.access_token));
  await check("another or unverified Google account is refused, for Claude and for the library", async () => {
    fakes.state.claims = { email_verified: false };
    assert.equal((await connect()).page.status, 403);
    fakes.state.claims = { aud: "another-app" };
    assert.equal((await connect()).page.status, 403);
    fakes.state.claims = {};
    fakes.state.email = "stranger@example.com";
    const { page } = await connect();
    assert.equal(page.status, 403);
    const go = browser(), state = new URL((await go("/login")).headers.get("location")).searchParams.get("state");
    assert.equal((await go(`/callback?code=c&state=${state}`)).status, 403);
    fakes.state.email = "owner@example.com";
  });
  await check("an app that isn't Claude is refused", async () => {
    for (const uri of ["https://evil.example/cb", "https://claude.ai.evil.example/api/mcp/auth_callback", "https://claude.ai/other"]) {
      assert.equal((await register(uri)).error, "invalid_redirect_uri");
    }
  });
  await check("choosing Don't allow goes back without a code", async () => {
    const { denied } = await connect(CLAUDE, "deny");
    assert.equal(denied.searchParams.get("error"), "access_denied");
  });
  await check("a wrong token is refused", async () => {
    assert.equal((await fetch(`${BASE}/mcp`, { method: "POST", headers: { authorization: "Bearer a:b:c" } })).status, 401);
  });

  const mcp = new Client({ name: "test", version: "1" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const call = async (name, args = {}) => {
    const res = await mcp.callTool({ name, arguments: args }, undefined, { timeout: 90_000 });
    let data; try { data = JSON.parse(res.content[0].text); } catch { /* an error message */ }
    return { ...res, data, text: res.content[0].text };
  };
  const finished = async (id, seconds = 100) => {
    for (let i = 0; i < seconds; i++) {
      const { data } = await call("media_get_job", { job_id: id }), job = data.job ?? data;
      if (["complete", "failed"].includes(job.state ?? job.status)) return data;
      await wait(1000);
    }
    throw new Error(`${id} did not finish`);
  };

  let first;
  await check("all tools and the card are served", async () => {
    assert.equal((await mcp.listTools()).tools.length, 23);
    assert.match(mcp.getInstructions(), /uploads it at http/);
    const { resources } = await mcp.listResources();
    assert.match((await mcp.readResource({ uri: resources[0].uri })).contents[0].text, /<html/i);
  });
  await check("an image is made once, stored, and its link works", async () => {
    const before = fakes.state.paid.length;
    const res = await call("media_generate_image", { prompt: "a lamp", prefix: "lamp" });
    assert.equal(res.data?.status, "complete", res.text);
    assert.equal(fakes.state.paid.length - before, 1);
    first = res.data;
    const file = await fetch(first.files[0].url);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), PNG);
    assert.equal(file.headers.get("x-content-type-options"), "nosniff");
    assert.equal((await fetch(first.files[0].url.replace("lamp", "lamb"))).status, 403);
    assert.equal((await fetch(first.files[0].url.replace(/e=\d+/, "e=9999999999"))).status, 403);
    assert.ok(res.content.some((c) => c.type === "image"));
  });
  await check("a refinement session continues", async () => {
    const start = await call("media_refine_image", { instruction: "warmer", image_path: first.files[0].filePath });
    assert.equal(start.data?.status, "complete", start.text);
    const next = await call("media_refine_image", { instruction: "cooler", session_id: start.data.session_id });
    assert.equal(next.data?.status, "complete", next.text);
    assert.match(fakes.state.paid.at(-1), /previous_interaction_id/);
  });
  await check("variants each pay once", async () => {
    const before = fakes.state.paid.length;
    const res = await call("media_generate_variants", { prompt: "four lamps", count: 3 });
    assert.ok(!res.isError, res.text);
    await wait(3000);
    assert.equal(fakes.state.paid.length - before, 3, res.text);
  });
  await check("a file link can be used as a path", async () => {
    const res = await call("media_edit_image", { prompt: "bluer", image_path: first.files[0].url });
    assert.equal(res.data?.status, "complete", res.text);
  });
  await check("the editor opens an image, and a large drawing gets through", async () => {
    const opened = await call("media_open_editor", { image_path: first.files[0].filePath });
    const id = opened.data?.job_id ?? opened.structuredContent?.job_id;
    assert.ok(id, opened.text);
    const edit = await call("media_card_edit", { job_id: id, index: 0, instruction: "add a cat", resolution: "1K", marked: PNG.toString("base64") + "A".repeat(1_500_000) });
    assert.ok(!edit.isError, edit.text);
    await finished(edit.data?.job_id ?? edit.structuredContent.job_id);
    assert.ok(fakes.state.paid.at(-1).length > 1_500_000);
  });
  await check("a refused request says why and isn't counted as spending", async () => {
    const before = (await call("media_status")).data;
    const res = await call("media_generate_image", { prompt: "REFUSE", });
    assert.match(res.text, /Not possible/);
    assert.deepEqual((await call("media_status")).data.spend?.todayUsd, before.spend?.todayUsd);
  });
  await check("a dropped connection is never paid for twice", async () => {
    const before = fakes.state.paid.length;
    const res = await call("media_refine_image", { instruction: "DROP", image_path: first.files[0].filePath });
    assert.ok(res.isError, res.text);
    assert.equal(fakes.state.paid.length - before, 1);
  });
  const batch = await call("media_batch_generate", { prompts: ["one", "two"] }); // checked further down, a minute later
  await check("a slow image is answered as pending and finishes later", async () => {
    const before = fakes.state.paid.length;
    const res = await call("media_generate_image", { prompt: "SLOW lamp" });
    assert.equal(res.data?.status, "pending", res.text);
    const job = await finished(res.data.job_id);
    assert.match(JSON.stringify(job), /images\//);
    assert.equal(fakes.state.paid.length - before, 1);
  });
  await check("a video is downloaded and stored", async () => {
    const res = await call("media_generate_video", { prompt: "a wave", duration_seconds: 4, resolution: "360p" });
    assert.ok(res.data?.job_id, res.text);
    const [path] = (await finished(res.data.job_id)).outputs;
    assert.match(path, /^videos\/.*\.mp4$/);
    assert.match((await call("media_list_media", { type: "video" })).text, /\.mp4/);
  });
  await check("music is stored", async () => {
    const res = await call("media_generate_music", { prompt: "calm" });
    assert.ok(!res.isError, res.text);
    await finished(res.data.job_id);
  });
  await check("a batch finishes by itself", async () => {
    assert.ok(batch.data?.job_id, batch.text);
    assert.match(JSON.stringify(await finished(batch.data.job_id)), /batch-02/);
  });

  await check("the library uploads, lists, deletes and logs out, for its owner only", async () => {
    const go = browser();
    assert.match(await (await go("/")).text(), /Sign in with Google/);
    assert.equal((await go("/api/files?name=a.png", { method: "PUT", headers: { origin: BASE }, body: PNG })).status, 401);
    const state = new URL((await go("/login")).headers.get("location")).searchParams.get("state");
    assert.equal((await fetch(`${BASE}/callback?code=c&state=${state}`)).status, 400, "another browser can't finish the sign-in");
    assert.equal((await go(`/callback?code=c&state=${state}`)).status, 302);
    const put = (query, body = PNG, origin = BASE) => go(`/api/files?${query}`, { method: "PUT", headers: { origin }, body });
    assert.equal((await put("name=a.png", PNG, "https://evil.example")).status, 403);
    assert.equal((await put("name=a.svg")).status, 415);
    assert.equal(await (await put("name=..%2F..%2Fmy photo.png")).text(), "uploads/my photo.png");
    assert.equal(await (await put("name=pose.png&folder=mascot")).text(), "uploads/mascot/pose.png");
    assert.equal(await (await put("name=clip.mp4", VIDEO)).text(), "uploads/clip.mp4");
    const items = async () => (await (await go("/api/library")).json()).items, find = async (path) => (await items()).find((i) => i.versions.some((v) => v.path === path));
    assert.match(await (await go("/")).text(), /uploads\/my photo\.png/, "the page comes with its data");
    assert.ok(await find("uploads/my photo.png"));
    assert.equal((await fetch(`${BASE}/api/library`)).status, 401);
    assert.equal((await go("/f/uploads/my%20photo.png")).status, 200, "the signed-in owner needs no link");
    assert.equal((await fetch(`${BASE}/f/uploads/my%20photo.png`)).status, 403);
    assert.equal((await go("/f/brands.json")).status, 404);
    const clip = await (await go("/api/link?path=uploads/clip.mp4")).text();
    const part = await fetch(clip, { headers: { range: "bytes=100-199" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), `bytes 100-199/${VIDEO.length}`);
    assert.equal((await part.arrayBuffer()).byteLength, 100);
    const refs = await call("media_generate_with_references", { prompt: "mascot waving", reference_folder: "mascot" });
    assert.equal(refs.data?.status, "complete", refs.text);
    const uploaded = await call("media_generate_image", { prompt: "cover from this clip", video_path: "uploads/clip.mp4" });
    assert.equal(uploaded.data?.status, "complete", uploaded.text);
    assert.equal(fakes.state.uploads, 1);
    const bad = await put("name=brands.json", "{oops");
    assert.equal(bad.status, 400);
    assert.match(await (await put("name=my photo.png")).text(), /^uploads\/my photo-\w{6}\.png$/, "a second file with the same name keeps both");
    const act = (method, body, origin = BASE) => go("/api/files", { method, headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await act("PATCH", { ids: ["uploads/clip.mp4"], folder: "x" }, "https://evil.example")).status, 403);
    assert.equal((await act("PATCH", { ids: [] })).status, 400);
    assert.equal((await act("PATCH", { ids: ["uploads/clip.mp4", first.files[0].filePath], folder: "Tests/one" })).status, 204);
    assert.equal((await find("uploads/clip.mp4")).folder, "Tests-one");

    // The first image was edited above: once as a session with two turns, once by Claude, once in the editor.
    const lamp = await find(first.files[0].filePath);
    assert.deepEqual(lamp.versions.map((v) => v.note), ["a lamp", "warmer", "cooler", "bluer", "add a cat"]);
    assert.deepEqual([lamp.folder, lamp.shown, lamp.versions[3].from], ["Tests-one", 4, 0]);
    const tool = (name, args) => go("/api/tool", { method: "POST", headers: { origin: BASE, "content-type": "application/json" }, body: JSON.stringify({ name, args }) });
    assert.equal((await tool("media_generate_image", { prompt: "x" })).status, 404, "the page can only use the editor's tools");
    assert.equal((await act("PATCH", { ids: [lamp.id], shown: lamp.versions[1].path, favourite: true })).status, 204);
    const opened = JSON.parse((await (await tool("media_open_editor", { image_path: lamp.versions[0].path })).json()).content[0].text).job_id;
    const picture = async () => (await (await tool("media_card_state", { job_ids: [opened] })).json()).structuredContent.jobs[0].picture;
    assert.equal((await picture()).shown, 1, "the editor opens on the version picked in the library");
    const started = JSON.parse((await (await tool("media_card_edit", { job_id: opened, index: 0, instruction: "BRIEF change", resolution: "1K" })).json()).content[0].text).job_id;
    assert.equal((await find(lamp.id)).making, "BRIEF change");
    await finished(started);
    const after = await find(lamp.id);
    assert.deepEqual([after.versions.length, after.shown, after.favourite, after.making], [6, 5, true, undefined]);
    assert.match((await tool("media_card_edit", { nonsense: 1 })).headers.get("content-type"), /json/);

    assert.equal((await act("PATCH", { ids: [lamp.id], deleted: true })).status, 204);
    assert.ok((await find(lamp.id)).deleted);
    assert.ok((await call("media_edit_image", { prompt: "x", image_path: lamp.versions[2].path })).isError, "Claude can't use a deleted file");
    assert.equal((await act("PATCH", { ids: [lamp.id], deleted: false })).status, 204);
    assert.equal((await find(lamp.id)).versions.length, 6, "restoring brings every version back");
    assert.match((await call("media_list_media", { output_dir: "Tests-one" })).text, /clip\.mp4/, "Claude can list a library folder");
    const saved = await call("media_generate_image", { prompt: "for a folder", output_dir: "Lamps" });
    assert.equal((await find(saved.data.files[0].filePath)).folder, "Lamps", "Claude can save into one");
    assert.equal((await fetch(first.files[0].url)).status, 200, "moving a file keeps its links");
    const thumbnail = await fetch(first.files[0].url.replace("/f/", "/t/"));
    assert.equal(thumbnail.headers.get("content-type"), "image/webp");
    assert.equal((await fetch(first.files[0].url.replace("/f/", "/t/").replace(/s=.{4}/, "s=AAAA"))).status, 403);
    assert.equal((await act("DELETE", { ids: ["uploads/my photo.png"] })).status, 204);
    assert.ok(await find("uploads/my photo.png"), "only what is in Deleted can be deleted for good");
    await act("PATCH", { ids: ["uploads/my photo.png"], deleted: true });
    assert.equal((await act("DELETE", { ids: ["uploads/my photo.png"] })).status, 204);
    assert.equal(await find("uploads/my photo.png"), undefined);
    assert.equal((await go("/f/uploads/my%20photo.png")).status, 404);

    const kept = browser(); // the same sign-in, as if the cookie had been copied elsewhere
    kept.jar.set("__Host-media-session", go.jar.get("__Host-media-session"));
    assert.match(await (await kept("/")).text(), /Log out/);
    assert.equal((await go("/logout", { method: "POST", headers: { origin: "https://evil.example" } })).status, 403);
    assert.match(await (await go("/")).text(), /Log out/, "another site can't log the owner out");
    const out = await go("/logout", { method: "POST", headers: { origin: BASE } });
    assert.equal(out.headers.get("location"), "/");
    for (const visit of [go, kept]) assert.match(await (await visit("/")).text(), /Sign in with Google/, "logging out ends the sign-in everywhere it was copied");
  });
  await check("job files can't be read as media", async () => {
    assert.ok((await call("media_edit_image", { prompt: "x", image_path: "brands.json" })).isError);
    assert.ok((await call("media_edit_image", { prompt: "x", image_path: ".calls/x.json" })).isError);
  });
  await check("the daily cap holds, also for parallel requests", async () => {
    const before = fakes.state.paid.length;
    const all = await Promise.all(Array.from({ length: 6 }, () => call("media_generate_video", { prompt: "costly", duration_seconds: 10, resolution: "720p", confirm_cost: true })));
    const refused = all.filter((r) => /Daily spending cap/.test(r.text)).length;
    await wait(4000);
    assert.ok(refused >= 3, all.map((r) => r.text).join("\n"));
    assert.equal(fakes.state.paid.length - before, 6 - refused);
    const { data } = await call("media_status");
    assert.match(JSON.stringify(data.storage), /10 GB/);
  });
  await check("a job cut off by a restart is not paid for again", async () => {
    const before = fakes.state.paid.length;
    const pending = call("media_generate_image", { prompt: "SLOW restart" }).catch(() => undefined);
    while (fakes.state.paid.length === before) await wait(200);
    process.kill(-worker.pid, "SIGKILL");
    await pending;
    await startWorker();
    await call("media_status");
    await wait(15_000);
    assert.equal(fakes.state.paid.length - before, 1);
    const jobs = await call("media_list_jobs", { limit: 1 });
    console.log(`  (after the restart: ${jobs.text.replace(/\s+/g, " ").slice(0, 400)})`);
  });
  await mcp.close();
} finally {
  if (failures) { writeFileSync("/tmp/media-mcp-worker.log", log); console.log("Worker log: /tmp/media-mcp-worker.log"); }
  try { process.kill(-worker.pid); } catch { /* already gone */ }
  fakes.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : "All passed");
process.exit(failures ? 1 : 0);
