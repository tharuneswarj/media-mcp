// Stand-ins for Gemini and Google, so tests cost nothing. Words in the prompt choose the behaviour.
import http from "node:http";

export const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
export const VIDEO = Buffer.alloc(3_000_000, 7);

export function startFakes(port) {
  const state = { paid: [], email: "owner@example.com", uploads: 0 };
  const batch = { name: "batches/b1", metadata: { state: "BATCH_STATE_SUCCEEDED" } };
  const image = { candidates: [{ content: { parts: [{ inlineData: { data: PNG.toString("base64"), mimeType: "image/png" } }] } }] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c)).on("end", async () => {
      const body = Buffer.concat(chunks).toString(), url = req.url ?? "";
      const json = (value, status = 200, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(value)); };
      if (url.startsWith("/google/auth")) {
        const query = new URL(url, "http://x").searchParams;
        res.writeHead(302, { location: `${query.get("redirect_uri")}?${new URLSearchParams({ code: "c", state: query.get("state") })}` });
        return res.end();
      }
      if (url === "/google/token") return json({ id_token: `x.${Buffer.from(JSON.stringify({ aud: "id", email_verified: true, email: state.email, ...state.claims })).toString("base64url")}.x` });
      if (url === "/video.mp4") { res.writeHead(200, { "content-type": "video/mp4", "content-length": VIDEO.length }); return res.end(VIDEO); }
      if (url.startsWith("/upload/")) return json({}, 200, { "x-goog-upload-url": `http://127.0.0.1:${port}/finish`, "x-goog-upload-status": "active" });
      if (url === "/finish") { state.uploads++; return json({ file: { name: "files/f1", uri: "https://files/f1", mimeType: "video/mp4", state: "ACTIVE" } }, 200, { "x-goog-upload-status": "final" }); }
      if (url.includes("files/f1")) return json({ name: "files/f1", uri: "https://files/f1", mimeType: "video/mp4", state: "ACTIVE" });
      if (url.includes(":batchGenerateContent")) { state.paid.push(body); return json(batch); }
      if (url.includes("batches/b1")) return json({ ...batch, metadata: { ...batch.metadata, output: { inlinedResponses: { inlinedResponses: [{ response: image }, { response: image }] } } } });
      state.paid.push(body);
      if (body.includes("DROP")) return req.socket.destroy();
      if (body.includes("REFUSE")) return json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "Not possible" } }, 400);
      if (body.includes("BRIEF")) await new Promise((r) => setTimeout(r, 4_000));
      if (body.includes("SLOW")) await new Promise((r) => setTimeout(r, 45_000));
      if (!url.includes("interactions")) return json(image);
      const model = JSON.parse(body).model;
      const part = model.includes("omni") ? { type: "video", uri: `http://127.0.0.1:${port}/video.mp4`, mime_type: "video/mp4" }
        : model.includes("lyria") ? { type: "audio", data: Buffer.from("ID3 a song").toString("base64"), mime_type: "audio/mpeg" }
        : { type: "image", data: PNG.toString("base64"), mime_type: "image/png" };
      json({ id: `int-${state.paid.length}`, status: "completed", steps: [{ type: "model_output", content: [part] }] });
    });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ state, close: () => server.close() })));
}
