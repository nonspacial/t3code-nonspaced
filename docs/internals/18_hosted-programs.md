# Hosted programs

A hosted program is a desktop program the server runs on a hidden display for one thread, streamed
to the Programs pane and reachable by that thread's agent. Everything T3 knows about one program
(how to find, install, launch, show, close and reach it) is its profile, checked by
`HostedProgramProfile` in [contracts](../../packages/contracts/src/hostedProgram.ts). T3 ships
Blender, TouchDesigner and FreeCAD ([`blenderProfile.ts`](../../apps/server/src/hostedBlender/blenderProfile.ts),
[`touchDesignerProfile.ts`](../../apps/server/src/hostedBlender/touchDesignerProfile.ts),
[`freecadProfile.ts`](../../apps/server/src/hostedBlender/freecadProfile.ts)). A fact about one
program goes in its profile, never as a branch in the service. The service, the helper and the
client code still live under their hosted Blender names; the rest of this page says "program".

## Upgrading never moves a file

Hosted programs replaced hosted Blender by rename, read in place. New state goes under
`hosted-programs/<profile>/` in T3's state folder; what an older build kept under `hosted-blender/`
is read where it is and changed there, so a copy and its record never end up in different
folders. Where both folders hold a copy of one file, the newer is offered and neither is removed
until it is discarded. Blender's held-copy records stay in `hosted-blender/working-copies/` while
an older build may still run: both builds hold a copy at the same `.t3/held-working-copies/<id>/`
path, and a build that couldn't see the other's record would hold over it. Settings are written
under `hostedPrograms` and, kept in step, under Blender's old keys, so a downgrade reads the same
choices; a policy naming an old key locks the new field. A server keeps `hostedBlender.*` and
`/api/hosted-blender-stream` (Blender only) for older apps, and clients use the hosted-program
names only on a server whose `hostedPrograms` capability says it serves them.

## What runs is what a person confirmed

A profile is a command T3 runs as the server's OS user, so a profile is never a way around command
approval. The permission rules are in [Environment authentication](./04_environment-auth.md);
the constraints that make them hold:

- Shipped profiles are server constants. Profiles people and agents make, and overrides of
  shipped ones, live in settings under `hostedPrograms.profiles` and `.overrides`, written only by
  [`HostedProgramProfiles`](../../apps/server/src/hostedBlender/HostedProgramProfiles.ts) and the
  person-only `HostedProgramProfileConfirmations`. No settings patch or managed policy supplies
  them.
- A profile's revision hashes everything but its confirmation, so a change to `find`, a hook's
  arguments or the MCP command unconfirms it as surely as a change to argv or env. The
  confirmation also records the absolute program `find` resolved to, since the same `find` can
  name another binary later; a confirmed launch runs that program, and one confirmed while `find`
  found nothing runs nothing until confirmed again.
- An override is merged one group deep (`launch`, `window`, …): the fields it names replace the
  shipped ones and the rest follow T3's updates. It needs its own confirmation. One a T3 update
  leaves invalid falls back to the shipped profile and stays listed for Reset; one that changes
  nothing is refused. An override never names the id or the hook, which T3's extension code
  reads, and a made profile never names T3's `{plugin}` file or an `extension`. Blender takes no
  override at all:
  its extension builds its launch, so an override would misstate what runs.
- `launch.env` and `tempDirEnv` reach the program alone, through the helper's `--env`, never
  labwc or the helper. The contract and the helper reserve every name they set themselves, so
  Settings never shows a value the program doesn't get.
- Only shipped profiles' `agent.instructions` reach agents: a made profile's text is never put in
  front of another agent.

### Tested means T3 saw it work

A profile is tested when a launch of its exact revision and program showed a window its rule
matched and then answered a close. T3 records the mark itself, with the last screenshot an agent
took ([`ProgramTestMarks.ts`](../../apps/server/src/hostedBlender/ProgramTestMarks.ts)). The
program is the path the launch ran, plus, for Blender, the build its setup found as that launch
started, so an in-place Blender upgrade never inherits an older build's test; another program
upgraded at the same path keeps its mark. Any write that changes what a profile runs drops it; a
confirmation, which changes nothing that runs, keeps it.

