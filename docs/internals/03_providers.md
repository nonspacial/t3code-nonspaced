# Providers

## Choose the integration shape

Generic [ACP](../user/providers-acp.md) follows the spec. No per-agent branches, private APIs or
vendor credential and history readers. Report violations upstream with a minimal transcript and
spec section. Fix misleading T3 permission claims here.

A dedicated driver needs explicit maintainer approval. Precedent grants no exception.
Reserve [ACP flavors](../../packages/provider-acp) for first-party extensions and native
[adapters](../../packages/provider-core/src/server/ProviderAdapter.ts) for non-ACP protocols.
Use `ProviderHost` instead of importing the server. Keep client exports browser and mobile safe.

## Review boundaries

- Isolate caches, sessions and credentials by instance. Strip unconfigured ambient credentials.
  Scope native IDs to session and thread. Route late updates by subagent. Never settle its parent.
- Pass the thread's authenticated T3 MCP server to the provider. Keep turns running if it's unreachable.
- **Hosted programs' registered MCPs reach every provider and follow the thread's mode.** Each
  allowed profile's `<profile>-hosted` and `<profile>-master` (Blender's `blender-hosted` and
  `blender-master`) is in the session's `programMcps`; adapters that take one server list read it
  through `sessionMcpServers`, ACP providers through the stdio bridge, Pi through its extension.
  Claude and Codex ([`hostedBlenderMcp.ts`](../../apps/server/src/provider/hostedBlenderMcp.ts))
  pre-approve every tool only in full access and offer the profile's read-only tools alone in plan
  mode; T3's proxy refuses the rest in plan mode on every provider. Codex
  reads MCP config only when it loads a thread, and `thread/resume` of a loaded thread keeps the old
  config, so the Codex adapter unsubscribes and resumes a thread whose approvals changed. Claude
  starts a new query when its allowed tools change. Their ports are assigned when the session
  starts, so the Blender started later binds the port the session already has. A master Blender is
  shared by threads, so its listener binds a private port instead, and each agent thread's
  `blender-master` port is a relay in T3 ([`portForward.ts`](../../apps/server/src/hostedProgram/portForward.ts))
  that closes on its own when that thread's access ends.
- [Shared processes](../../packages/provider-acp/src/server/SharedAcpProcess.ts) must isolate cwd,
  MCP credentials, cancellation and cleanup. Never put thread credentials in shared env.
  Give `agy` a private process for MCP commands because it keeps them alive past session close.
- Expose only permission modes the provider enforces natively. Never emulate a mode by
  auto-answering approvals. Fall back to Supervised if a saved mode disappears.
  Preserve native option IDs and always allow users to decline.
- Advertise only supported capabilities. Plan mode requires plan cards.
  Wait for advertised options. `Default` clears model selection.
- Keep probes passive. Never start MCP, hooks or login in background checks. Update only proven
  installer-owned binaries. Keep uploads outside the workspace.
- Gate Stop on the provider's turn-start signal. Settle pending tools, subagents and requests
  on every exit. Check pending work and listening servers before recycling a process.
- Report quota limits as `usage_limit` with the reset time when known. When the provider tells a
  short rate limit apart, keep the ordinary failure class and set `rateLimited` on the event.
- Bump `updatedAt` on every [manifest](../../apps/server/src/provider/model-manifest.json) edit.
  Replay real recordings through orchestration. Register every adapter in `adapterContract`.
- A captain only talks and coordinates. Leave out T3's general instructions and remove the agent's own
  tools where the provider allows it. Never narrow the modes of the threads it runs.
