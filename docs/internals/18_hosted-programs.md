# Hosted programs

A hosted program is a desktop program the server runs on a hidden display for one thread, streamed
to the Programs pane and reachable by that thread's agent. Everything T3 knows about one program
(how to find, install, launch, show, close and reach it) is its profile, checked by
`HostedProgramProfile` in [contracts](../../packages/contracts/src/hostedProgram.ts); the shipped
ones sit beside [`blenderProfile.ts`](../../apps/server/src/hostedProgram/blenderProfile.ts). A
fact about one program goes in its profile, never as a branch in the service
([`HostedProgram.ts`](../../apps/server/src/hostedProgram/HostedProgram.ts)), and what only Blender
does goes in Blender's hook (see The control hook). The service keeps its programs' lifecycle and
hands its viewers, agents' access, quits, salvage and working copies to modules it builds with its
own state. The helper and the wire tags keep their hosted Blender names.

## Terms

| Term                 | Meaning                                                                                                                               |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Hosted program       | A desktop program the environment runs on a hidden display for one thread, shown in the Programs pane. "Hosted Blender" is Blender's. |
| Profile              | A hosted program profile: everything T3 knows about one program, from how to find it to how to close and reach it.                    |
| Shipped profile      | A profile T3 ships with the server (Blender, TouchDesigner, FreeCAD).                                                                 |
| User / agent profile | A profile a person or an agent made, stored in the server's settings.                                                                 |
| Confirmation         | A person's approval of exactly what a profile runs on this server.                                                                    |
| Tested mark          | T3's record that a launch of a profile showed its window and answered a close.                                                        |
| Setup thread         | The thread Install with agent or Create with agent starts for one profile.                                                            |
| Project kind         | What a profile opens: a file, a folder, or nothing.                                                                                   |
| Working copy         | A copy of a file that a hosted program opens in its place, beside it.                                                                 |
| Master               | The file a working copy was made from.                                                                                                |
| Copy-back            | Replacing a master with its working copy as saved.                                                                                    |
| Control hook         | A plugin inside a hosted program that speaks T3's control protocol.                                                                   |
| Holder               | Who memory in the heavy-run queue is held for: the threads a heavy run or hosted program runs for, or a `t3 heavy-run --who` label.   |

## Upgrading never moves a file

A profile's launches, temp folders and held-copy records go under `hosted-programs/<profile>/` in
T3's state folder. Every program's recovery cards go under Blender's, `hosted-programs/blender/`,
named by thread and file. What an older build kept under `hosted-blender/` is read where it is and
changed there, so a copy and its record never end up in different folders. Where both folders hold
a copy of one file, the newer is offered and neither is removed until it is discarded. Blender's
held-copy records stay in `hosted-blender/` while an
older build may still run: both builds hold a copy at the same `.t3/held-working-copies/` path, and
a build that couldn't see the other's record would hold over it. Every other profile's go under its
own folder, never Blender's, whose older sweep deletes a record it can't read as Blender's with its
held file; one an earlier build wrote there stays and changes there. Settings are written under
`hostedPrograms` and, kept in step, under Blender's old keys, so a downgrade reads the same choices;
a policy naming an old key locks the new field. A server keeps the `hostedBlender.*` RPCs and stream
route (Blender only) for older apps, and clients use the hosted-program names only on a server whose
`hostedPrograms` capability says it serves them.

## What runs is what a person confirmed

A profile is a command T3 runs as the server's OS user, so a profile is never a way around command
approval. The permission rules are in [Environment authentication](./04_environment-auth.md); the
constraints that make them hold:

- Profiles people and agents make, and overrides of shipped ones, are written only by
  [`HostedProgramProfiles`](../../apps/server/src/hostedProgram/HostedProgramProfiles.ts) and the
  person-only `HostedProgramProfileConfirmations`. No settings patch or managed policy supplies
  them.
- A profile's revision hashes everything but its confirmation, so a change to `find`, a hook's
  arguments or the MCP command unconfirms it as surely as a change to argv or env. The confirmation
  also pins the absolute program `find` resolved to, since the same `find` can name another binary
  later; one confirmed while `find` found nothing runs nothing until confirmed again. The MCP
  command's program is not pinned: it is resolved when the MCP runs, from the command's first
  word. Only Blender's MCP path setting may replace it: Blender's MCP is found by its setup, while
  any other profile's command is what a person confirmed.