- What T3 sees itself always counts: the program's own prompt in its windows, or a clean exit
  while T3's close is in effect. A hook's word (quitting, saving, held) counts only for a profile a
  person stands behind, shipped or confirmed, since an agent's profile can name a plugin that agent
  wrote.
- The mark is T3's statement for people reading Settings, never a permission: nothing grants or
  refuses on it, and an agent in Full access can write the settings file, mark included.

### Setup threads

Install with agent and Create with agent start a setup thread
([`HostedProgramSetup.ts`](../../apps/server/src/hostedBlender/HostedProgramSetup.ts), prompts in
[`programSetupPrompts.ts`](../../apps/server/src/hostedBlender/programSetupPrompts.ts)) in T3's
managed scratch project with the person's default model and runtime mode, never raised for setup:
below Full access its agent still asks before running commands and can't start the unconfirmed
profile it wrote. Both are refused while hosting is off, since the agent works through the program
tools. Each is recorded per profile, Blender's install thread included, until the thread is
archived or deleted, so a second request from any device reopens it. T3 checks the program again
as each of the thread's turns ends, the person's included, since the install usually happens in
the turn after "go ahead".

- Only an unmodified shipped profile's install steps reach the agent as steps to run. Any other
  profile's steps were written by a person or an agent, so the prompt makes them a proposal the
  agent shows and runs only once the person agrees.
- A Create thread whose agent was refused its profile (unconfirmed, or Allow agents off) has
  handed back ([`setupGates.ts`](../../apps/server/src/hostedBlender/setupGates.ts)). Once the
  profile is both confirmed and allowed to agents, the thread whose agent made it is told once per
  revision to test it. That wait lives in memory, so after a server restart the person asks the
  thread themselves.

## Opening

A thread runs at most one program of each profile, several profiles at once; a second file in the
same profile is `otherFileOpen`. The thread's top-level state is always Blender's, and every other
program has its own full state under `others`, so a Blender-only app never shows another program
as Blender. Each profile streams on its own route, `/api/hosted-program-stream/<profile>/ws`.

Each profile has a default open mode (`project.defaultOpen`), and every open without `workingCopy`
follows it, a person's included: Blender's makes a working copy, TouchDesigner's and FreeCAD's open
the file. A folder project is never copied, and a profile with no project starts empty.

A file opened directly in a program without Blender's hook is shared: every thread opening it so
joins the running program while that program still has that file open, read from its main window's
title by the same rule the unsaved read uses (a title still naming no document, or a placeholder
title, joins only on the launch file and only briefly). It counts once and publishes its state to
each thread. Blender's hook saves, quits and switches files for one thread, so Blender keeps one
thread per file and shares only through its master. A working copy, or an agent's own launch, is
never shared. A thread's quit, settle or delete only takes that thread out, and the thread that
started it hands it on, launch record and agent access included. The last to leave closes it as a
settle does, at its own prompt even when deleted: the file is the project's, not a thread's.

### Working copies and masters

A working copy is bound to its master. Each thread has one copy-back target (`copyTarget`, with its
master) and one master. Opening a recorded copy runs every start check (recovery pending, the file
in use elsewhere or still saving, another file open) before the thread leaves its old master; a
master without a hook is then closed as a settle closes it, and a master the person chose meanwhile
stands. The target changes only under the claim lock copy-back's rename takes. A file named or
recorded as a copy opens as itself only once it is put back if held and found to be a file of its
own, never a link to its master.

A program belongs to its thread: it quits when that thread settles, is archived or deleted, when T3
stops, or when the person or agent quits it. A master program is the exception, shared by the
threads that chose its master and kept until the last leaves, and then only if it has nothing
unsaved. A master only being known to a thread (the pane offers it) is not membership: it never
keeps a master program running or counts at settle. A master program's recovery copy belongs to the
master file, under its real path, for any thread whose master it is.

### Held copies

A finished thread's working copy is held, never left in the project. Every copy T3 makes is
recorded (thread, program, master by real path and revision, place) beside recovery copies but not
as one: a recovery copy is unsaved work over a file, a held copy is the file itself. Only a copy T3
recorded is moved or deleted, and only while it is a regular file with one name, placed as that
thread's copy of that master; T3 can't tell a person's save under that name from the program's.

