import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Deps } from "./types.js";
import { registerImageTools } from "./tools/images.js";
import { registerVideoTools } from "./tools/video.js";
import { registerAudioTools } from "./tools/audio.js";
import { registerBatchTools } from "./tools/batch.js";
import { registerJobTools } from "./tools/jobs.js";
import { registerInfoTools } from "./tools/info.js";
import { registerCard } from "./tools/card.js";
import { registerEditor } from "./tools/editor.js";

/** What the tools need from a server; the cloud version also collects them without one. */
export type ToolHost = Pick<McpServer, "registerTool" | "registerResource">;

export function registerTools(host: ToolHost, deps: Deps): void {
  const server = host as McpServer;
  registerImageTools(server, deps);
  registerVideoTools(server, deps);
  registerAudioTools(server, deps);
  registerBatchTools(server, deps);
  registerJobTools(server, deps);
  registerInfoTools(server, deps);
  registerCard(server, deps);
  registerEditor(server, deps);
}

export const SERVER_INFO = { name: "media-mcp", version: "3.4.0" };

export function buildServer(deps: Deps): McpServer {
  const server = new McpServer(SERVER_INFO);
  registerTools(server, deps);
  return server;
}
