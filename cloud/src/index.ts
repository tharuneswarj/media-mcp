/**
 * Media MCP on Cloudflare: the same tools as the local version, for Claude on the web, phone and desktop.
 *   /mcp                              the MCP server, behind OAuth
 *   /authorize, /callback, /token …   connecting Claude: approve, then sign in with Google
 *   /                                 the library: preview, upload, organize and delete files
 *   /api/…                            what the library page calls
 *   /f/… and /t/…                     files and their thumbnails, for the signed-in owner or by a signed link, valid for a day
 */
import { AuthorizationError, CimdFetchError, OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { SERVER_INFO } from "../../src/server.js";
import type { LibraryData } from "../../ui/library-data.js";
import type { Env } from "./env.js";
import { googleUrl, isOwner } from "./google.js";
import { callTool, registerCloudTools } from "./jobs.js";
import { consentPage, libraryPage, messagePage, signInPage } from "./pages.js";
import { cookie, endSession, readCookie, signedIn, startSession } from "./session.js";
import { CloudStorage, folderName } from "./storage.js";
import geist400 from "./fonts/geist-400.woff2";
import geist500 from "./fonts/geist-500.woff2";
import geist600 from "./fonts/geist-600.woff2";

export { MediaJobs } from "./jobs.js";

const LOGIN_COOKIE = "__Host-media-login";
const FONTS: Record<string, ArrayBuffer> = { "/fonts/geist-400.woff2": geist400, "/fonts/geist-500.woff2": geist500, "/fonts/geist-600.woff2": geist600 };
const EDITOR_TOOLS = new Set(["media_open_editor", "media_card_state", "media_card_edit", "media_card_show"]);
const redirect = (location: string, headers = new Headers()) => {
  headers.set("location", location);
  return new Response(null, { status: 302, headers });
};

/** Only Claude, on the web and phone (one fixed address) or on the owner's own computer, can be connected. */
function isClaudeCallback(redirectUri: string): boolean {
  if (!URL.canParse(redirectUri)) return false;
  const url = new URL(redirectUri);
  return redirectUri === "https://claude.ai/api/mcp/auth_callback" || redirectUri === "https://claude.com/api/mcp/auth_callback" ||
    (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname));
}

async function mcp(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const { origin } = new URL(request.url);
  const server = new McpServer(SERVER_INFO, {
    instructions: `This Media MCP runs in the cloud and can't see files on the user's computer or in this chat. Wherever a tool takes a file path, use a path from an earlier result or from media_list_media. To use their own image or clip, the user uploads it at ${origin} first; it then appears in media_list_media under uploads/. Files can be in library folders: output_dir puts a new file in one, media_list_media with output_dir lists one, and any folder with images works as a reference_folder. Give the user the url of a result, not its path.`,
  });
  await registerCloudTools(server, env, origin);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}

async function authorize(request: Request, env: Env, origin: string): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  if (request.method === "POST") {
    const form = await request.formData(), handle = String(form.get("handle"));
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return redirect(denied.redirectTo, denied.headers);
    }
    const approved = await oauth.approveConsent(request, handle);
    const { state, headers } = await oauth.beginUpstream(approved.request, { headers: approved.headers });
    return redirect(googleUrl(env, origin, state), headers);
  }
  const auth = await oauth.parseAuthRequest(request);
  if (!isClaudeCallback(auth.redirectUri)) return messagePage("This app can't connect", "Media MCP only accepts connections from Claude.", 403);
  const details = await oauth.describeConsent(auth);
  const consent = await oauth.beginConsent(auth);
  return consentPage(details, consent.handle, consent.headers);
}

async function callback(request: Request, env: Env, origin: string): Promise<Response> {
  const query = new URL(request.url).searchParams, state = query.get("state") ?? "";
  const refused = () => messagePage("That account can't be used", "Media MCP is private. Sign in with the Google account it belongs to.", 403);

  if (state.startsWith("library.")) {
    if (readCookie(request, LOGIN_COOKIE) !== state) return messagePage("Sign-in expired", "Start again from the library page.");
    if (!(await isOwner(env, origin, query.get("code")))) return refused();
    return redirect("/", new Headers([["set-cookie", await startSession(env)], ["set-cookie", cookie(LOGIN_COOKIE, "", 0)]]));
  }

  const { request: original, headers } = await env.OAUTH_PROVIDER.finishUpstream(request);
  if (!(await isOwner(env, origin, query.get("code")))) return refused();
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: original, userId: "owner", metadata: {}, scope: original.scope, props: {},
  });
  return redirect(redirectTo, headers);
}

async function libraryData(env: Env, origin: string): Promise<LibraryData> {
  const storage = new CloudStorage(env, origin);
  const [items, usage] = await Promise.all([storage.library(), storage.usage()]);
  return { items, ...usage };
}