Once the thread is settled or archived and its program has really ended, the copy is renamed into
`.t3/held-working-copies/` at the workspace root (its `.gitignore` of `*` keeps it out of git;
`git clean -fdx` deletes it), never onto the OS drive the state is on. Storage cleanup keeps a
worktree whose held folder has anything in it, since git status can't see it. Another program can
save that path at any instant, so the copy is never deleted by name: it is renamed away and put
back by hard link or, on a drive with none, by claiming the name with an empty file and renaming
over it. Across a mount inside the workspace, or with a symlinked `.t3` or held folder, it is held
in T3's state instead. Each copy's moves run under a lock of its own, which every open of a
recorded copy takes, and the record says which way a move was going so whatever acts next finishes
it from the side that is whole. Holds are named by when they were held, so an answer to an earlier
hold never reaches a later one.

The master "moving on" is its revision differing from the one recorded at hold, read only when it
costs nothing (start, an open or save of that master, Settings, the daily pass). The daily pass,
the only timer, deletes what is past 30 days and what a deleted thread left, and forgets a copy
whose file is gone only while its workspace root and master are there: an unmounted drive looks
like a removed worktree. Agents can't delete held copies.

### Copy-back

Whole-file copy-back replaces the thread's `copyTarget`'s master with the copy as saved: staged
beside the master and renamed over it, one master at a time, the last checks and the rename under
the claim lock. The program with the copy open must have said it is saved; unknown is refused. It
goes ahead only while the master is still the revision the copy was made from (or last copied back
over); otherwise it answers `masterChanged` and replaces only that revision once the person agrees,
so a change made meanwhile is never overwritten unseen. A save of the copy between staging and the
rename leaves the master alone (`copyChanged`). A hosted program with the master open refuses it,
since its next save would undo it. Blender's object-by-object copy-back is the agent's, through its
hook and its profile's instructions.

## Quits

### One record per quit

Every quit T3 asks of a program (a discard, a close, Save and quit, a master's quit-if-clean, a
close request) is one `QuitRequest` in
[`HostedBlender.ts`](../../apps/server/src/hostedBlender/HostedBlender.ts): its kind, who asked,
the file it named, its deadline, its phase and what the program said of it. Whether the program
stays open, a close is owed, a discard counts, and whether the run ended closed (its copy kept) or
stopped are read from those records, in one place each; flags beside them are how the paths drifted
apart before. An answer to a quit nothing still waits on changes nothing.

Only the person's own discard ends a run without keeping unsaved work. Every other quit without
saving is a close, so what the program reports as it quits decides what is kept. A program is
never stopped while it may hold unsaved work, except by T3 stopping or a deleted thread: a program
busy past a quit's deadline is left running, and nothing T3 gave up on runs later.

### Without a hook, a close is the ✕