- An override replaces only the fields it names, one group deep, and the rest follow T3's updates.
  It needs its own confirmation, and never names the id or the hook, which T3's extension code
  reads. A made profile never names T3's own plugin file or an extension. Blender takes no override:
  its extension builds its launch, so an override would misstate what runs.
- A profile's environment reaches the program alone, never labwc or the helper. The contract and
  the helper reserve every name they set themselves, so Settings never shows a value the program
  doesn't get.
- Only shipped profiles' instructions reach agents: a made profile's text is never put in front of
  another agent.

### Tested means T3 saw it work

A profile is tested when a launch of its exact revision and program showed a window its rule
matched and then answered a close ([`ProgramTestMarks.ts`](../../apps/server/src/hostedProgram/ProgramTestMarks.ts)).
The mark keeps the latest frame T3 captured for an agent's `program_screenshot` or `program_input`
during that launch; a test without one keeps the frame of an earlier mark of the same build. The
program is the path the launch ran plus, for Blender, the build its setup found as that launch
started, so an in-place Blender upgrade never inherits an older build's test; another program
upgraded at the same path keeps its mark. Any write that changes what a profile runs drops it; a
confirmation, which changes nothing that runs, keeps it.

- What T3 sees itself always counts: the program's own prompt in its windows, or a clean exit
  while T3's close is in effect. A hook's word counts only for a profile a person stands behind,
  shipped or confirmed, since an agent's profile can name a plugin that agent wrote.
- The mark is T3's statement for people reading Settings, never a permission: nothing grants or
  refuses on it, and an agent in Full access can write the settings file, mark included.

### Setup threads

Install with agent and Create with agent start a setup thread
([`HostedProgramSetup.ts`](../../apps/server/src/hostedProgram/HostedProgramSetup.ts), prompts in
[`programSetupPrompts.ts`](../../apps/server/src/hostedProgram/programSetupPrompts.ts)) in T3's
managed scratch project with the person's default model and runtime mode, never raised for setup:
below Full access its agent still asks before running commands and can't start the unconfirmed
profile it wrote. Every setup thread but Blender's install is refused while hosting is off, since
its agent works through the program tools; Blender's install goes through Blender's own setup check,
which covers far more than the program. Each is recorded per profile until the thread is archived
or deleted, so a second request from any device reopens it. T3 checks the program again as each of
the thread's turns ends, the person's included, since the install usually happens in the turn after
"go ahead".

- Only an unmodified shipped profile's install steps for this distro reach the agent as steps to
  run, and only while none runs a script it downloads, which nobody at T3 read at the version it
  fetches. Any other steps the prompt makes a proposal the agent shows and runs only once the
  person agrees.
- A Create thread whose agent was refused its profile (unconfirmed, or Allow agents off) has handed
  back ([`setupGates.ts`](../../apps/server/src/hostedProgram/setupGates.ts)). Once the profile is
  both confirmed and allowed to agents, the thread whose agent made it is told once per revision to
  test it. That wait lives in memory, so after a server restart the person asks the thread
  themselves.

## Opening

A thread runs at most one program of each profile, several profiles at once. The thread's top-level
state is always Blender's and every other program has its own full state beside it, so a
Blender-only app never shows another program as Blender. Each profile streams on its own route.

Every open without an explicit `workingCopy` follows the profile's default open mode, a person's
included. A folder project is never copied.

A file opened directly in a program without Blender's hook is shared: every thread opening it so
joins the running program while that program still has that file open, read from its main window's
title by the same rule the unsaved read uses. A title that names no document yet proves nothing, so
it is joined only on the launch file and only briefly. Blender's hook saves, quits and switches
files for one thread, so Blender keeps one thread per file and shares only through its master. A
working copy, or an agent's own launch, is never shared. A thread's quit, settle or delete only takes
that thread out, and the thread that started it hands it on, launch record and agent access
included. Each sharer names the file from its own workspace root, which may be nested in another's,
so a handoff renames the open file from the next owner's root and rewrites everything salvage reads
under that owner. The last to leave closes it as a settle does, at its own prompt even when deleted:
the file is the project's, not a thread's.

### Working copies and masters

