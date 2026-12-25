import type { HostedProgramProfile } from "@t3tools/contracts/hostedProgram";

/**
 * FakeCAD's MCP: newline-delimited JSON-RPC over stdio, as any profile's registered MCP speaks
 * it. Each start and call is logged to `$FAKE_MCP_LOG` with the arguments and variables it got;
 * `inspect` reads, `draw` writes, `crash` exits, `hang` and `hangAnswersCancel` never answer.
 */
export const FAKE_PROGRAM_MCP_SOURCE = String.raw`
const fs = require("node:fs");
const log = (entry) => fs.appendFileSync(process.env.FAKE_MCP_LOG, JSON.stringify(entry) + "\n");
log({ start: process.pid, argv: process.argv.slice(2), secret: process.env.T3CODE_SECRET ?? null, token: process.env.FAKECAD_TOKEN ?? null });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    handle(JSON.parse(line));
  }
});
process.stdin.on("end", () => process.exit(0));
const schema = { type: "object", properties: {} };
// Calls still running, by id: "hang" ignores a cancel, "hangAnswersCancel" answers it.
const running = new Map();
function handle(message) {
  if (message.method === "notifications/cancelled") {
    const id = message.params.requestId;
    if (running.get(id) === "hangAnswersCancel") {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "stopped" }] } });
    }
    running.delete(id);
    return;
  }
  if (message.method === "initialize") {
    return send({ jsonrpc: "2.0", id: message.id, result: {
      protocolVersion: message.params.protocolVersion === "2025-06-18" ? "2025-06-18" : "2025-11-25",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "fakecad-mcp", version: "0.1.0" },
    } });
  }
  if (message.method === "tools/list") {
    return send({ jsonrpc: "2.0", id: message.id, result: { tools: [
      { name: "inspect", description: "Reads the drawing.", inputSchema: schema },
      { name: "draw", description: "Changes the drawing.", inputSchema: schema },
    ] } });
  }
  if (message.method !== "tools/call") return;
  log({ call: message.params.name });
  if (message.params.name === "crash") process.exit(3);
  if (message.params.name === "hang" || message.params.name === "hangAnswersCancel") {
    running.set(message.id, message.params.name);
    const token = message.params._meta?.progressToken;
    if (token !== undefined) {
      send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: 0 } });
    }
    return;
  }
  send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: JSON.stringify({ tool: message.params.name, argv: process.argv.slice(2) }) }] } });
}
`;

/** FakeCAD with a registered MCP that reaches its instance by port, file, folder and id. */
export const FAKECAD_WITH_MCP = {
  schemaVersion: 1,
  id: "fakecad",
  name: "FakeCAD",
  origin: "shipped",
  find: ["fakecad"],
  launch: {
    command: ["fakecad", "{file}", "--mcp-port", "{port}"],
    display: "wayland",
    audio: false,
    sessionBus: "user",
  },
  window: {
    titleMatch: " - FakeCAD",
    fullscreen: "afterAppear",
    hideFirstWindow: false,
    unsavedTitleMarker: "*",
  },
  project: { kind: "file", extensions: [".fcad"], defaultOpen: "direct" },
  recovery: { files: [], note: "FakeCAD keeps no autosave." },
  quit: { saveShortcut: "Ctrl+S" },
  mcp: {
    command: [
      "fakecad-mcp",
      "--port={port}",
      "--file",
      "{file}",
      "--folder",
      "{folder}",
      "--instance",
      "{instanceId}",
    ],
    env: { FAKECAD_TOKEN: "for-{instanceId}" },
    readOnlyTools: ["inspect"],
    portStaysOpenWarning: true,
  },
} satisfies HostedProgramProfile;