A program whose profile names no hook, or whose hook doesn't support `quit`, is closed through the
helper's `close`, the request labwc's ✕ makes, so its own save prompt appears in the pane and the
person answers it there. It goes only to the main window: sent to a prompt it would answer it.
Every quit path asks `hook.supports` for `quit`, never whether a hook exists. Nothing replies but
the helper, so the outcome comes from the window list and the exit: closed, crashed, prompt up, no
answer (after the profile's `close.answerTimeoutMs`), or windowless but running, stopped as a crash
after 60 seconds (a window coming back starts the grace over). labwc reports a window closed when
it unmaps, so only the exit says the program ended.

Such a close is sent once and runs on nobody's clock. A prompt answered stays the close however
long the program then takes, until the person acts in the pane again. Only an exit T3 heard counts,
and the launch folder's outcome is rewritten at every change, so a start after T3 dies reads what
T3 knew. Unsaved is the title marker of the window the rule names, or unknown, which never counts
as clean; a profile's `titleSettleMs` keeps it unknown while the program is still loading. A save
is the profile's `saveShortcut`, confirmed only by the marker clearing or the file's revision
moving, else reported as not confirmed.

A settle closes a known-clean program and leaves an unsaved or unknown one open at its own prompt,
saying so. T3 stopping closes, waits briefly, then stops, recorded as T3's stop rather than a crash.

### The control hook

A hook is a plugin inside the program speaking a core protocol
([`controlHook.ts`](../../apps/server/src/hostedBlender/controlHook.ts)). Its profile lists in
`hook.supports` what it speaks; T3 sends it nothing else and uses the close baseline for the rest,
so a hook with only `state` and `save` is saved through the hook and closed by its window's ✕. Any
profile can name a hook, loaded through its `hook.plugin.arguments`; only a shipped profile may
name `{plugin}`, the file T3 writes for it. Blender's add-on is the first hook, and its viewport
handshake, Timeline, view links and hits, agent grant and guard and Move into T3 are its
extension, which only shipped profiles have.

What a plugin author needs (Blender's add-on aside, which keeps its older wire):

- **Socket.** `T3_CONTROL_SOCKET` names a Unix socket; the plugin listens and T3 connects once. One
  JSON object per line each way; the plugin's first is `{"type":"hello","pid":<pid>}`.
- **Answers.** T3 keeps each request by id and kind while it waits; an answer to anything else is
  dropped. Each wait is bounded (20 seconds), after which T3 reports what it can't confirm and
  leaves the program running. T3 never stops a program on its hook's word alone.
- **`state`.** `{"type":"state","filepath":<"" for none>,"dirty":<bool>}` whenever it changes,
  with `quitHeld` and `loadedAt` when known. Before the first report, and once the connection is
  lost while the program runs, unsaved is the title marker's word or unknown.
- **`save`.** `{"type":"save","id":n}`, answered `{"type":"saved","id":n,"filepath":…,"dirty":…,"quit":false}`
  or `{"type":"saveFailed","id":n,"reason":"saveFailed"|"changedOnDisk"|"openFileChanged"}`. A save
  made in the program is the same `saved` without an id.
- **`quit`.** `{"type":"quit","id":n,"kind":"close"|"discard"|"saveAndQuit"|"quitIfClean","deadline":<epoch ms>}`,
  with `filepath` (refuse if another file is open) and `hold` (stay open while what holds a close is
  unsaved). Refuse one read after its deadline (`quitExpired`): T3 has told the person it stays
  open. `close` and `discard` answer `quitAccepted` at once, then `quitting`; `saveAndQuit`
  answers `saving`, then `saved` or `quitFailed`; `quitIfClean` answers `quitRefused` when
  anything is unsaved. `cancelQuit` withdraws one not yet carried out (`quitCancelled`). A discard
  is confirmed only by its `quitAccepted`.
- **`reload`.** T3 sends `diskChanged` with the file's real path and revision
  (`dev:ino:size:mtimeNs:ctimeNs`); the plugin compares it with the revision it recorded on read
  and after its own saves. Before reloading over unsaved work it stages that work in its TMPDIR as
  `t3-reload-<n><extension>` beside a note `{"filepath":…,"op":"reload"}`, sends `reloading`, then
  `reloaded`. T3 keeps staged work only when the operation could replace unsaved work.
- **`restore`.** `{"type":"restore","id":n,"path":…,"filepath":…,"replace":<bool>}`, answered with
  an outcome of `restored`, `otherFile`, `unsaved` or `failed`; displaced work is staged as a
  reload stages it, only when `replace` was true.
- **`agentAccess`.** The hook is told `grantAgentListener` only while a live grant may reach the
  program, and `stopAgentListener` when that ends (the switch, a session, or the threads holding
  it change). A program without one keeps its own port open, which Allow agents' text says.

## Recovery

A run that ends with unsaved work keeps it as its file's recovery copy in T3's state, one per file
per thread, offered by the pane as Reopen. Where a working copy exists, recovery copies, held
copies and quit records apply to any program; what a program can restore depends on its hook. Without
a hook it can't restore kept changes in place: Reopen with restore answers `restoreUnavailable`
naming where the kept copy is, rather than opening the file as saved.

A program's own recovery is kept apart from the person's desktop copy of it, through the profile's
`recovery` and `tempDirEnv`. FreeCAD's `FREECAD_USER_TEMP` is a folder per thread and profile
under `hosted-programs/freecad/temp/`, reserved before anything waits (a busy one gets a numbered
folder, so two FreeCADs never share lock or autosave files). After a crash or a T3 stop it is kept,
named on the card, and Reopen launches on it so FreeCAD offers its own recovery; it is deleted on a
clean exit, a discard, Dismiss or thread delete, never while a live program or another card uses
it. Each run that leaves recovery advances the card's `keptAt`, so an old Dismiss can't delete newer
work. Crash files beside the project (`{projectDir}/` patterns, TouchDesigner's
`CrashAutoSave.<name>.toe`) count only if written after launch, only as regular files no larger than
4 GiB, and are copied, never moved.

At shutdown, a program that has said it is saving or quitting is released, never killed while it
writes what may be the only copy of its latest work: the helper detaches and stays until the
program exits, and the next start's salvage waits for it, reading only its processes' own `/proc`
entries. Meanwhile its open file stays claimed by real path, so an open of it fails at once saying
it is still saving. One still running after two hours is stopped.

## Streaming only what is shown

A program captures and encodes only while a client shows it: the shown program in a pane, the
mini-player, or a phone (see [Performance regressions](./16_performance-regressions.md)). A paused
helper gives its encoder session back, since consumer NVIDIA cards cap them. When the hardware
encoder refuses a session, the helper steps down NVENC, VA-API, x264, openh264 and the state
carries `softwareEncode`; every resume tries the first choice again.

The server keeps a few frames per viewer unacked and sends nothing after a keyframe until it is
acked ([`ViewerFlow.ts`](../../apps/server/src/hostedBlender/ViewerFlow.ts)); every client acks
each frame once its decoder can take more
([`stream.ts`](../../packages/client-runtime/src/hostedBlender/stream.ts)). Change one only with the
other: a folded ack takes a slot out of the window for good, and a dropped delta smears the picture
until the next keyframe, which encoders send only on request. Clients ping; the server drops a
viewer that falls silent, so a phone that changed networks isn't locked out by its own old socket.

## Memory and GPU budgets

A running program is a holder in the machine's heavy-run queue (`programHolds` in `queue.sqlite`),
so every T3 home and `t3 heavy-run` sees it: heavy runs wait for the room it may still grow into,
and nothing stops it for memory, since it may hold unsaved work. A shared program is one holder
naming every thread. Its use is its helper's whole process tree, and its budget is learned from
measured peaks, seeded by the profile's `resources`.

An agent's open waits as a queue row and, once admitted, the program's hold takes the row over
under the same id, so it counts once with no gap. An open admitted after its call answered checks
again that the agent still may (profile, Allow agents, Plan mode, thread, session) and opens nothing
if not; settling marks the thread before anything waits, so either nothing starts or settlement
finds the program. A person's open is never queued: it is reserved in the transaction that finds it
fits, before any working copy is touched, or fails with `notEnoughMemory` and the holders, which
the client words as "Open anyway?". Restores, starts after a crash and Move into T3 are never
refused. An open that would join a running program reserves nothing; its launch decides under its
locks and starts a new instance only after admission.

GPU memory is a second budget, against 90% of the roomiest card, since a program's card isn't
known. What programs reserved is counted inside the admission transaction, so two opens never take
the same room. NVIDIA is read through `nvidia-smi -q -d PIDS`, which lists graphics clients as well
as compute ones, not NVML through FFI, whose wrong struct layout would crash the server; a failed or
partial reading is unknown, never zero, and never replaces a seed. AMD and Intel use DRM fdinfo per
process with card totals from sysfs. An integrated GPU is system memory; amdgpu tells an
unprivileged reader nothing of being an APU, so a card with under 2 GB of its own counts as
integrated. Only NVIDIA is proven on hardware.

## Registered MCP and grants

A profile's MCP command ([`programMcp.ts`](../../apps/server/src/hostedBlender/programMcp.ts)) is
served through T3's authenticated MCP endpoint as `<profile>-hosted` and `<profile>-master`
([`HostedBlenderMcpProxy.ts`](../../apps/server/src/hostedBlender/HostedBlenderMcpProxy.ts)), on
every provider ([Providers](./03_providers.md)). A session that never touches the program starts
nothing: `initialize` and the lists come from a capture, taken when the MCP becomes confirmed or
changes, or on first use. An unconfirmed MCP never runs, capture included. A tool call starts the
session's own server only under a live grant (the program running for the thread, and for a master
only the session that opened it), and one event ends every matching server whenever access ends.
Calls in flight recheck the MCP's revision and the grant under the proxy lock. The credential picks
the session and T3's records pick the port: nothing a caller sends selects a program. In Plan mode
only the profile's `readOnlyTools` pass, on every provider.

## Agent tools and the agent lock

The `program_*` tools reach the service by profile id through
[`ProgramAgents.ts`](../../apps/server/src/hostedBlender/ProgramAgents.ts); `blender_*` stay as
Blender's aliases until evals show agents use `program_open` as reliably. They are thread-only, so
outside MCP clients can't reach them. With Allow agents off, status names the profile's programs and
nothing an agent could use. Plan mode allows only looking.

- A screenshot is the helper's single new frame (`captureFrame`), never the stream's last, so it is
  current with nobody watching. A window made fullscreen after it appears fills the display a moment
  after the program counts as running, so a refused capture is retried briefly.
- Every agent call that touches a program's input (`program_input`, a saving `program_quit`, T3's
  close request, and every call to its registered MCP, read-only ones included) holds the agent
  lock: viewers' held keys are let go first, and viewer input and takeovers are refused as they are
  sent, not as they are queued. Screenshot keeps working.