Only Blender opens a master: no client shows another program's master or quits it, and copy-back
waits while one runs, so agents are refused one for any other profile. A thread has one master and
one copy-back target per program, published to the pane, so a working
copy opened in one program never takes another program's target or closes its master. Opening a
recorded copy runs every start check before the thread leaves its old master, so a refused open
never strands it; a master the person chose meanwhile stands. The target changes only under the claim lock that
copy-back's rename takes. A file named or recorded as a copy opens as itself only once it is a file
of its own, never a link to its master.

A profile's copy name and backup patterns are checked as it is saved, but one stored before still
loads, so where files are written T3 checks again: a copy is made or put back only in its master's
folder, and a backup is only a name made from the copy's whole name, never the master or the copy.

A program belongs to its thread: it quits when that thread settles, is archived or deleted, when T3
stops, or when the person or agent quits it. A master program is the exception, shared by the
threads holding its master and kept until the last lets go, and then only if it has nothing
unsaved. A thread holds it only while its pane shows the Master side (the person opened it there)
or an agent session copies back through it (from its open until `program_master_close` or the
session ends); anything else would keep gigabytes of memory for nobody. An agent only joins a
master a Blender already has open: its copy-back otherwise runs headless (see Copy-back), so an
agent never queues a Blender, its GPU and its viewport for one. Letting go keeps the master
known, so the pane offers it again. The person's Quit from a thread lets go of that thread's hold;
it quits only once nothing else holds it. A master a thread only knows about is not membership: it
never keeps a master program running or counts at settle. A master program's recovery copy belongs
to the master file, for any thread whose master it is.

### Held copies

A finished thread's working copy is held, never left in the project. A held copy is the file itself,
not unsaved work over a file, so its record is kept apart from recovery copies. Only a copy T3
recorded is moved or deleted, and only while it is a regular file with one name, placed as that
thread's copy of that master: T3 can't tell a person's save under that name from the program's.

It is held in the workspace's `.t3/held-working-copies/`, on the project's drive, since a scene can
be gigabytes; git status can't see it, so storage cleanup keeps a worktree with anything held. Where
that can't be (a workspace that isn't known, a `.t3` that is a symlink, or the copy across a mount
from that folder) it falls back to T3's state, which may be the OS drive: copied there with its
owner, group, mode and ACL, and removed from the project only once that copy is whole. Another
program can save that path at any instant, so the copy is never deleted by name, and each move
leaves the copy whole on one side or the other, which whatever acts next finishes from. Each copy's
moves run under a lock that every open of a recorded copy also takes. An answer to a hold names when
it was held, so it never reaches a later hold.

Whether the master moved on is read only where T3 reads that master anyway; nothing watches it.
The daily pass forgets a copy whose file is gone only while its workspace root and master are
there: an unmounted drive looks like a removed worktree. Agents can't delete held copies.

### Copy-back

Whole-file copy-back replaces the thread's copy-back target's master with the copy as saved, staged
beside the master with its owner, group, mode and POSIX ACL (or refused, never readable by more
people)
from a handle opened without following links and renamed over it under the claim
lock only while the copy's path is still that file. The program with the copy open must have
said it is saved; unknown is refused. A program without a hook that reports state can't say what it
has open, so copy-back from it needs the program closed. It goes ahead only while the master is
still the revision the copy was made from (or last copied back over); otherwise it replaces only the
revision the person saw, once they agree, so a change made meanwhile is never overwritten unseen. A
save of the copy between staging and the rename leaves the master alone. A hosted program with the
master open refuses it, since its next save would undo it. An agent's Blender copy-back
(`program_copy_back` with `objects`) takes this path while the copy mirrors the master: made from
it or last saved whole over it, and the master unchanged since. Then the copy as approved,
deletions and scene settings included, is exactly what the master should be, and no Blender starts.
After a merge the copy no longer mirrors the master, so saving it whole would drop others' work;
the working-copy record says which (`mirrorsMaster`), and a record without it counts as merged.
Only on the person's word does an agent save the copy over a master that changed (`wholeFile`),
keeping the old master beside it under a timestamped name.

