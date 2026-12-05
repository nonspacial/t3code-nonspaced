# Hosted Blender: what is Blender-specific, and where the seams are

Research for #124, part of the map #123 (Hosted programs). Read against the `nonspaced` branch at
`41b2d290f5`. Every claim cites the file that owns it; line numbers are from that commit.

Classes used throughout:

| Class                                | Meaning                                                                                                                 |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| **A** generic as is                  | Works for any program today                                                                                             |
| **B** generic after rename/parameter | The mechanism is program-neutral; names, a constant or one argument say Blender                                         |
| **C** Blender profile                | What T3 knows about Blender: find, install, launch, show, quit, reach                                                   |
| **D** Blender control hook           | Needs the add-on inside Blender: unsaved state, save, reload in place, finer copy-back, viewport words, the agent grant |

## The answer in short

The transport is already generic. The helper, the stream, the viewer flow, input, held keys,
bitrate, setup's display checks, working-copy and held-copy file moves, recovery records, the
master sharing and the settle/archive/delete hooks are B: rename them and pass a profile in.

The seam does not run between files. It runs through the middle of
`apps/server/src/hostedBlender/HostedBlender.ts` (6,191 lines). Everything that server knows about
a running Blender (the file it has open, whether it is unsaved, how a quit went, whether a run
ended "closed" or "crashed") comes from the control add-on's socket. Take the add-on away and the
server knows only what the helper says: a window was captured or closed, and the process exited
with a code or signal. So the baseline that #123 settled (working copy, close-as-✕, recovery,
whole-file copy-back) has to be built as a second, thinner source of those same facts. It cannot
be had by deleting the hook calls.

Three things in the baseline do not exist yet:

1. **Close as ✕.** The helper's `quit` sends SIGTERM to the program and kills it after a grace
   period (`native/hidden-display/src/main.rs:336-350`). Blender saves first only because the
   add-on asked it to quit. Nothing sends the window a close request.
2. **Crash or closed without a hook.** `endingOf` (`Recovery.ts`) decides from quit records the
   add-on answered. Without a hook, the only evidence is "T3 asked the window to close, and then
   the process exited 0".
3. **Recovery source per program.** `snapshotOf` looks for Blender's own `quit.blend` and
   `<stem>_<pid>_autosave.blend` in the launch's private `TMPDIR` (`Recovery.ts:55-75`). Each
   profile has to declare where its program autosaves, or that it does not.

## Sizes

| Piece                                                                                  | Source lines |              Test lines |
| -------------------------------------------------------------------------------------- | -----------: | ----------------------: |
| Server `apps/server/src/hostedBlender/`                                                |       12,951 |                  13,978 |
| …of which `HostedBlender.ts`                                                           |        6,191 |                   8,120 |
| …of which the add-on (Python in `controlAddon.ts`)                                     |        1,530 |                   1,695 |
| …of which the guard (Python in `agentGuard.ts`)                                        |          398 |                       – |
| Helper `native/hidden-display/src/` (Rust)                                             |        4,071 | 1,257 (tests, examples) |
| Contracts `packages/contracts/src/hostedBlender.ts`                                    |          837 |                       – |
| MCP wiring `provider/hostedBlenderMcp.ts` + toolkit `mcp/toolkits/hostedBlender/`      |          606 |                     940 |
| Client runtime `packages/client-runtime/src/hostedBlender/` + `state/hostedBlender.ts` |        1,256 |                     933 |
| Web `apps/web/src/components/blender/` + Settings files                                |        4,498 |                   2,637 |
| Mobile `apps/mobile/src/features/blender/` + state                                     |        1,586 |                     442 |
| Hooks in shared files (settlement, providers, MCP server, palette, panels)             |         ~400 |                       – |

## 1. Helper (`native/hidden-display/`, 4,071 lines): B, with two profile knobs

The helper runs labwc headless, starts one command, streams the display as H.264 and forwards
input. Its usage line is already generic: `t3-hidden-display --state-dir DIR [options] -- COMMAND
[ARGS...]` (`main.rs:30`).

