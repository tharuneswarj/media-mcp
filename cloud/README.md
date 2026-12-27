# Media MCP on Cloudflare

The same tools as the local version, for Claude on the web, phone and desktop. It has its own files, history and spending record; nothing is shared with the local version.

| Part | Runs on |
|---|---|
| MCP server, sign-in, library page | Worker |
| Files | R2 (10 GB included, kept until you delete them for good) |
| Jobs, sessions, file details | D1 |
| Generation | Workflows |
| Thumbnails | Images (5,000 new ones a month included) |

- **Only you can sign in.** Approving a connection goes through Google, and only the account in `ALLOWED_GOOGLE_EMAIL` is accepted. Only Claude can connect.
- **Daily cap.** `DAILY_CAP_USD` (default 5) counts estimated costs per UTC day. A request that would go over it is refused before anything is generated.
- **Library page.** The server's address opens your files: preview them full size and step through with the arrows, download, upload, edit, search, mark favourites, and sort them into folders. Edits stay together as versions of one picture. Deleted files wait in Deleted until you delete them for good. Log out there when you're on a shared computer. That ends the sign-in, but doesn't disconnect Claude.
- **Your own images.** The server can't see your computer or files in a chat. Upload them on the library page, then ask Claude to use them. Any folder with images also works as a reference folder.
- **File links** work for a day and need no sign-in, so treat them as shareable. Ask Claude for a fresh one any time.

## Set up

Needs Node 22.19 or newer, the Workers Paid plan, and R2 switched on in the Cloudflare dashboard.

```bash
npm install && npm --prefix cloud install   # in the repository's root
cd cloud
npx wrangler login
npm run deploy                              # prints the server's address
```

In the [Google Cloud console](https://console.cloud.google.com/apis/credentials), create an OAuth client of type Web application with `<address>/callback` as its redirect URI. Then store the secrets:

```bash
npx wrangler secret put GEMINI_API_KEY         # best a separate key from the local version's
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put ALLOWED_GOOGLE_EMAIL   # the Google account that may sign in
npx wrangler secret put SIGNING_KEY            # any 32 or more random characters
```

In Claude, open Settings, Connectors, Add custom connector, and enter `<address>/mcp`.

The first deploy creates the storage, and later deploys find it again by name.

## Limits

- A Worker has 128 MB of memory, so a batch takes up to 10 images (`BATCH_MAX_IMAGES`) and very large images may fail.
- Brand kits work by uploading `brands.json` on the library page.
- No poster frames for videos, since ffmpeg can't run in a Worker.

## Develop

`npm run typecheck`, and `npm test`, which runs the Worker locally against stand-ins for Gemini and Google. It costs nothing and takes about two minutes. Run `npm run build` in the root first.