Otherwise Blender copies back object by object, once the person agrees where the master changed
(`objects` with `masterRevision`). It takes the same checks and the same rename. What it renames
over the master is a file `blender -b` writes
([`blenderCopyBack.ts`](../../apps/server/src/hostedProgram/blenderCopyBack.ts)): the master with
the named objects, and everything they use, appended from the saved copy over those of the same
name, which can undo the master's own changes to them; T3 can't tell what changed in a master that
moved, so it asks rather than guess. The run waits in the heavy-run queue under a
budget scaled to the two files, holding no lock while it waits or runs, so it never blocks the pane:
the rename goes ahead only while the master is still the revision Blender read and no program has
claimed it since, the desktop Blender's included, which is asked again then. On both paths the
master's last version is kept as Blender's own `<name>1`, since neither leaves undo history: a copy
(a reflink where the drive can), never a link to the master, whose ctime a link moves, so the
revision checks would read an untouched master as changed. Each
agent copy-back keeps a journal from its start until its thread has heard how it went, so the next
start of a server that stopped meanwhile tells the thread from the journal's phase and the master's
revision whether the master is as it was or has the change, and removes the staging folder. It
never touches `<name>1`: a stop between replacing `<name>1` and replacing the master leaves
`<name>1` already replaced while the master is untouched, a known limit. A master a Blender has open
is left to that Blender: the agent copies back inside it, through its MCP and its profile's
instructions.

## Quits

### One record per quit

Every quit T3 asks of a program is one `QuitRequest` on its instance
([`programInstance.ts`](../../apps/server/src/hostedProgram/programInstance.ts)), so an answer is matched
to the quit it answers and a late one to a quit T3 gave up on. What a run's quits decide is read
from those records, in one place each. Do not add flags beside them. An answer to a quit nothing still
waits on changes nothing.

Only the person's own discard ends a run without keeping unsaved work. Every other quit without
saving is a close, so what the program reports as it quits decides what is kept. A program is never
stopped while it may hold unsaved work, except by T3 stopping, a deleted thread or Blender's second
unanswered discard: one busy past a quit's deadline is left running, and nothing T3 gave up on runs
later.

### Without a hook, a close is the ✕

A program whose hook can't quit it is closed through the helper's `close`, the request labwc's ✕
makes, so its own save prompt appears in the pane and the person answers it there. It goes only to
the main window: sent to a prompt it would answer it. Every quit path asks the profile whether its
hook supports `quit`, never whether a hook exists. Nothing replies but the helper, so the outcome
comes from the window list and the exit, and labwc reports a window closed when it unmaps, so only
the exit says the program ended. A program left running with no window is stopped as a crash after
a grace, so a Wine program that swallowed its crash doesn't run forever.

Such a close is sent once and runs on nobody's clock. Only an exit T3 heard counts, and the launch
folder records the close's outcome as it changes, so a start after T3 dies reads what T3 knew.
Without a hook, unsaved is the title marker of the window the rule names, or unknown, which never
counts as clean; a save through the profile's shortcut counts only once the marker clears or the
file's revision moves.

A settle never forces a close. Only a deleted thread and T3 stopping stop a program whose close went
unanswered, recorded as T3's stop rather than a crash, and a deleted thread never stops one another
thread still uses. A program that has agreed to save or quit may finish after the deadline, at
shutdown too (see Recovery).

### The control hook

A control hook is a plugin inside the program speaking the core protocol in
[`controlHook.ts`](../../apps/server/src/hostedProgram/controlHook.ts) (`ControlMessage` is what a
plugin sends; the encoders below it are what T3 sends) over the Unix socket named by
`T3_CONTROL_SOCKET`. The profile lists what the hook supports; T3 sends it nothing else and falls
back to the ✕ close above for the rest, so a hook with only state and save is saved through the hook
and closed by its window's ✕. Blender's add-on is the first hook; what only Blender does is its
extension, which only shipped profiles have.

The service never asks which extension a profile names. Where an extension's rules differ from
every other hook's, it reads them from the hook (`ProgramHook`: `CORE_HOOK` for any profile without
an extension), and it calls the extension (`HookExtension`) to launch the program and at each point
the program's display or connection changes. Blender's is
[`blenderHook.ts`](../../apps/server/src/hostedProgram/blenderHook.ts); a new rule for Blender goes
there or in a fact of the hook, never in a branch of the service. Code outside the service, such as
the agent tools, reads the same facts from
[`programHooks.ts`](../../apps/server/src/hostedProgram/programHooks.ts). The agent listener a hook opens on
`agentAccess`, and a master's relays to it, are the service's
([`ProgramAgentAccess.ts`](../../apps/server/src/hostedProgram/ProgramAgentAccess.ts)), not
Blender's: any hook that `ownsAgentListener` uses them.