- Calls take turns per program and recheck access when it is their turn. Keys are sent as a plain
  US keyboard types them, so T3 switches the helper's keymap for the call and back after.

## The hidden display

The helper ([`native/hidden-display`](../../native/hidden-display)) runs labwc headless, one per
program. A profile's `display` picks Wayland, X11 or both. An X11 program gets labwc's XWayland
`DISPLAY` (labwc's autostart records it; empty means XWayland failed), no `XAUTHORITY`, a runtime
dir with no Wayland socket and `XDG_SESSION_TYPE=x11`, so GTK and Qt really land on X11.
`LABWC_UPDATE_ACTIVATION_ENV=0` keeps labwc from publishing its display to the person's session.
With `audio`, the program gets the person's PipeWire and Pulse sockets and nothing else of their
runtime dir.

A window rule (title and app-id match, case-insensitive, the same in labwc and the helper) picks the
main window; dialogs are never made fullscreen. Wine hangs a window made fullscreen as it maps, so
TouchDesigner's rule is `afterAppear`, and every Wine window's app id is `steam_proton`, so it is
matched by title. TouchDesigner runs in the person's own Wine prefix, where its licence lives, so it
shares their preferences and startup components; an MCP inside it is reachable by any local process,
outside the agent lock and Allow agents, which Settings says. Wine draws it 22 px short of its window.
FreeCAD must never get `--single-instance`, which hands the file to the person's desktop FreeCAD.

## Blender

Blender is the one profile with T3's extension, so the rest of its behaviour is its own.

### The viewport window is found by its title

The helper makes fullscreen every window whose title contains "3D Viewport" and streams the
display while the first of them fills it. It streams the display, not the window, so Blender's other
windows (render view, file browser, Preferences) float in front and take input, as on a desktop;
labwc gives them a close button and fits them inside the display on every resize
([`display.rs`](../../native/hidden-display/src/display.rs)). Blender's main window must never show:
the helper keeps it minimized, which is also why Blender keeps its hooked quit (its own prompt would
never reach the stream). Blender names a window "3D Viewport" only while it holds a lone 3D view;
split, the title may change and never comes back. So the add-on opens each viewport window as a lone
3D view, announces it, waits for T3's `viewportExpected` and `viewportShown`, and adds the Timeline
strip only once T3 has also sent the capture's `display` mode. Once captured, the helper keeps the
window whatever its title becomes. T3's window-shaping words go out one at a time and none once a
quit is queued, since a Blender closing with a command unread can drop its last report.
Screenshots, marks and view links read the 3D view's own area, never the strip's.

### Its quits hold for images and catalogs

What Blender keeps is the `.blend` alone, so a close the person or a settle asks for is held while
Blender has unsaved image or asset catalog edits, and says which. The agent keeps its access through
a held quit, to save what holds it. A discard stops Blender at its deadline only once Blender has
said it is quitting or saving that file; unheard, Blender stays open and the discard is reported
unconfirmed. A settle, archive or switch-off left unanswered is owed and runs again, still held,
once that Blender answers anything, unless a pane shows it, the agent acts in it, or it is opened
or granted again by then. Both choices of the save/discard dialog carry the file it named, and the
add-on refuses either if another file is open by then.

### A change on disk Blender didn't make

The add-on, not the server, decides whether the open file changed. T3's watcher only says the file
settled at a revision; the add-on compares that with the revision it recorded on `load_pre` and
`save_post`, on Blender's main thread, so a save in progress has recorded its revision first. A
timing guess either reloads over live work or misses a change. Reloads run only while a pane is on
screen or right before an agent's call, and keep the session's windows (`load_ui=False`). Blenders
before 5.2 have no operator to save unsaved work with its file's path, so the copy is saved as-is and
the path set in its FileGlobal, found through the file's own SDNA.

### Agents use only the official Blender Lab MCP

Agents reach Blender only through Blender Lab's own `blender-mcp`, served as `blender-hosted` and
`blender-master`. T3 doesn't ship its own code-running bridge: Blender Lab's tools, docs and sandbox
are what agents are tuned against, and a second bridge would be a second port to secure. A working
Blender listens on a private port of its own launch; a master's agents reach it only through relays
T3 opens per agent thread and session ([`portForward.ts`](../../apps/server/src/hostedBlender/portForward.ts)).
The person's own `blender` entry and desktop Blender are never touched.

Agent access lasts only while T3 holds the control connection, Allow agents is on, and the launch
file is still the open file. Once any of those ends, access stays ended until that Blender restarts
([`controlAddon.ts`](../../apps/server/src/hostedBlender/controlAddon.ts)). Do not add a path that
grants access again in place; every such path was a way to hand the agent a file the person opened.
A grant lasts for its launch, not the session that asked, since provider sessions end whenever a
thread idles.

### The OS-account check, and why versions are pinned

Blender Lab's listener is plain loopback TCP with no authentication, so any process on the machine
could run Python in the person's Blender. The owner of a connection's client end is read from
`/proc/net/tcp` and `/proc/net/tcp6` by two implementations that must keep the same rules: the
add-on's ([`agentGuard.ts`](../../apps/server/src/hostedBlender/agentGuard.ts)) and the server's,
for connections T3 relays ([`loopbackPeer.ts`](../../apps/server/src/hostedBlender/loopbackPeer.ts)).
Our end is found by the accepted socket's own inode. The client end must be exactly one row,
established, with a nonzero inode and our uid, twice; a table with any row that doesn't parse proves
nothing, and an orphaned socket lists uid 0 and inode 0. A socket the owner hands over on purpose
(`SCM_RIGHTS`), or a proxy the owner runs, is outside the check.

Blender Lab is never in T3's settings copy. Each launch that may grant an agent gets its own checked
snapshot of the person's copy in its private folder; a startup script T3 writes strips any Blender
Lab entry from the settings and leaves proof it ran, and the add-on grants nothing without that
proof, if a Blender Lab module was already imported, or if a listener already runs. Once granted, it
replaces two functions Blender Lab's `poll()` looks up by name: accepting applies the check above,
and before agent code runs it reads what T3 has sent and runs nothing if access ended. After the code
it pushes one undo step, which is what marks the file unsaved (the data API alone leaves it clean),
plus one more when a deferred part can change the file. Only Blender Lab's renders (job `RENDER`)
count as read-only.

Because the guard reaches into Blender Lab's internals, nothing is enabled unless the snapshot's
manifest `version` is in `TESTED_BLENDER_LAB_MCP_VERSIONS`. When Blender Lab releases a version,
check that `_accept_clients`, `_Client`, `_ExecResult`, `_state`, `_execute_code(code, strict_json)`
and `deferred_tool._deferred_clients` still mean what the guard assumes, and only then add it.