| Part                                                                                                                                                   | Class             | Evidence                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------- | ------------------------------------------------------------------------------------------------------------------ |
| Capture, encoder, GBM, virtual keyboard and pointer (`encoder.rs`, `gbm.rs`, `keyboard.rs`, most of `wayland.rs`)                                      | A                 | No program knowledge                                                                                               |
| `--window-title` match: fullscreen every window whose title contains it, stream while it fills the output (`display.rs:115-121`, `wayland.rs:850-861`) | C (profile field) | Blender passes `"3D Viewport"` (`BlenderLaunch.ts:2`)                                                              |
| First window kept minimized and never streamed (`wayland.rs:325`, `:808-822`, `:1264-1266`)                                                            | C (profile field) | Applied only when a title is set; it exists for Blender's main window                                              |
| `--user-resources`, default `DIR/blender-user`, exported as `BLENDER_USER_RESOURCES` (`main.rs:32`, `display.rs:78`, `:214-227`)                       | C                 | Becomes a profile's extra environment                                                                              |
| `blender_env` sets `WAYLAND_DISPLAY` only and strips `DISPLAY` (`display.rs:175`, `:214-227`)                                                          | B                 | X11/Wine programs need labwc's XWayland `DISPLAY` (the TD spike in #123)                                           |
| Private `XDG_RUNTIME_DIR` for the child (`display.rs:222`)                                                                                             | B                 | Hides the user's PipeWire; audio needs the real runtime's `pipewire-0` passed through or the program pointed at it |
| `exited` event `process: "labwc" \| "blender"` (`control.rs:117-121`, `:369-374`)                                                                      | B, **wire**       | Helper→server protocol value; rename to `program`                                                                  |
| `quit`: SIGTERM then kill (`main.rs:328-350`)                                                                                                          | missing baseline  | Needs a `close` command that sends `zwlr_foreign_toplevel_handle_v1.close` to the program's windows                |
| `detach` (`control.rs:87-90`)                                                                                                                          | A                 | Shutdown release; any program                                                                                      |

## 2. Server core: `HostedBlender.ts` (6,191 lines)

Rough split by section (line ranges are approximate):