What a plugin author must honour:

- Every answer names the request's id. T3 drops an answer to a request it no longer waits on, so a
  late reply never confirms anything, and T3 never stops a program on its hook's word alone.
- A quit carries a deadline; refuse one read after it, since T3 has already told the person the
  program stays open. Refuse a quit or save naming a file other than the one open.
- Until the first state report, and once the connection is lost, unsaved is the title marker's word
  or unknown.
- Stage unsaved work before reloading or restoring over it, under a name from the profile's
  extensions with a note naming its file and operation. T3 keeps staged work only from an operation
  that could replace unsaved work.
- An agent listener opens only while T3 says a live grant may reach the program, and closes when
  told; without one, the program's own port stays open, which Allow agents' text says.

## Recovery

A run that ends with unsaved work keeps it as its file's recovery copy, offered by the pane as
Reopen. Only Blender's hook restores kept changes as its program starts. Any other program
reopens its file as saved, and its card says where the kept copy is; a program with no project
reopens empty from its untitled card, which keeps its copy.

A program's own recovery is kept apart from the person's desktop copy of it, through the profile's
recovery rules and per-launch temp folders, reserved before anything waits so two FreeCADs never
share lock or autosave files. A recovery folder belongs to the card that names it, by one rule that
a run's end, startup salvage and an open all apply: an open launches on its file's own card's
folder, never one another card, a running program or a launch left at shutdown uses, and a folder
goes only once none of them does. A start that never ran leaves its card's folder as it was, even
when its launcher exited 0: an exit status says nothing about a program that never showed a
window. Each run that leaves recovery moves the card's time on, so an old Discard can't delete newer
work. Crash files beside the project count only if written after launch and only as regular files,
and are copied, never moved. A card's copy sits in `copy/` beside its record, so a program's file
named like T3's own never lands on it.

The launch record holds the recovery rules the run started with, and salvage reads the run's files
by those, so a profile edited while its program ran never makes salvage miss the run's autosave and
delete it with the launch folder. A record from before the rules were written keeps its folder while
it holds anything.

At shutdown, a program that has said it is saving or quitting is released, never killed while it
writes what may be the only copy of its latest work; the next start's salvage waits for it, and its
open file stays claimed until then.

## Streaming only what is shown

A program captures and encodes only while a client shows it (see
[Performance regressions](./16_performance-regressions.md)). A paused helper gives its encoder
session back, since consumer NVIDIA cards cap them. When the hardware encoder refuses a session, the
helper falls back to the next encoder down, ending in software, and every resume tries the first
choice again.

The server keeps a few frames per viewer unacked and sends nothing after a keyframe until it is
acked ([`ViewerFlow.ts`](../../apps/server/src/hostedProgram/ViewerFlow.ts)); every client acks each
frame once its decoder can take more ([`stream.ts`](../../packages/client-runtime/src/hostedBlender/stream.ts)).
Change one only with the other: a folded ack takes a slot out of the window for good, and a dropped
delta smears the picture until the next keyframe, which encoders send only on request. The lead
viewer's ack delay sets the bitrate ([`Bitrate.ts`](../../apps/server/src/hostedProgram/Bitrate.ts)),
and only frames encoded at that rate count: once the screen stops, the helper encodes it again as
settle frames, above the live rate on NVENC (the one encoder measured to spend a raised rate on the
next frame) so a still screen sharpens even at the floor, and flags them so their slow acks are not
read as congestion. Clients ping,
and the server drops a viewer that falls silent, so a phone that changed networks isn't locked out
by its own old socket.

## Memory and GPU budgets

A running program holds memory in the machine's heavy-run queue for the threads using it, so every
T3 home and `t3 heavy-run` sees it, and nothing stops it for memory, since it may hold unsaved work.
A shared program counts once.

