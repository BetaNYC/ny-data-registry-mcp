#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { connectNotices } from "./betanyc-tools.js";
import { SERVER_INSTRUCTIONS, TOOLS, callTool } from "./tools.js";
import { refreshRegistry } from "./registry.js";
import { refreshGovBodies } from "./govbodies.js";
import { VERSION } from "./paths.js";
import { ensureIndex } from "./fetchindex.js";
import { startAutoUpdate } from "./refresh.js";

const server = new Server({ name: "ny-data-registry-mcp", version: VERSION }, { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS });

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

// The first call waits (max 5 s) for the conditional refreshes of the registry and the master
// list of government bodies, run side by side; each falls back to its cache, then its bundled copy.
const ready = Promise.all([refreshRegistry().catch(() => undefined), refreshGovBodies().catch(() => undefined)]);

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  await ready;
  return callTool(request.params.name, request.params.arguments) as any;
});

// Short notes from BetaNYC (mcp-server#158): read in the background, never part of the data. BETANYC_NOTICES
// turns them down or off; off makes no request. The words about it go to stderr: stdout is the protocol's.
const transport = connectNotices(new StdioServerTransport(), {
  serverName: "ny-data-registry-mcp",
  version: VERSION,
  npmPackage: "@betanyc/ny-data-registry-mcp",
  repoUrl: "https://github.com/BetaNYC/ny-data-registry-mcp",
  ...(process.env.NY_DATA_OFFLINE === "1" ? { setting: "off" } : {}), // offline means no request at all
});
await server.connect(transport);

// First run: fetch the prebuilt dataset index in the background (about 19 MB), so the
// dataset tools work without a manual step. Never blocks startup; errors surface in
// registry_info and in the dataset tools' replies.
void ensureIndex();

// Keep the index current (issue #15): a first check a few minutes after startup, then daily,
// on timers that never block a tool call or keep the process alive. A download happens only
// when the installed index is at least NY_DATA_INDEX_REFRESH_DAYS (5) old and a newer one is
// published. NY_DATA_INDEX_AUTO_UPDATE=0, or a NY_DATA_INDEX of your own, turns it off.
startAutoUpdate();