| Lines                | What                                                                                                                                                                                                              | Class                                                                                                  | ~Lines |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | -----: |
| 121-185              | Timeouts, viewer limits                                                                                                                                                                                           | A/B                                                                                                    |     65 |
| 186-390              | Add-on protocol: `state`, `reloading`, `quitAccepted`, `quitting`, `saving`, `saved`, `quitFailed`, `grantAgentListener`, `diskChanged`, `timeline`, `viewportExpected`/`viewportShown`, `display`, `quitIfClean` | D                                                                                                      |    205 |
| 391-463              | `RecoveryRecord`, `LaunchRecord`, `RunFacts`                                                                                                                                                                      | B (persisted)                                                                                          |     73 |
| 465-520              | `view`, `hits`, `setView`, `restore` requests                                                                                                                                                                     | D                                                                                                      |     55 |
| 551-700              | Service interface                                                                                                                                                                                                 | B, except `captureView`/`findHits`/`setView`/`setTimeline` (D) and `moveIntoT3` (D, desktop)           |    150 |
| 703-950              | `QuitRequest`, `Instance`                                                                                                                                                                                         | B shape; fields `dirty`, `heldEdits`, `stale`, `shownViewport`, `sentTimeline`, `agentListener*` are D |    250 |
| 951-2165             | State, held-copy publishing, recovery records, salvage of leftovers, working-copy moves                                                                                                                           | B                                                                                                      |  1,200 |
| 2165-2420            | Viewers, input, packets, keyframes, sizing                                                                                                                                                                        | B                                                                                                      |    255 |
| 2420-2533            | Viewport/Timeline/display words                                                                                                                                                                                   | D                                                                                                      |    110 |
| 2533-2665            | Agent listener, forwards, grants                                                                                                                                                                                  | B (forwards, #132) + D (listener)                                                                      |    130 |
| 2664-2807            | Quit records                                                                                                                                                                                                      | B                                                                                                      |    140 |
| 2807-3299            | `noteFile`, disk check, reload, staged copies, `handleControlLine`, `connectControl`                                                                                                                              | D                                                                                                      |    490 |
| 3299-3453            | Copy of `~/.config/blender/<ver>`, Blender Lab snapshot, startup gate                                                                                                                                             | C                                                                                                      |    155 |
| 3454-3741            | `run`: launch folder, helper spawn, finalizer                                                                                                                                                                     | B; arguments C                                                                                         |    290 |
| 3741-4250            | open, start, reopen, dismiss; `restoreInPlace` (D, 65)                                                                                                                                                            | B                                                                                                      |    510 |
| 4250-4850            | Quit, end, close on settle, forget thread, owed closes; `saveThenQuit` (D)                                                                                                                                        | B                                                                                                      |    600 |
| 4847-4977            | Thread state, attach viewer                                                                                                                                                                                       | B                                                                                                      |    130 |
| 4977-5256            | `ask`, `captureView`, screenshot, `findHits`, `setView`, `agentListener`, `agentGrant`                                                                                                                            | D                                                                                                      |    280 |
| 5256-5640            | Master sharing: open, join, leave, release, know; `quitIfClean` (D, 65)                                                                                                                                           | B                                                                                                      |    385 |
| 5448-5485, 5638-5756 | Desktop Blender probe, `moveIntoT3`                                                                                                                                                                               | D (desktop add-on)                                                                                     |    155 |
| 5756-6191            | Held copies: hold, put back, sweep, delete, keep                                                                                                                                                                  | B                                                                                                      |    435 |

Totals: about 4,450 B, 1,400 D, 330 C. Inside the B lines several literals still say Blender's
file format: `.blend` checks (`:3765`), `session.blend` and `copy.blend` (`:1068`, `:1116`), and
the `.blend1` backups removed on hold (`workingCopies.ts:343`). Each becomes a profile field
(extensions, backup pattern) or a neutral name.

## 3. Other server modules

| File (lines)                                                                                 | Class             | Why                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `BlenderLaunch.ts` (115)                                                                     | C, with B helpers | Blender's argv (`--online-mode`, `-noaudio`, `--disable-autoexec`, `--python <addon>`, `--t3-*`), `newestBlenderConfigVersion`. `displaySize`, `runtimeParent` and `helperEnvironment` are B                                                                                                                 |
| `HelperProtocol.ts` (150)                                                                    | B                 | Packet reader and helper commands; `exited.process` names `blender`                                                                                                                                                                                                                                          |
| `HiddenDisplayBinary.ts` (131)                                                               | B                 | Locates `t3-hidden-display`; error text says Hosted Blender                                                                                                                                                                                                                                                  |
| `ViewerFlow.ts` (83), `Bitrate.ts` (77), `HeldInput.ts` (40), `HostedBlenderStream.ts` (133) | B                 | Stream window and acks, bitrate, held keys, WebSocket route                                                                                                                                                                                                                                                  |
| `ControlSave.ts` (50), `ControlSlot.ts` (47)                                                 | D                 | Save-and-quit over the add-on socket; one-at-a-time window words                                                                                                                                                                                                                                             |
| `controlAddon.ts` (1,535; 1,530 of it Python)                                                | D, with C parts   | State reports and quit protocol (D); viewport window, Timeline strip, screenshots and hits (D, Blender-shaped); reload with SDNA path patching for pre-5.2 (D); Blender Lab enable and guard calls (D)                                                                                                       |
| `agentGuard.ts` (398)                                                                        | D                 | `/proc/net/tcp` owner check and Blender Lab internals wrap; pinned `TESTED_BLENDER_LAB_MCP_VERSIONS = ["1.0.3"]`                                                                                                                                                                                             |
| `loopbackPeer.ts` (172), `portForward.ts` (70)                                               | A                 | Server-side owner check and per-thread port relay; any program's MCP port                                                                                                                                                                                                                                    |
| `agentListenerWait.ts` (26)                                                                  | B                 | Wait for a listener to settle                                                                                                                                                                                                                                                                                |
| `Recovery.ts` (110)                                                                          | B, with C         | `endingOf`, `cleanupOf` are B; `snapshotOf` matches Blender's `quit.blend` and autosave names (C)                                                                                                                                                                                                            |
| `workingCopies.ts` (354)                                                                     | B, with C         | Held folder `.t3/held-working-copies`, 30-day limit, rename/link moves are B; `<master>.wip-<tag>.blend` and `.blend1` backups are C                                                                                                                                                                         |
| `agentWorkingCopy.ts` (301)                                                                  | B, with C         | Makes the working copy for `blender_start`; `.blend` checks (`:142`, `:162`)                                                                                                                                                                                                                                 |
| `agentMaster.ts` (117)                                                                       | B, with C         | `blender_master_open`; `DESKTOP_MCP_SERVER = "blender"`                                                                                                                                                                                                                                                      |
| `DesktopBlender.ts` (279)                                                                    | D (desktop side)  | Talks to Blender Lab in the user's own Blender on port 9876 to see the open file, unsaved state, and save and quit                                                                                                                                                                                           |
| `HostedBlenderSetup.ts` (724), `setupChecks.ts` (412)                                        | B frame, C items  | Distro, package manager, labwc, GStreamer, encoder, GPU, install-with-agent thread are B. `MIN_BLENDER = "4.5"`, Flatpak/Snap refusal, `blenderMcp` package and `blmcp` entry point check are C                                                                                                              |
| `HostedBlenderAgents.ts` (335)                                                               | B                 | Switch, per-thread listener ports, session revocation; drivers `claudeAgent`, `codex`                                                                                                                                                                                                                        |
| `HostedBlenderMcpProxy.ts` (752), `blenderMcpStdio.ts` (349)                                 | B, with C         | Runs one stdio MCP per agent session and role, behind T3's endpoint, gated by a live grant. Blender-specific: the env (`BLENDER_MCP_HOST`, `BLENDER_MCP_PORT`, `BLENDER_PATH`, `blenderMcpStdio.ts:81-98`), the read-only tool list, the Blender Lab capture, and the "Cannot connect to Blender" diagnostic |

## 4. Agents and MCP

| Piece                                                                                                                                                                                        | Class                                                     | Notes                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider/hostedBlenderMcp.ts` (207)                                                                                                                                                         | C names, B shape                                          | Server names `blender-hosted`, `blender-master`; 13 read-only and the write tool lists of Blender Lab; Codex timeout 300 s; Claude `allowedTools`/`disallowedTools`; plan-mode decision |
| `McpHttpServer.ts:1940-2021`                                                                                                                                                                 | B                                                         | Serves `/mcp/blender-hosted` and `/mcp/blender-master`, gated by MCP capability `hosted-blender`                                                                                        |
| `ProviderSessionManager.ts` (~35 lines), `mcpSession.ts` (`HostedBlenderMcpLaunch {command, blenderPath, masterPort, tmpDir}`)                                                               | B, `blenderPath` C                                        | Adds the capability and launch per session; reuses a credential only for the same launch                                                                                                |
| `ClaudeAdapterV2.ts` (~45 lines), `CodexAdapterV2.ts` (~35 lines)                                                                                                                            | B                                                         | Merges servers and tool lists; Claude's `denyHostedBlenderWritesInPlan` hook; Codex `mcp_servers.<name>` config                                                                         |
| `orchestrationInstructions.ts:65-96`, `CodexDeveloperInstructions.ts`                                                                                                                        | C text, D copy-back steps                                 | Heading "T3 Code hosted Blender", `.wip-<id>.blend`, copy-back with `t3_copy_back` marker and `bpy.ops.ed.undo_push`                                                                    |
| Toolkit `mcp/toolkits/hostedBlender/` (399)                                                                                                                                                  | B shape, C names                                          | Tools `blender_start`, `blender_master_open`, `blender_status`, `blender_quit`; `EnabledWhen hiddenWithoutHostedBlender`                                                                |
| `blender_start {path}` → `{workingCopy, master, created, restoredUnsavedChanges?, masterChangedSinceHeld?, status, mcpServer}`                                                               | B, `restoredUnsavedChanges` D                             |                                                                                                                                                                                         |
| `blender_master_open {path}` → `{master, status("desktop"\|…), mcpServer, desktopUnchecked?}`                                                                                                | B, desktop parts D                                        |                                                                                                                                                                                         |
| `blender_status` → `blenders[{role, status, file?, recovery?, unsavedChanges?, agentAccess?, agentAccessEnded?, agentAccessRefused?("untestedBlenderLab"), agentAccessHelp?}]`, `heavyRuns?` | B, `unsavedChanges`/`otherFile` D, `untestedBlenderLab` C | Has no instance port, private folder or id yet; #123 wants them here                                                                                                                    |
| `blender_quit {save}`                                                                                                                                                                        | B, `save` D                                               | Without a hook `save` cannot be honoured                                                                                                                                                |
| `evals/mcp-tool-use/cases/hosted-blender.ndjson` (12 cases)                                                                                                                                  | C, copy-back cases D                                      | Area `hosted-blender`                                                                                                                                                                   |

The per-session MCP proxy is already the "registered MCP" #123 asks for: T3 runs one stdio MCP
command per agent session, pointed at that thread's instance by environment, and stops it when the
grant or session ends. What makes the switch a real cut-off for Blender is the add-on: it starts
Blender Lab's listener only after a grant and checks each connection's OS account
(`agentGuard.ts`). For a program with no hook, T3 can stop the MCP process it runs, but the
program's own listener stays open to anything on the machine that finds the port.

## 5. Persisted state (no SQLite)

Nothing in `apps/server/src/persistence` names Blender. Quit records and master membership live in
memory (`HostedBlender.ts:740`, `:1031`). On disk:

| Path                                                                                                | Class                                    | Source                                                                              |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------- |
| `<stateDir>/hosted-blender/`                                                                        | B, **migrate**                           | `HostedBlender.ts:1059`                                                             |
| `…/launches/<tmp>/launch.json`, `run.json`, `t3_control.py`, `blender-lab/`, `tmp/`                 | B; `blender-lab` and `t3_control.py` C/D | `:1060`, `:3513`, `:1596`, `:3516`, `:3401`                                         |
| `…/recovery/<base64url(thread)>/<sha256(file)>/record.json` + `session.blend`                       | B, **migrate**; `.blend` C               | `:1062-1068`; record `{threadId, file, kind, recovery, keptAt, reloaded?, master?}` |
| `…/working-copies/<id>/record.json` (+ `copy.blend` when held there)                                | B, **migrate**                           | `:1071`, `:1116`; `WorkingCopyRecord` in `workingCopies.ts:72-97`                   |
| `…/user-resources/` (copy of the user's Blender settings, with `scripts/startup/t3_hosted_gate.py`) | C                                        | `:3432-3452`                                                                        |
| `…/blender-mcp-capture.json`, `…/mcp-tmp/`                                                          | C                                        | `HostedBlenderSetup.ts:304-305`                                                     |
| Workspace `.t3/held-working-copies/<id>/copy.blend`                                                 | B (folder), C (file name)                | `workingCopies.ts:17`, `HostedBlender.ts:5800`                                      |
| Workspace `<master>.wip-<tag>.blend`, set-aside `.<name>.t3-hold`, staging `.t3-wip-*`              | C (`.wip-…blend`), B (others)            | `workingCopies.ts:63-65`, `:199`, `:326`                                            |
| Master owner id `t3:master`, key `master:<path>`                                                    | B                                        | `HostedBlender.ts:953`, `:958`                                                      |
| `<stateDir>/agent-bin/blender`                                                                      | not this feature                         | Heavy runs' Blender shim (`heavyRun/BlenderShim.ts`)                                |

Records carry no program or profile id. Every record on disk today is implicitly Blender's, so a
migration can stamp `profile: "blender"` on read rather than move files.

## 6. Settings keys

All in `ServerSettings` (`packages/contracts/src/settings.ts:1449-1457`); there are no client
settings naming Blender.

| Key                        | Default | Class                                                                 |
| -------------------------- | ------- | --------------------------------------------------------------------- |
| `blenderPath`              | `""`    | C (shared with 3D previews and heavy runs through `BlenderDetection`) |
| `hostedBlenderEnabled`     | `false` | B                                                                     |
| `hostedBlenderAllowAgents` | `false` | B, per profile                                                        |
| `hostedBlenderTimeline`    | `true`  | D                                                                     |
| `blenderMcpPath`           | `""`    | C                                                                     |

Setting `blenderPath`, `blenderMcpPath` or `hostedBlenderTimeline`, or turning `hostedBlenderEnabled`
on, needs the operate scope (`settings.ts:2175-2182`).

## 7. Wire

- **RPC** (`packages/contracts/src/rpc.ts:655-673`, handlers `apps/server/src/ws.ts:3807-3828`), 19 methods:
  - B: `hostedBlender.open`, `.quit`, `.subscribeThread`, `.reopen`, `.dismiss`, `.subscribeRunning`, `.subscribeHeld`, `.deleteHeld`, `.keepHeld`, `.subscribeMaster`, `.openMaster`, `.subscribeSetup`, `.checkSetup`, `.installWithAgent`
  - D: `.captureView`, `.findHits`, `.setView`, `.setTimeline`, `.moveIntoT3`
- **Inputs are keyed by thread only** (`HostedBlenderSubscribeInput {threadId}`, `contracts/hostedBlender.ts:330`) plus an optional role. A second program per thread needs a program id in every input.
- **Stream route** `/api/hosted-blender-stream` with query `threadId`, `role=master`, `hidden=1`; close codes 4404, 4429 (`contracts/hostedBlender.ts:10-14`).
- **Setup schema** names Blender items: `HostedBlenderRequirement` and `HostedBlenderSetupItem` include `blender`, `blenderMcp`; `unavailable.reason` includes `sandboxedBlender` (`:20-71`). These become per-profile check lists beside generic display checks.
- **Errors** `HostedBlenderError` has 39 reasons (`:490-533`). About 12 are Blender-only (`notBlendFile`, `desktop*`, `unsavedImages`, `unsavedCatalogs`, `unkeepableEdits`, `sceneChanged`, `noViewport`, `noScreenshot`); messages name Blender throughout.
- **Running state** carries hook facts (`dirty`, `agentActing`, `openFile`, `reloadKept`, `reloadBlocked`, `quitHeld`; `:150-172`). Without a hook they must be optional and absent, not false.
- **Other**: environment capability `hostedBlenderSetup` (`environment.ts:123`); MCP capability `hosted-blender` (`McpInvocationContext.ts:26`); HTTP error `hosted_blender_unavailable` (`McpHttpServer.ts:1942`); instruction key `t3_code_hosted_blender`; RPC instrumentation category `hostedBlender`; tagged errors `HostedBlenderError`, `HostedBlenderSetupError`, `HostedBlenderToolError`.

## 8. Clients

| Piece (lines)                                                                                                                                        | Class     | Notes                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client-runtime/src/hostedBlender/stream.ts` (477)                                                                                                   | B         | Generic H.264 over the device-stream decoder; ignores the `viewport` message                                                                          |
| `client-runtime/src/hostedBlender/input.ts` (268)                                                                                                    | B         | evdev table and xkb layouts                                                                                                                           |
| `client-runtime/src/hostedBlender/touch.ts` (282)                                                                                                    | C         | Gestures are Blender's 3D navigation: one finger middle-drag orbit, two Shift+middle pan, pinch wheel, long press right click (`:60-62`)              |
| `client-runtime/src/state/hostedBlender.ts` (229)                                                                                                    | B + D     | RPC atoms and command lane B; restore/quit/scene predicates and view atoms D                                                                          |
| `web/components/blender/BlenderPanel.tsx` (1,701)                                                                                                    | B + C + D | Shell, take control, fullscreen, layout menus B; Shift+F6 and `.blend` copy C; Timeline, Agent editing badge, Screenshot & annotate, reload notices D |
| `web/components/blender/BlenderMaster.tsx` (357)                                                                                                     | B + C + D | Role switch B; reload notices D; desktop Move into T3 D                                                                                               |
| `blenderInput.ts` (307), `blenderRole.ts`, `keptCopies.ts`, `HeldCopiesNotice.tsx`, `floatingBlender.ts`, `HostedBlenderPill.tsx`, `paletteQuit.tsx` | B         |                                                                                                                                                       |
| `useQuitHostedBlender.tsx` (197)                                                                                                                     | B + D     | Save/discard dialog driven by `dirty`                                                                                                                 |
| `blendLinks.ts` (115), `ChatMarkdown.tsx` `.blend` links, `FilePreviewPanel.tsx` gate                                                                | C         | `isBlendFile` decides where "Open in hosted Blender" shows; `#view=` links are D                                                                      |
| `blenderAnnotation.ts` + `BlenderAnnotationEditor.tsx` (275)                                                                                         | D         | Marks cast into the 3D scene through the add-on                                                                                                       |
| `workingInBlender.tsx` (61)                                                                                                                          | C         | Detects `mcp__blender-(hosted\|master)__` tool calls                                                                                                  |
| `settings/HostedBlenderSetupSettings.tsx` (597)                                                                                                      | B + C + D | Enable, display checks, install with agent B; Blender 4.5 and `blenderMcpPath` C; Allow agents and Timeline D                                         |
| `settings/BlenderSettings.tsx` (260)                                                                                                                 | B         | Running list and held copies                                                                                                                          |
| Mobile `BlenderRouteScreen.tsx` (874), `blender-stream.browser.ts` (205)                                                                             | B + C + D | Shading pie (sends Z) and forced US keymap C; quit dialog and reload notices D; working copy only, no master role                                     |
| Desktop (`MenuShortcuts.ts`, `DesktopWindow.ts`, `ipc/methods/window.ts`)                                                                            | A         | Comments only; IPC `desktop:set-menu-shortcuts-ignored` is neutral                                                                                    |

**One program per thread is assumed everywhere.** The right-panel surface is the constant
`{ id: "blender", kind: "blender" }` (`rightPanelStore.ts:55-56`), the mini-player source is
`"blender"`, stream and state inputs carry `threadId` and an optional role, and the mobile route
takes `{environmentId, threadId}`. Each needs a program id, for example a surface id of the form
`hosted:<profile>`.

**Copy.** Translation keys are content hashes, so renamed copy gets new keys and fresh
translations. 131 web strings and 56 mobile strings in `en.json` mention Blender.

## 9. Everything that names Blender and needs a migration or alias

| Where                   | Identifiers                                                                                                                                                                            |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RPC methods             | the 19 `hostedBlender.*` methods                                                                                                                                                       |
| HTTP/WS                 | `/api/hosted-blender-stream`; `/mcp/blender-hosted`, `/mcp/blender-master`; `hosted_blender_unavailable`                                                                               |
| Capabilities            | environment `hostedBlenderSetup`; MCP capability `hosted-blender`                                                                                                                      |
| MCP server names        | `blender-hosted`, `blender-master` (the user's own `blender` is never touched)                                                                                                         |
| Agent tools             | `blender_start`, `blender_master_open`, `blender_status`, `blender_quit`; tool error `HostedBlenderToolError`                                                                          |
| Agent instructions      | key `t3_code_hosted_blender`; heading "T3 Code hosted Blender"; Claude hook `denyHostedBlenderWritesInPlan`                                                                            |
| Helper protocol         | `exited.process: "blender"`; `--user-resources` default `blender-user`; `BLENDER_USER_RESOURCES`                                                                                       |
| Persisted (state dir)   | `hosted-blender/` with `launches/`, `recovery/`, `working-copies/`, `user-resources/`, `blender-mcp-capture.json`, `mcp-tmp/`; record files `session.blend`, `copy.blend`              |
| Persisted (workspace)   | `.t3/held-working-copies/<id>/copy.blend`; `<master>.wip-<tag>.blend`                                                                                                                  |
| Settings                | `blenderPath`, `hostedBlenderEnabled`, `hostedBlenderAllowAgents`, `hostedBlenderTimeline`, `blenderMcpPath`                                                                           |
| Client persisted stores | `t3code:right-panel-state:v2` holds `{id:"blender",kind:"blender"}` and drops unknown kinds on load (`rightPanelStore.ts:731`); `t3code:closed-views:v2` checks `"blender"`            |
| Client localStorage     | `t3code:hosted-blender:keyboard-layout`, `t3code:hosted-blender:scrolling`                                                                                                             |
| Routes                  | web `/settings/blender`; mobile route `ThreadBlender`, deep link `threads/:environmentId/:threadId/blender`                                                                            |
| Command ids             | `action:open-hosted-blender`, `action:quit-hosted-blender`; mobile file action `open-hosted-blender`                                                                                   |
| Settings anchors        | `blender`, `running-blenders`, `held-working-copies`, `hosted-blender`, `hosted-blender-allow-agents`, `hosted-blender-timeline`, `blender-mcp-path`                                   |
| Packages                | `@t3tools/client-runtime` subpaths `./hosted-blender/{input,touch,stream}`, `./state/hosted-blender`; mobile virtual module `@t3tools/mobile-blender-stream`, global `T3BlenderStream` |
| Evals                   | area `hosted-blender`                                                                                                                                                                  |

Of these, only the persisted, settings, client-storage, route and MCP/tool names outlive a
deploy. RPC and stream names change with server and client together, except that a newer mobile
app can talk to an older server, so a renamed RPC needs the old name kept on the server for a
release or two.

## 10. What a profile and a hook would hold

**Blender profile (C):** find (`BlenderDetection`, `blenderPath`, `MIN_BLENDER = "4.5"`, Flatpak and
Snap refusal); install text (`setupChecks.ts` `PACKAGES`); launch argv (`BlenderLaunch.ts`), settings
copy and startup gate, extra environment `BLENDER_USER_RESOURCES`; show (window title
`3D Viewport`, hide first window, audio off via `-noaudio`); project kind `file` with extensions
`.blend`, working-copy name `.wip-<tag>.blend`, backups `.blend1…`; recovery source (`quit.blend`,
`*_autosave.blend` in `TMPDIR`); registered MCP (`blender-mcp` command, env names, read-only tool
list, setup capture, Codex timeout); touch gestures and mobile shading pie; agent instruction text;
`.blend` link handling in chat and files.

**Blender control hook (D):** the add-on and its socket protocol (state, quit with ids, save and
quit, held image and catalog edits, discard with deadline); disk-change reload with staged copies
and restore in place; viewport window handshake and Timeline; screenshots, hits and view links
(Screenshot & annotate, `#view=`); the agent grant and Blender Lab guard (`agentGuard.ts`,
`TESTED_BLENDER_LAB_MCP_VERSIONS`); desktop Blender coordination (`DesktopBlender.ts`, Move into
T3); the copy-back recipe in agent instructions.

## 11. Risks for later tickets

- **#130 profile fields.** A profile needs more than launch: window title match and "hide first
  window", extra env, audio, file extensions and working-copy naming, backup patterns, recovery
  source, touch mapping, and per-profile setup checks. The window-title rule also needs a resize
  rule (the TD spike's window kept its size).
- **#131 control hook.** The hook interface must answer what the add-on answers today: open file,
  dirty, quit outcome by id, save outcome, disk-change reload. The baseline needs the same facts
  from elsewhere: close requests via foreign-toplevel `close` (new helper command), exit code
  after a T3 close, and the profile's recovery source. `Instance` and `RunFacts` assume a hook
  (`dirty`, `clean`, `saved`, `endFile`); in the no-hook case these must read as "unknown", or
  the close-vs-crash logic in `Recovery.ts` will treat every exit as a crash.
- **#131 settle without a hook.** A settle asks the window to close; a program with unsaved work
  shows its own save prompt with no pane on screen. The owed-close machinery (`retryOwedClose`)
  covers a Blender that did not answer; it has to cover a prompt nobody sees, and #123's "never
  force-kill a program that still has a window" rule means it stays open.
- **#132 registered MCP.** The proxy (`HostedBlenderMcpProxy.ts`, `blenderMcpStdio.ts`) is the
  generic machinery already. But for programs with no hook, Allow agents can only stop the MCP
  process T3 runs. The program's own listener port stays reachable by any local process. The
  switch text must say so, or a profile must declare that its MCP reaches the program only
  through a port T3 relays (`portForward.ts` and `loopbackPeer.ts` are generic for that).
- **#133 agent tools.** Tool and server names are Blender's and are what evals and agent habits
  are tuned on. `blender_status` reports no instance id, private folder or port, which #123 wants.
  `blender_quit {save}` cannot honour `save` without a hook. Renaming to generic tools while
  keeping the `blender_*` names as Blender-profile aliases for a while avoids breaking threads
  mid-flight.
- **#135 Blender migration.** On-disk records have no profile field; stamp `blender` on read.
  The workspace's `.wip-<tag>.blend` names and `.t3/held-working-copies` should not move. Client
  `right-panel-state:v2` drops unknown kinds on load, so renaming the `blender` surface kind
  without a v3 migration silently closes users' Blender tabs. Settings keys need a read-time
  alias. The mobile app may meet an older server, so old RPC names stay for a while.
- **Tests.** About 14k lines of server tests exercise the add-on protocol. The baseline path
  needs its own fake program (no add-on), or it will be tested only through Blender.
- **Several programs per thread.** Every client key and every RPC input is per thread and role.
  Adding a program id touches the stream URL, right panel, mini-player, mobile route and all 19
  RPC inputs.

## Sources

All in this repository at `41b2d290f5`: `docs/internals/18_hosted-blender.md`;
`apps/server/src/hostedBlender/*`; `apps/server/src/provider/hostedBlenderMcp.ts`;
`apps/server/src/mcp/toolkits/hostedBlender/*`; `apps/server/src/mcp/McpHttpServer.ts`,
`McpInvocationContext.ts`; `apps/server/src/orchestration-v2/ThreadSettlementService.ts`,
`ProviderSessionManager.ts`, `Adapters/ClaudeAdapterV2.ts`, `Adapters/CodexAdapterV2.ts`;
`packages/provider-core/src/server/mcpSession.ts`, `orchestrationInstructions.ts`;
`packages/contracts/src/hostedBlender.ts`, `rpc.ts`, `settings.ts`, `environment.ts`;
`native/hidden-display/src/*`; `packages/client-runtime/src/hostedBlender/*`,
`state/hostedBlender.ts`; `apps/web/src/components/blender/*`, `components/settings/*Blender*`,
`rightPanelStore.ts`, `closedViewStore.ts`, `CommandPalette.tsx`; `apps/mobile/src/features/blender/*`,
`Stack.tsx`; `evals/mcp-tool-use/cases/hosted-blender.ndjson`.