Admission counts open programs and running runs at their actual use, which MemAvailable and the
card's reading already exclude; room they may grow into is not held back (the owner's call, after
reserves for growth kept opens waiting with gigabytes free). The only margins are the RAM floor (5%,
or 10% on a unified machine, whose desktop draws from the same pool) and the 90% cap on a card or on
what an integrated GPU may borrow. One not read yet (an admitted open, a reservation, a launch
before its first sample) counts at its whole budget instead, so two decisions back to back can't
both take the room it is about to fill. Once read, a program's later unknown GPU reading (N/A from
the driver) counts nothing beyond the card's own reading, which already holds its use. A program's
open that fits is never held back by a heavy run's age; age orders heavy runs among themselves. A
reading taken while a program is still loading its file counts low, and nothing covers that. An open
needs its file's measured peaks with no margin added, else the profile's seed, as a heavy run needs
its job's.

An agent's open waits in the queue and, once admitted, the program's hold takes the row over under
the same id, so it counts once with no gap. An open admitted after its call answered checks again
that the agent still may, and settling marks the thread before anything waits, so either nothing
starts or settlement finds the program. A person's open is never queued: it is reserved in the same
transaction that finds it fits, before any working copy is touched, or refused with the holders,
which the client words as "Open anyway?". Restores, starts after a crash and Move into T3 are never
refused.

GPU memory is a second budget, against the roomiest card, since a program's card isn't known. NVIDIA
is read through `nvidia-smi`, which lists graphics clients as well as compute ones, not NVML through
FFI, whose wrong struct layout would crash the server; a failed or partial reading is unknown, never
zero. AMD and Intel use DRM fdinfo with card totals from sysfs.

A machine is unified when it has a GPU and all are integrated, since beside a card a program may be
on either; a GPU T3 can't classify counts as a card. There the GPU need, less the free part of a
large reservation, counts against RAM. The kernel charges GPU buffers to no cgroup, so a heavy run's
are read per process and added to its cgroup's use, and the heavy-run slice's limit doesn't cover
them. Memory a program lends the GPU can be in both its figures, which overestimates, the safe
direction. A reservation smaller than the borrowing limit, or beside an unknown one, is ignored,
because amdgpu prefers its reservation only when that is at least as large. Only the borrowing limit
reads as short of GPU memory: every other shortfall is RAM, and freeing RAM wouldn't raise that
limit.

amdgpu doesn't tell an unprivileged reader it drives an APU before kernel 7.0's `uma` folder, so the
kind is inferred from which files the driver publishes, and Settings says when only the size of the
GPU's own memory was left to guess by. New facts about a GPU go in optional fields of the memory
report, never a new value in an existing literal, because older clients decode it too. Only NVIDIA
graphics cards are proven on hardware; no unified machine is.

## Registered MCP and grants

A profile's MCP command ([`programMcp.ts`](../../apps/server/src/hostedProgram/programMcp.ts)) is
served through T3's authenticated MCP endpoint as `<profile>-hosted` and `<profile>-master`
([`ProgramMcpProxy.ts`](../../apps/server/src/hostedProgram/ProgramMcpProxy.ts)) on
every provider ([Providers](./03_providers.md)). `initialize` and the lists come from a capture,
which runs the MCP command in the background as soon as it is confirmed or changes, even with Allow
agents off; one already confirmed when the server starts is captured on first use. An unconfirmed
MCP never runs, capture included. A tool call starts the session's own server only under a live
grant (the program running for the thread, and for a master only the session that opened it), and
one event ends every matching server whenever access ends. Calls in flight recheck the MCP's
revision and the grant under the proxy lock. The credential picks the session and T3's records pick
the port: nothing a caller sends selects a program.

## Agent tools and the agent lock

The `program_*` tools reach the service by profile id through
[`ProgramAgents.ts`](../../apps/server/src/hostedProgram/ProgramAgents.ts); `blender_*` stay as
Blender's aliases until evals show agents use `program_open` as reliably. They are thread-only, so
outside MCP clients can't reach them. With Allow agents off, status names the profile's programs and
nothing an agent could use. Plan mode allows only looking: status and screenshots here, and only
the profile's read-only tools through its registered MCP, on every provider.

- A screenshot is a single new frame from the helper, never the stream's last, so it is current with
  nobody watching.
- Agent input, a saving quit and every call to a registered MCP, read-only ones included, hold the
  agent lock. Calls to Blender Lab's MCP are the exception: its code runs outside the proxy lock and
  the add-on reports when it acts. T3's window close for a program without a quit hook only waits
  its turn with input.
  While the program reports the lock, viewers' held keys are let go first, and viewer input and
  takeovers are refused as they are sent, not as they are queued.