/** What the library page asks for. All of it needs the owner's sign-in, and changes only from the page itself. */
async function api(request: Request, env: Env, url: URL): Promise<Response> {
  if (!(await signedIn(request, env))) return new Response("Sign in again.", { status: 401 });
  if (request.method === "GET") {
    if (url.pathname === "/api/library") return Response.json(await libraryData(env, url.origin), { headers: { "cache-control": "no-store" } });
    if (url.pathname === "/api/link") return new Response(await new CloudStorage(env, url.origin).link(url.searchParams.get("path") ?? ""), { headers: { "cache-control": "no-store" } });
    return new Response("Not found", { status: 404 });
  }
  if (request.headers.get("origin") !== url.origin) return new Response("Wrong origin.", { status: 403 });
  if (url.pathname === "/api/files") return files(request, env, url);
  if (url.pathname === "/api/tool" && request.method === "POST") {
    const { name, args } = await request.json<{ name?: string; args?: unknown }>();
    if (!name || !EDITOR_TOOLS.has(name)) return new Response("Not found", { status: 404 });
    try {
      return Response.json(await callTool(env, url.origin, name, args));
    } catch (err) { // the daily cap, or a request that makes no sense
      return Response.json({ isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] });
    }
  }
  return new Response("Not found", { status: 404 });
}

async function files(request: Request, env: Env, url: URL): Promise<Response> {
  const storage = new CloudStorage(env, url.origin);
  if (request.method === "DELETE" || request.method === "PATCH") {
    const body = await request.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
    const ids = Array.isArray(body.ids) ? body.ids.filter((p) => typeof p === "string") : [];
    if (!ids.length) return new Response("Choose a file.", { status: 400 });
    if (request.method === "DELETE") await storage.remove(ids);
    else {
      const flag = (value: unknown) => (typeof value === "boolean" ? value : undefined);
      await storage.change({
        ids, favourite: flag(body.favourite), deleted: flag(body.deleted),
        folder: typeof body.folder === "string" ? folderName(body.folder) : undefined, shown: typeof body.shown === "string" ? body.shown : undefined,
      });
    }
    return new Response(null, { status: 204 });
  }
  if (request.method !== "PUT" || !request.body) return new Response("Nothing to upload.", { status: 400 });
  try {
    const path = await storage.upload(folderName(url.searchParams.get("folder") ?? ""), url.searchParams.get("name") ?? "", request.body);
    return path ? new Response(path) : new Response("This file type isn't supported.", { status: 415 });
  } catch (err) {
    if (err instanceof SyntaxError) return new Response("This isn't valid JSON.", { status: 400 });
    throw err;
  }
}

const site = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/authorize") return await authorize(request, env, url.origin);
      if (url.pathname === "/callback") return await callback(request, env, url.origin);
      if (url.pathname.startsWith("/api/")) return await api(request, env, url);
      if (url.pathname === "/logout" && request.method === "POST") {
        if (request.headers.get("origin") !== url.origin) return new Response("Wrong origin.", { status: 403 });
        // Also drops the files this browser has cached.
        return redirect("/", new Headers([["set-cookie", await endSession(request, env)], ["clear-site-data", '"cache"']]));
      }
      if (request.method !== "GET") return new Response(null, { status: 405 });
      if (/^\/[ft]\//.test(url.pathname)) {
        const owner = !url.searchParams.has("s") && (await signedIn(request, env));
        return await new CloudStorage(env, url.origin).serve(request, owner);
      }
      if (url.pathname === "/login") {
        const state = `library.${crypto.randomUUID()}`;
        return redirect(googleUrl(env, url.origin, state), new Headers([["set-cookie", cookie(LOGIN_COOKIE, state, 600)]]));
      }
      const font = FONTS[url.pathname];
      if (font) return new Response(font, { headers: { "content-type": "font/woff2", "cache-control": "public, max-age=31536000, immutable" } });
      if (url.pathname !== "/") return new Response("Not found", { status: 404 });
      return (await signedIn(request, env)) ? libraryPage(await libraryData(env, url.origin)) : signInPage();
    } catch (err) {
      if (err instanceof AuthorizationError && err.redirectTo) return Response.redirect(err.redirectTo, 302);
      if (err instanceof AuthorizationError) return messagePage("Couldn't connect", err.description);
      if (err instanceof CimdFetchError) return messagePage("Couldn't connect", "This app could not be verified.");
      throw err;
    }
  },
};

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { origin } = new URL(request.url);
    return new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: { fetch: (r: Request, e: Env) => mcp(r, e) } as never,
      defaultHandler: site as never,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      // Anyone can reach /register, so what isn't Claude is turned away before it is stored.
      clientRegistrationCallback: ({ clientMetadata }) => {
        const uris = clientMetadata.redirect_uris;
        if (Array.isArray(uris) && uris.length && uris.every((uri) => typeof uri === "string" && isClaudeCallback(uri))) return;
        return { code: "invalid_redirect_uri", description: "Media MCP only accepts connections from Claude.", status: 400 };
      },
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: ["media", "offline_access"],
      requiredScopes: ["media"],
      resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: "Media MCP" },
    }).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