- Calls take turns per program and recheck access when it is their turn. Keys are sent as a plain US
  keyboard types them, so T3 switches the helper's keymap for the call and back after.

## The hidden display

The helper ([`native/hidden-display`](../../native/hidden-display)) runs a headless labwc per program.
An X11 program gets labwc's XWayland display, no `XAUTHORITY`, and a runtime dir with no Wayland
socket, so GTK and Qt really land on X11. labwc is kept from publishing its display into the
person's session. With audio on, the program gets the person's PipeWire and Pulse sockets and nothing
else of their runtime dir. A profile asking for a private session bus gets a `dbus-daemon` of its
own for the program's lifetime, or the launch fails: never the person's bus in its place.

A window rule (title and app-id match, the same in labwc and the helper) picks the main window;
dialogs are never made fullscreen. Wine hangs a window made fullscreen as it maps, so TouchDesigner
goes fullscreen after it appears. TouchDesigner runs in the person's own Wine prefix, where its
licence lives, so it shares their preferences and startup components, and an MCP inside it is
reachable by any local process, outside the agent lock and Allow agents; Settings says so. FreeCAD
must never get `--single-instance`, which hands the file to the person's desktop FreeCAD.

### A Wine program gets a desktop of its own

Every Wine program in a prefix shares one wineserver and one default desktop, bound to the X display
of the program that started it. A second program in that prefix on another hidden display is handed
the first one's desktop window and exits on X's BadWindow. So a Wine profile (`launch.wineDesktop`,
on by itself when the command runs `wine` or `wine64`) starts each instance in a named desktop of its
own, sized to its display: T3 puts `explorer /desktop=` into a Wine command (replacing one the
command names itself, which every instance would share), and a launcher that
runs Wine itself gets the desktop in `T3_WINE_DESKTOP` and must pass it on. A desktop's name never
holds a comma or a space, which Wine's `/desktop=` cuts at.

That desktop is the program's only X window, so the helper takes it as the main window beside the
profile's rule, which still finds the program's own windows when a launcher ignores the desktop. Wine's
app id says little (TouchDesigner's Wine gives every window the same one, the desktop's included),
so a Wine program is matched by title. Its
title names only the desktop: the program's title, unsaved marker included, is drawn inside it, so
unsaved is unknown and no title says which file is open, and another thread can't join it.

A program starts at the size the last pane on this server asked for (1280x720 before any has).

A Wine desktop's size is its display mode. When the X display changes size, Wine rebuilds its
display list and puts the desktop back to its stored mode, the launch size unless something set
the mode since. Wine 11 also sizes the desktop to its X window, so which lands last decides the
size; Wine 9 and 10 only reset. `explorer /desktop=` run again does resize Wine 9's desktop, but
its window isn't redrawn until the display changes size again, so T3 doesn't use it.

So the helper writes the display's size to the file `T3_DISPLAY_SIZE_FILE` names, and T3's
`t3-wine-fit.exe` (`native/wine-fit`, beside the helper) sets the desktop's mode to it, which also
stores it: on Wine 11 the desktop ends at the pane's size. Wine 9 often refuses the size, its mode
list rarely following the display, and keeps its launch size. Wine 11 lists a portrait display's
size swapped unless `HKCU\Software\Wine\Explorer\Desktops\Default` is landscape, so the fitter
writes one when the prefix has none (winecfg's virtual-desktop size; it only lists modes).

Wine never resizes the windows inside a desktop, so the fitter also keeps the program's main
window covering it, without a frame. A Wine command's program starts through it; a launcher gets
its path in `T3_WINE_FIT` and must start the program through it itself. It needs MinGW to build;
without it T3 ships none and Wine programs run unfitted.

## Blender

Blender is the one profile with T3's extension, so the rest of its behaviour is its own.

### The viewport window is found by its title

The helper makes fullscreen every window whose title contains "3D Viewport" and streams the display
while the first of them fills it. It streams the display, not the window, so Blender's other windows
float in front and take input, as on a desktop
([`display.rs`](../../native/hidden-display/src/display.rs)). Blender's main window must never show,
which is also why Blender keeps its hooked quit: its own prompt would never reach the stream. Blender
names a window "3D Viewport" only while it holds a lone 3D view, and a split may lose the title for
good, so the add-on splits off the Timeline only once T3 has confirmed it captured that window; once
captured, the helper keeps the window whatever its title becomes. T3 sends nothing that reshapes the
window once a quit is queued, since a Blender closing with a command unread can drop its last report.

### Its quits hold for images and catalogs

What Blender keeps is the `.blend` alone, so a close the person or a settle asks for is held while
Blender has unsaved image or asset catalog edits, and says which. The agent keeps its access through
a held quit, to save what holds it. A discard stops Blender only once Blender has said it is
quitting or saving that file; unheard, Blender stays open and the discard is reported unconfirmed. A
second discard that also goes unheard stops it, ended as a crash so its last autosave is kept. A
settle, archive or switch-off left unanswered is owed and runs again once that Blender answers
anything, unless the person or agent has used it since. Both choices of the save/discard dialog
carry the file it named, and the add-on refuses either if another file is open by then.

### A change on disk Blender didn't make

The add-on, not the server, decides whether the open file changed: T3's watcher only says the file
settled at a revision, and the add-on compares that with the revision it recorded on load and after
its own saves, on Blender's main thread, so a save in progress has recorded its revision first. A
timing guess either reloads over live work or misses a change. Reloads run only while a pane is on
screen or right before an agent's call, and keep the session's windows.

### Agents use only the official Blender Lab MCP

Agents reach Blender only through Blender Lab's own `blender-mcp`, served as `blender-hosted` and
`blender-master`. T3 doesn't ship its own code-running bridge: Blender Lab's tools, docs and sandbox
are what agents are tuned against, and a second bridge would be a second port to secure. A working
Blender listens on a private port of its own launch; a master's agents reach it only through relays
T3 opens per agent thread and session ([`portForward.ts`](../../apps/server/src/hostedProgram/portForward.ts)).
The person's own `blender` entry and desktop Blender are never touched.

Agent access lasts only while T3 holds the control connection, Allow agents is on, and the launch
file is still the open file. Once any of those ends, access stays ended until that Blender restarts
([`controlAddon.ts`](../../apps/server/src/hostedProgram/controlAddon.ts)). Do not add a path that
grants access again in place; every such path was a way to hand the agent a file the person opened.
A grant lasts for its launch, not the session that asked, since provider sessions end whenever a
thread idles.

### The OS-account check, and why versions are pinned

Blender Lab's listener is plain loopback TCP with no authentication, so any process on the machine
could run Python in the person's Blender. The owner of a connection's client end is read from
`/proc/net/tcp` and `/proc/net/tcp6` by two implementations that must keep the same rules: the
add-on's ([`agentGuard.ts`](../../apps/server/src/hostedProgram/agentGuard.ts)) and the server's, for
connections T3 relays ([`loopbackPeer.ts`](../../apps/server/src/hostedProgram/loopbackPeer.ts)). Our
end is found by the accepted socket's own inode. The client end must be exactly one row, established,
with a nonzero inode and our uid, twice; a table with any row that doesn't parse proves nothing, and
an orphaned socket lists uid 0 and inode 0. A socket the owner hands over on purpose (`SCM_RIGHTS`),
or a proxy the owner runs, is outside the check.

Blender Lab is never in T3's settings copy. Each launch that may grant an agent gets its own checked
snapshot of the person's copy; a startup script T3 writes strips any Blender Lab entry from the
settings and leaves proof it ran, and the add-on grants nothing without that proof, if a Blender Lab
module was already imported, or if a listener already runs. Once granted, it replaces two functions
Blender Lab's `poll()` looks up by name: accepting applies the check above, and before agent code
runs it reads what T3 has sent and runs nothing if access ended. After the code it tries to push an
undo step, which is what marks the file unsaved (the data API alone leaves it clean), plus another
when a deferred part can change the file, and tells the agent when it can't confirm undo or the
unsaved state. Only Blender Lab's renders count as read-only.

Because the guard reaches into Blender Lab's internals, nothing is enabled unless the snapshot's
manifest version is in `TESTED_BLENDER_LAB_MCP_VERSIONS`. When Blender Lab releases a version, check
that the internals the guard patches in
[`agentGuard.ts`](../../apps/server/src/hostedProgram/agentGuard.ts) still mean what it assumes,
and only then add it.
