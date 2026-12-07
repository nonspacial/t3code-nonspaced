# Hosted Blender

A hosted Blender is a Blender the server runs on a hidden display for one thread, streamed to the
Blender pane and reachable by that thread's agent. Three decisions span the server, the provider
adapters and the Blender process, and are easy to undo by accident.

Blender's launch command, window title, file extension, working-copy and backup names, recovery
files, minimum version, registered MCP environment and Codex instruction text are read from the
shipped Blender profile in [`blenderProfile.ts`](../../apps/server/src/hostedBlender/blenderProfile.ts),
checked by `HostedProgramProfile` in contracts. Change them there, never as a second copy in the
service.

Hosted Blender is moving onto hosted programs, Blender first. No file is moved at upgrade: new
recovery copies and launch folders go under `hosted-programs/blender/` in T3's state folder, while
what builds before that kept under `hosted-blender/` is read where it is and changed there until
removed, so a copy's file and its record never end up in different folders. Where both folders
hold a copy of one file (a downgrade and upgrade between them), the newer is offered and neither
is removed until it is discarded. Held-copy records stay in `hosted-blender/working-copies/` while
an older build may still run: both builds hold a copy at the same `.t3/held-working-copies/<id>/`
path, and one that couldn't see the other's record would hold over it. Workspace names don't
change. Settings are stored under `hostedPrograms` and, kept in step, under Blender's old keys,
so a downgraded build reads the same choices; a policy naming an old key manages the new one. A
server keeps `hostedBlender.*` and `/api/hosted-blender-stream` for older apps; clients use the
hosted-program names only on a server whose `hostedPrograms` capability says it serves them.

## Threads own them

A working Blender belongs to one thread: it quits when that thread settles or is archived, when T3
shuts down, or when the user or agent quits it. A master Blender is the one exception, shared by
the threads that chose its master file and kept until the last of them leaves (and then only if
it has nothing unsaved). `blender_start` only makes the thread's master known, so the pane can offer it: a
known master is not a member of, moved with, or relayed to any master Blender until an open
chooses it, so it never keeps one running or counts at settle. Every other ending (T3 stopping, Hosted Blender switched off, a crash)
ends it like a working one, and its recovery copy belongs to the master, not a thread: one copy,
under the master file's real path, that any thread whose master is that file reopens or discards.
Deleting a thread ends its Blender, then removes the copies it kept, which
nothing could show again; a master's copy is never the thread's. Agent access is narrower still: it lasts only while T3 holds the control
connection, Allow agents is on, and the launch file (the working copy, or the master) is still the
open file. Once any of those ends, access stays ended until that Blender restarts
([`controlAddon.ts`](../../apps/server/src/hostedBlender/controlAddon.ts)). Do not add a path that
grants access again in place; every such path was a way to hand the agent a file the user opened.
A grant lasts for its launch, not for the session that asked: provider sessions end whenever a
thread idles, and the thread's next session must reach the same Blender. The gate per session is
T3's own: a working copy's agent reaches it only through the Blender Lab server T3 runs for that
session, and a master's only through relays, one per agent thread and session, opened for a
current session and closed when that session's access ends. With no agent thread, nothing listens
for a master's agents.

A file opened as it is (not as a working copy) in a program without Blender's hook is the second
exception, whatever the profile's default: every thread opening it so joins the program the first
opened, while that program still has that file open (without a hook, while its main window's
title, as the profile's rule names it, still names the whole file name, read by the same
format and marker the unsaved read uses, or, while its title has named no document yet, its
launch file for a short while), and it publishes its state to each and counts once. Blender's hook saves, quits and switches files for one thread, so Blender keeps one
thread per file and shares only through its master. A thread's quit, settle or delete only takes that thread out; the thread
that started it passes it on, launch record and agent access included, so a crash after keeps its
copy for a thread that still exists. The launch record is written whole from the instance by one
writer, so a start's pid never brings back an owner that left. The last to leave closes it as a
settle does, at its own prompt even when deleted: the file is the project's own, not a thread's.
A working copy, or the agent's own launch, is never shared, and a folder project (never copied)
or an empty start is opened as it is. Every open without `workingCopy` follows the profile's
default, the person's included: Blender's makes a copy. A file named as the thread's copy, or
recorded as one, opens as it is only once it is put back if held and found to be a file of its
own, never a link to its master, checked under its lock before any open follows its name. Opening
a recorded copy makes it the thread's copy-back target in its program, published in the thread's
state among `copyTargets` with its master, and its master the thread's in that program, in place
of one chosen before. The thread leaves its old master in that program only once every start check has passed, just before the copy starts
(a master without a hook is closed as a settle closes it, when its title says it is saved), and
the open is refused if it can't; a master the person chose meanwhile stands, and the copy closes
again (`otherFileOpen`); the
target changes only once the open is accepted, under the claim lock copy-back's rename takes,
which checks the target again.

## One program of each profile per thread

A thread runs at most one working program of each profile, several profiles at once (Blender and
FreeCAD side by side); a second file in the same profile is `otherFileOpen`. The thread's state
itself is always Blender's, and every other program has its own full state under `others` (running,
the copy its last run left, or a failed start), naming its `program` and the hook messages it
answers. Apps from before this, Blender-only, read only the state itself and stream on the older
route, which attaches to Blender alone, so they never show another program as Blender. Each program
streams on its own route, `/api/hosted-program-stream/<profile>/ws`. Quit, Reopen and Discard act
per program (a kept copy names its own), and settle and delete end every program the thread runs.
A thread has one master and one copy-back target per program, so opening a working copy in one
program never takes another program's copy-back or closes its master. Blender's master is the one
the master stream and the Master side show.

When the hardware encoder refuses a session (before encoding a frame), the helper falls down its
order (NVENC, VA-API, x264, openh264) and says `encoder` with `software`; the program's state and
its stream's stats then carry `softwareEncode`. Every resume tries the first choice again, since a
paused program gave its session back.

## A finished thread's working copy is held, never left

`blender_start`, and any open asking for a working copy, records each copy it makes (its thread,
its program, its master by real path and revision, its place) in T3's state, beside the recovery copies but not as one: a recovery copy is unsaved work
over a file, a held copy is the file itself, so neither's lifecycle fits the other. Only a copy
T3 recorded is ever moved or deleted, and only while it is still a regular file with one name,
named and placed as that thread's copy of that master; anything else stays, and Settings says
so. T3 can't tell a file the person saved under that name from Blender's own save of the copy.
Copies made before the record existed are never imported.

Its thread settling or being archived holds it once the thread's Blender has really ended,
and so does any later end of a Blender of a thread still finished (however long a held close
keeps it open, and never while a Blender released at shutdown may still write it), then its
`.blend1` backups removed. The record stays in T3's state, but the file is held in the
workspace's own `.t3/held-working-copies` (so T3 creates `.t3/` in a person's project root; its
`.gitignore` of `*` keeps it out of git, and out of file search only in a git repository: the
Files panel lists it dimmed, and `git clean -fdx` deletes it), never on the OS drive the state is
on. Storage cleanup keeps a worktree whose held folder has anything but
that `.gitignore`, under every keep rule, since git status can't see it. A scene can be
gigabytes, kept 30 days per finished thread. The record names where it is; one with no place is
beside the record, as earlier builds held them. T3's lock doesn't stop another program (a
desktop Blender) saving that path, so the copy is never deleted by name: it is renamed into the
held folder, which takes whatever is there at that instant, and put back by hard link or, on a
drive with none (exFAT, FAT32, many SMB mounts), by claiming the name with an empty file made only
if nothing has it and renaming the copy over that; the record stays `returning` until the held
name is gone (a second name would make the copy "linked" and never held again). An empty file a
crash left at the name is taken as T3's claim and removed: an empty file is no one's work. Only
across a mount inside the workspace (EXDEV), with no known workspace, or with a `.t3` or held
folder that is a symlink at all, is it held in T3's state instead: copied through a synced
temporary name, then the project's file renamed aside
in its own folder (the record names the aside, and only a named one is ever put back) and removed
only if it is still the file that was copied. Removing a held copy removes its file and partial,
then its folder only if empty. A save that slipped in goes
back to its place, never over a file there, and nothing is held; with a file there, it stays
aside and Settings says where. The record says which way a move was going, and whatever acts
on a copy next (a start, an open, a hold, an answer) first finishes it from the side that is
whole, removing only T3's own files: a file set aside goes back first, as the newest the
project had, and the copy is held again later. Under the copy's lock nothing is mid-move, so a
state left between two is a write that failed. Each copy's moves run under a lock of its own, by path,
which every open of a recorded copy takes too, so an open during a move waits for it and acts on
what it left. Opening the thread's Blender (the pane shows its held copy as a kept one) puts it
back the same way, which never replaces a file that took its name. Delete and Keep name a hold
by when it was held, so an answer to an earlier hold never reaches a later one. The master "moving on" is its revision (as the
reload watcher reads one) differing from the one recorded at hold, read only when it costs
nothing (start, a thread opening or saving that master, Settings, the daily pass); nothing
watches it. The daily pass, the only timer, also deletes what is past 30 days and what a
deleted or missing thread left, and forgets a copy whose file is gone only while its workspace
root and master are there: a drive not mounted looks like a removed worktree, and an empty mount
point like an emptied folder, so those records wait for the drive or the 30 days. A held file
can't be opened, chosen as a master or started by an agent. Agents can't delete held copies.

Whole-file copy-back takes the thread's copy-back target in the program the request names (Blender
without one), running or not, named by the request, which is refused (`copyNotCurrent`) once that
program's target is another copy, or the copy isn't that program's; it replaces the copy's master with
the copy as saved: staged beside the master and renamed over it, one master at a time in
the queue master opens wait in, with the last checks and the rename under the claim lock no open
passes. The program with the copy open must have said it is saved, before staging and again before
the rename; nothing said yet counts as unknown. A program without Blender's add-on or a hook
reporting state can't say what it has open, so copy-back from it needs the program closed: while
the thread runs any of it, the answer is `programOpen`. A save of the copy meanwhile (its revision moved
between staging and the rename) leaves the master as it was and says so (`copyChanged`). It goes ahead only while the master is still the
revision the copy was made from (or last copied back over); otherwise, or when the record has none,
it answers `masterChanged` naming the master, the copy and the revision there now, and replaces
only that revision of that copy's master once the person agrees, so a change they made meanwhile
is never overwritten unseen. The revision it records afterwards is the installed file's only if
that is still the file it staged; a save landing straight after leaves none, so the next copy-back
asks. A hosted program with the master open refuses it, since its next save would undo it.
Blender's object-by-object copy-back stays the agent's, through its hook. Without a hook a
program can't restore kept changes, its own or its master's: Reopen with restore answers
`restoreUnavailable` with where the kept copy is, rather than opening the file as saved.

## A quit is one record

Every quit T3 sends the add-on (the person's discard, a held or plain close, Save and quit, a
master's quit-if-clean) carries a request id, and the add-on names that id on every answer about
it. The server keeps one record per quit (`QuitRequest` in
[`HostedBlender.ts`](../../apps/server/src/hostedBlender/HostedBlender.ts)): its kind, who asked,
the file it named, its deadline, its phase and what Blender has said of it. An answer to a quit
no path still waits on changes nothing, so Blender refusing an earlier quit as expired never
settles a retry. Whether Blender stays open, a close is owed, a discard counts, and whether the
run ended closed (its copy kept) or stopped (nothing kept) are read from those records, in one
place each; a flag beside them is how the paths drifted apart before.

Only the person's own Quit without saving, a discard, ends a run without keeping its unsaved
work, and a discard of changes restored from a copy removes that copy too; every other quit without saving (an agent's, or a one-click quit of a file the client last
saw clean) is a close, so what Blender reports as it quits decides what is kept. What is kept is
the .blend alone, so closes the person or a settle asks for are held while Blender has unsaved
image or asset catalog edits: Blender stays open, the quit says which, and the running state
keeps saying so until they are saved, so a held settle isn't silent. The agent keeps its access
through a held quit, to save what holds it: the add-on ends the grant itself as it begins to
quit. Save and quit first saves the images as Blender's own quit does (and the save writes the
catalogs), and is held only by an image it couldn't save, which it names. Only the discard, a
deleted thread and T3 stopping don't ask.

A held close or a discard carries T3's deadline, and the add-on refuses one it reads after it: a
Blender busy past it (a render, a long load) is left running, never stopped, and nothing T3 gave
up on runs later. The add-on answers a quit it takes at once, before ending the grant (which can
record agent work as undo steps, slow on a large scene), so T3 never reports as unanswered a
quit Blender goes on to carry out. A settle, archive or switch-off left unanswered is owed: it
runs again, still held, once that Blender answers anything (at once if it already answered while
T3 was giving up), unless a pane shows it or the agent acts in it by then. The retry first checks
that the thread is still settled or archived, or Hosted Blender still off; opening or reopening
that Blender, switching Hosted Blender back on, or granting an agent access to it cancels the
owed close. A quit that leaves Blender open sends again the window words it held back while it
was queued: the viewport handshake, the Timeline and the display. No agent tool can reopen or
discard a copy, so the agent's next `blender_start` of a working copy with a waiting copy
restores it rather than refusing.

Both choices of the save/discard dialog carry the file it named, and the add-on refuses either if
Blender has another open by then, so a file opened from Blender's own menu is never discarded or
written under another's name; the dialog keeps the file and Blender it opened for, and asks
afresh when either changes. A discard runs beside the client's per-thread command lane, so a
Save and quit stuck in a busy Blender can't hold it. At its deadline it stops Blender only once
Blender has said it is quitting that file, or is saving it; unheard, or unsendable because the
control connection dropped, Blender stays open and the discard is reported unconfirmed. A run
counts as discarded only once Blender has taken the discard; an exit before that, a crash or a
second unheard discard that stops it, ends as a crash: its last autosave is kept, and only
Discard on that card, naming the file, removes it. A settle waits on a Save and quit Blender has
begun however long it takes; one still queued by the deadline is left to run. Only T3 stopping
and a deleted thread stop a Blender that doesn't answer.

At shutdown, a Blender that has said it is saving or quitting is released, never killed while it
writes what may be the only copy of its latest work: the helper is told to `detach` (Blender dies
with the helper, so the helper stays until Blender exits, whatever T3 does), its handle is
unref'd so the server's exit signals nothing in its process group, and its launch folder stays
for the next start. That start never signals it for two hours: its salvage waits for it to exit,
beside the service, reading only its processes' own `/proc` entries every few seconds and
walking `/proc` again only when one of them is gone. Meanwhile the file it has open stays claimed,
by its real path, for every thread and the master: an open of it, or a Reopen of the copy it is
writing, fails at once saying Blender is still saving, rather than waiting or starting a second
Blender on the file. One still running after two hours is stuck: it is stopped then, and its
salvage keeps whatever copy or autosave it left.

## A control hook speaks a core protocol; T3 falls back for the rest

A profile's hook is a plugin inside the program, loaded by the profile's `hook.plugin.arguments`
(only a shipped profile's may name `{plugin}`, the file T3 writes for it; any other names its own
path, and T3 refuses one that doesn't). Its profile lists in `hook.supports` the core messages it
speaks; T3 sends it nothing else, and does the rest as for a program without a hook, so a hook
with only `state` and `save` is saved through its hook and closed by its window's close request.
Every quit path asks `supports` for `quit`, never whether a hook exists. Blender's add-on is the
first hook; its viewport handshake, Timeline, view links and hits, agent grant and guard and Move
into T3 are its extension, which only shipped profiles have
([`controlHook.ts`](../../apps/server/src/hostedBlender/controlHook.ts)).

What a plugin author needs, Blender's add-on aside (it gets `--t3-control` and older quit fields):

- **The socket.** `T3_CONTROL_SOCKET` in the program's environment names a Unix socket path; the
  plugin listens there and T3 connects once. The variable reaches every process the program
  starts. Each side sends one JSON object per line. The plugin's first line is
  `{"type":"hello","pid":<its pid>}`.
- **Answers.** T3 keeps what it asked the hook by id and kind while it still waits on it; an
  answer to anything else (an id it never sent the hook, one it has stopped waiting on because it
  was answered, timed out or given up on, or one of another kind) is dropped. Each wait is T3's own and bounded (20 seconds): past it T3 reports
  what it can't confirm and leaves the program running. T3 never stops a program on its hook's
  word alone: one that said it is quitting and doesn't exit is reported as still quitting.
- **`state`.** Sent whenever it changes: `{"type":"state","filepath":<open file, "" for none>,
  "dirty":<unsaved>}`, with `quitHeld` (`images` or `catalogs`, what holds a close) and `loadedAt`
  (epoch ms of the last load) when known; with `reload`, `stale` and `staleBlocked` too. Other
  fields are Blender's and ignored from anyone else. Until the first report on a connection, and
  once the connection is lost and the program stays open, unsaved is the title marker's word or
  unknown, and nothing is said to hold a close.
- **`save`.** T3 sends `{"type":"save","id":n}`. The plugin saves the open file in place and
  answers `{"type":"saved","id":n,"filepath":...,"dirty":...,"quit":false}` (a `saved` without
  `quit:false` answers only a Save and quit), or
  `{"type":"saveFailed","id":n,"reason":"saveFailed"|"changedOnDisk"|"openFileChanged"}`. A save
  made in the program is the same `saved` without an id, taken only from a hook that declares
  `save`. No answer in time, or the connection gone, is reported as a save not confirmed.
- **`quit`.** T3 sends `{"type":"quit","id":n,"kind":k,"deadline":<epoch ms>}`, with `filepath`
  (refuse it if another file is open: `discardRefused` for a discard, `quitFailed` with
  `openFileChanged` otherwise) and `hold` (stay open while what holds a close is unsaved, answering
  `quitFailed` with `images` or `catalogs`). One read after its deadline is refused with
  `quitExpired`, since T3 has told the person the program stays open. Kinds: `close` and `discard`
  are answered `quitAccepted` at once, then `quitting` with the file and its unsaved bit as it
  begins to quit; `saveAndQuit` with `saving`, then `saved` (it then quits) or `quitFailed`;
  `quitIfClean` with `quitRefused` when anything is unsaved, otherwise as a close. A discard
  counts as confirmed only by `quitAccepted` for that discard.
  `{"type":"cancelQuit","id":n}` withdraws one not yet carried out: answer `quitCancelled`. Every
  answer carries the quit's `id`. Unanswered, or taken and never finished, T3 says so and leaves
  the program running; a discard it never confirmed never stops it, however often it is asked.
  Only T3 stopping or a deleted thread stops it.
- **`reload`.** When the open file settles on disk T3 sends
  `{"type":"diskChanged","path":<its real path>,"revision":<"dev:ino:size:mtimeNs:ctimeNs" of a
  stat, or null>,"reload":<a pane shows it>}`. The plugin compares that with the revision it
  recorded as it read the file and after its own saves; a different one is a change it didn't
  make. Before reloading it stages unsaved work in its TMPDIR as `t3-reload-<n><extension>` (one
  of the profile's extensions) beside its note `t3-reload-<n>.t3-note.json` holding
  `{"filepath":...,"op":"reload"}`, sends
  `{"type":"reloading","copy":<that name>,"filepath":...}`, reloads, then sends
  `{"type":"reloaded","kept":<it staged work>}`. T3 keeps the staged work as the file's copy,
  as that program's; the end of the run, and the next start's salvage, keep what T3 never got to,
  but only work whose operation could replace unsaved work: a reload of a hook that reloads, or
  a restore T3 sent with `replace:true` (recorded before it is sent). Without a pane,
  the plugin reports `stale` and reloads once `reload` is true; `panesHidden` takes that back,
  and `{"type":"checkDisk"}` asks T3 to look now.
- **`restore`.** T3 sends `{"type":"restore","id":n,"path":<copy>,"filepath":<file it is of>,
  "replace":<may replace unsaved work>}` and waits for
  `{"type":"reply","id":n,"result":{"outcome":...}}`: `restored` (with `loadedAt`, and with
  `copy` naming the work it displaced, staged as a reload stages it with the note
  `{"filepath":...,"op":"restore","id":n}`, only when `replace` was true), or `otherFile`,
  `unsaved` or `failed`, leaving the program as it was.
- **`agentAccess`.** Blender's add-on is granted its listener by its own rules (an agent's working
  copy, a master's relays). Any other hook that declares it is told `grantAgentListener` or
  `stopAgentListener` as it connects and whenever its profile's "Allow agents" changes; a program
  without one keeps its own port open, which the switch's text says.

## A program without a hook is closed as its ✕ closes it

A program whose profile names no hook, or whose hook can't quit it, can't be told to quit or
discard (nor saved, without `save`). T3 asks its main window to close through the helper's
`close`, the request labwc's ✕ makes, so the program's own
save prompt appears in the pane and the person answers it there. The close only ever goes to the
main window: one sent to a prompt would answer it. Nothing replies but the helper saying which
window it asked, so the quit record hears the rest from the window list and the exit. labwc
reports a window closed when it unmaps, so only the exit says the program ended.

Such a close is sent once and runs on nobody's clock: a settle never resends it. A program with a
window is never stopped, except by T3 stopping or a deleted thread, which record that T3 stopped it;
one left running with no window, closing or not, is stopped as a crash after a grace a window coming
back starts over. A clean exit counts as T3's close while that close is in effect: a prompt answered
stays the close however long the program then takes, until the person acts in the pane again. Only
an exit T3 heard counts, and the launch folder's outcome is rewritten from the close at every
change, so a start after T3 dies reads what T3 knew. Unsaved comes only from the title marker of the
window the profile's rule names, or is unknown, which never counts as clean. Blender keeps its
hooked quit: its main window stays minimized, so its own prompt would never reach the stream.

## The viewport window is found by its title

The hidden display helper makes fullscreen every window whose title contains "3D Viewport"
(the Blender profile's window rule, [`blenderProfile.ts`](../../apps/server/src/hostedBlender/blenderProfile.ts)) and streams the
display while the first of them fills it. It streams the display, not that window, so Blender's
own windows (render view, file browser, Preferences) float centred in front of the viewport and
take input, as on a desktop: labwc's config gives them a close button, fits them inside the
display again whenever the pane resizes, and never raises the undecorated viewport over them on a
click ([`display.rs`](../../native/hidden-display/src/display.rs)). Blender's main window, the
first window it maps, must never show: the helper keeps it minimized and streams nothing while
it isn't. With a window in front, Blender's picture of the 3D view alone isn't what the pane
shows, so the add-on makes none and Screenshot & annotate freezes the pane's own frame, without
hits. Blender gives the viewport's title only to a window holding a lone 3D view; split, it may become "Blender"
(on 4.5 even a split made before the window is shown does, so it is never made fullscreen), and
removing the strip doesn't give it back. So the control add-on opens each viewport window as a
lone 3D view and adds the Timeline strip only once the helper has it. Every window with that
title is made fullscreen, selected or not, so the window's size alone can't say the helper chose
it. While T3 is connected, the add-on closes every other viewport window, announces the new
one's number and opens it only once T3 answers `viewportExpected`, so the next `windowCaptured`
T3 hears is that window's; without T3 it opens at once. T3 answers `viewportShown` once it has
that capture, and the add-on splits only once T3 has also said the capture's mode with
`display`: an output size its window fills, or the whole output. Unknown, it waits; a window
that never fills the output stays whole and capturable. T3's words that shape the window go out
one at a time, the Timeline's read as it is written, and none once a quit is queued: a Blender
that closes with a command unread can make T3's end of the socket drop its last report. A quit
that leaves it open sends again what it held back. Once captured, the helper keeps the
window whatever its title becomes. Screenshots, marks, view capture and view links read the 3D
view's own area and region, never the strip's; the stream and the pane's size follow the whole
window.

## A change on disk Blender didn't make

The add-on, not the server, decides whether the open file changed. T3's watcher only says the
file, by its real path, settled at a revision (as previews read one, never the bytes); the add-on
compares that with the revision it recorded itself, before reading the file (`load_pre`) and after
its own save (`save_post`), and checks the disk again right before it loads. It answers on
Blender's main thread, so a save in progress has finished and recorded its revision first; a
timing guess either reloads over live work or misses a change. A copy restored over the same file
keeps that baseline, since the file wasn't read again, and a file deleted since it was read is a
conflict for saves T3 starts, which refuse rather than write an older state over the file.

Reloads run only while a pane is on screen (the server takes a held one back once none is, and
a pane attaching in a background tab says so before capture starts) or right before an agent's
call. A stale scene that can't reload yet answers the agent's call with why, and runs nothing.
A reload keeps the session's windows (`load_ui=False`), so the viewport window and its view stay.

Unsaved work goes first to Blender's own autosave, which carries the file's path so restoring it
saves to the file. Blenders before 5.2 have no operator for that: their copy is saved as-is and
the path set in its FileGlobal, found through the file's own SDNA. Either is staged in the
launch's TMPDIR beside a note naming its file, before the load, so a server that dies first
leaves it for salvage; the server writes its record, moves it, then drops the note, and offers
it only once all three are done. A save retires a copy only once the scene holds its work: one
a reload or a restore displaced never did, until it is restored and not reloaded since.

## The stream's window and acks change together

The server keeps a few frames per viewer unacked and sends nothing after a keyframe until that
keyframe is acked ([`ViewerFlow.ts`](../../apps/server/src/hostedBlender/ViewerFlow.ts)); the
client, web and mobile alike, acks every frame it receives once its decoder can take more
([`stream.ts`](../../packages/client-runtime/src/hostedBlender/stream.ts)). Change one only with
the other: an ack the client folds into another takes a slot out of the window for good, and a
delta it drops smears the picture until the next keyframe, which the encoders send only on request.

## Agents use only the official Blender Lab MCP

Agents reach a hosted Blender only through Blender Lab's own `blender-mcp`, added per session as
`blender-hosted` and `blender-master` ([`hostedBlenderMcp.ts`](../../apps/server/src/provider/hostedBlenderMcp.ts)).
T3 serves both over its own authenticated MCP endpoint
([`HostedBlenderMcpProxy.ts`](../../apps/server/src/hostedBlender/HostedBlenderMcpProxy.ts)), so a
session that never touches Blender starts no Python: `initialize` and the lists are the official
server's own answers, read by setup when it checks the server (kept per installed build, never
edited). A tool call starts the session's own `blender-mcp` only while the session holds a live
grant for that role, and that server ends with the grant or the session. The credential picks
the session, and T3's records the port; nothing a caller sends selects a Blender, and no port
reaches the agent: a working Blender listens on a private port of its own launch.
T3's own tools cover lifecycle (`program_*`, and the `blender_*` names that are their aliases for
Blender's profile) and never run
Blender code. T3 does not ship its own code-running bridge: Blender Lab's tools, docs and sandbox
are what agents are tuned against, and a second bridge would be a second port to secure. The user's
own `blender` entry and their desktop Blender are never touched.

## Any profile's MCP is served the same way

A profile's MCP command ([`programMcp.ts`](../../apps/server/src/hostedBlender/programMcp.ts)) is
served through the same proxy as `<profile>-hosted` and `<profile>-master`. What differs from
Blender's:

- The capture is taken when a profile's MCP becomes confirmed, when a confirmed profile's MCP
  command, variables or MCP path setting change (T3 follows the live profiles and settings), and
  when testing calls `captureProgramMcp`. On first use with none, or with the program it runs
  changed, it is taken then; a new capture ends the servers running the old one. It lives in
  memory, so a restart captures again on first use. An unconfirmed MCP never runs, capture
  included. `AgentProfiles` is fed from `HostedProgramProfiles`, which gives a profile its MCP
  there only while it is confirmed, program included (a `find` lookup, so done as it feeds);
  `mcpConfirmed` in `profileRoute.ts` is the one check registration and capture make, of the
  profile they hold: shipped, or a confirmation of this exact revision.
- The program's launch fills `{port}` with a loopback port T3 reserves, and the MCP command gets
  the same port, folder, file and instance id. There is no relay: the grant is the program
  running for the thread (its owner for a working copy, any thread using a master), and it ends
  when the program does.
- Only profiles whose MCP is confirmed register one, while their "Allow agents" is on. Profiles
  come from a live store: routes, backends and endings follow it, so a profile added or removed
  is served, or stops being served, without a restart.
- A master is granted only to the agent session that opened it for its thread, as Blender's
  relays are.

## Agents drive programs without an MCP through T3

The `program_*` tools reach the hosted program service by profile id through
[`ProgramAgents.ts`](../../apps/server/src/hostedBlender/ProgramAgents.ts); `blender_*` stay as
Blender's aliases until evals show agents use `program_open` as reliably. Constraints:

- A screenshot is the helper's single frame of the display (`captureFrame`), never the stream's
  last frame, so it is current with nobody watching. A window made fullscreen after it appears
  fills the display a moment after T3 counts the program as running, so a refused capture is
  retried briefly.
- An agent call that sends input or keys (`program_input`, a `program_quit` that saves) locks
  viewers out exactly as Blender's add-on reporting the agent at work does: held keys are let go
  first, and viewer input is refused as it is sent, not as it is queued.
- Keys are sent as a plain US keyboard types them, so T3 switches the helper's keymap for the
  call and back after; input calls take turns so one never restores the layout under another.
- With "Allow agents" off for a profile, status names its programs and nothing an agent could use.

## Profiles people and agents make

Shipped profiles are server constants; the profiles people and agents make, and people's
overrides of shipped ones, live in settings under `hostedPrograms.profiles` and `.overrides`. No
settings patch carries them: only [`HostedProgramProfiles`](../../apps/server/src/hostedBlender/HostedProgramProfiles.ts)
and the person-only `HostedProgramProfileConfirmations` write them (see
[Environment authentication](./04_environment-auth.md)). Constraints:

- An override is merged one group deep (`launch`, `window`, …): the fields it names replace the
  shipped ones and the rest follow T3's updates. One a T3 update leaves invalid falls back to the
  shipped profile and stays listed for Reset. It never names the id or the hook, which T3's
  extension code reads; neither may a made profile name T3's `{plugin}` file or an `extension`.
- A profile's revision hashes everything but its confirmation, so a change to `find`, a hook's
  arguments or its MCP command unconfirms it as surely as its argv or environment would. The
  confirmation also records the program `find` resolved to (absolute, since the helper starts it
  from its own folder), since the same `find` can name another binary later; launches of a
  confirmed profile run that program. One confirmed while `find` found nothing runs nothing, in
  any mode, until confirmed again. An override that changes nothing is refused: only Reset makes
  a profile T3's again.
- A profile's `launch.env` and `tempDirEnv` reach its program alone, through the helper's `--env`:
  never labwc, and never in place of the names the helper and T3 set themselves (the contract
  refuses those, `XDG_SESSION_TYPE` and `BLENDER_USER_RESOURCES` included, so Settings never shows
  a value the program doesn't get). Only a Blender launch passes `--user-resources`, so no other
  program gets Blender's settings copy.
- Only shipped profiles' `agent.instructions` reach agents' instructions: a made profile's text is
  never put in front of another agent.
- A shipped profile with T3's own extension (Blender) takes no override: the extension builds its
  launch, so an override would only misstate what runs. Blender's path stays its setup's.

## The tested mark is T3's word, not a boundary

A profile is "tested" when a launch of its exact revision and program (a built-in's path and
version, as its setup found them) showed a window its rule matched and then answered a close:
[`HostedBlender`](../../apps/server/src/hostedBlender/HostedBlender.ts) reports the test and
[`ProgramTestMarks`](../../apps/server/src/hostedBlender/ProgramTestMarks.ts) records it beside
the profile in settings. Any write that changes what the profile runs drops the mark. A built-in's
version is the one its setup found as that launch started, so an in-place upgrade never passes an
older run's test to the new build. Each mark names its own screenshot file; a replaced or cleared
mark's file is removed.

- Only what T3 sees itself always counts: the program's own prompt in its windows, or a clean exit
  while T3's close is in effect. A control hook's word (it is quitting, saving or held) counts only
  for a profile a person stands behind, shipped or confirmed: an agent's profile can name a plugin
  that agent wrote.
- The mark is T3's assertion for people reading Settings, never a permission. Nothing grants or
  refuses on it, and an agent in Full access can write the settings file directly, mark included.

Install with agent and Create with agent threads ([`HostedProgramSetup`](../../apps/server/src/hostedBlender/HostedProgramSetup.ts))
need Hosted programs on, since their agent works through the program tools. Each is recorded per
profile in settings until the thread is archived or deleted, Blender's install thread included,
so a second request from any device reopens it; Create matches the program's normalized name, and
its id never takes one a profile or another setup thread holds. T3 checks the program again as
each of the thread's turns ends, the person's turns included, since the install usually happens
in the turn after "go ahead"; settings are written only when what that check found changes.

- Only an unmodified shipped profile's install steps go to the agent as steps to run. Any other
  profile's steps were written by a person or an agent, so the prompt makes them a proposal the
  agent shows and runs only after the person says yes.
- A Create thread that ends a turn with its own profile untested and not yet both confirmed and
  allowed to agents has handed back. The thread whose agent made the profile under that id now
  is told once per revision to test it, when the last of the two (confirming, or switching on
  Allow agents) happens. That wait is held in memory, so a server restart in between leaves the
  person to ask the thread themselves.

## Programs are memory holders in the heavy-run queue

A running hosted program is a row in the machine's heavy-run queue (`programHolds` in `queue.sqlite`; its tables are named apart from those an unreleased build made with other columns), so every T3 home and `t3 heavy-run` sees it: heavy runs wait for the room it may still grow into, and nothing stops it for memory, since it may hold unsaved work. Its row names every thread sharing it. Its use is its helper's whole process tree (anonymous plus shared memory, as the queue learns run budgets). One sampler reads every running program on one tick, with one GPU reading; the shared file and the running list hear only a change worth a step.

An agent's open waits as a queue row. Admitted, the row becomes a program row under the open's id (`held = 0`), and the program's own hold takes it over under the same id (`AdmittedHold`), so the program counts once with no gap. An open admitted after its call answered checks again that the agent still may (profile, Allow agents, Plan mode, thread not settled, archived or deleted, session) and opens nothing if not; a wait whose thread settles or whose session goes is dropped. Settling marks the thread before anything waits, and an admitted open's launch checks that mark with no wait before it registers (`AgentOpenSince`): either nothing starts, or settlement finds the program and closes it. The wait stays listed until its launch has registered. An open that looks like it joins a running program (its own, a master, a shared direct open) is tried with `MemoryCheck` `join`, and the launch refuses to start a new instance (`needsAdmission`), which then waits as any open: the decision is the launch's, under its locks. A program's open never ages ahead of other requests, so one waiting only for its GPU can't hold back runs that need memory alone.

A person's open is never queued. It is reserved in the same SQLite transaction that finds it fits (`reserveProgram`, before any working copy is made or put back), under the id its hold then takes over, inside one bracket whose release (of a reservation nothing took over) is in place before the insert. An open expected to reuse a running program reserves nothing; its launch confirms that under its locks, and one that would start a program after all opens again on a reservation; one that doesn't fit fails with `notEnoughMemory` and figures (holders, and whether memory or GPU memory is short) that the client words as "Open anyway?". The ambient `MemoryCheck` reference marks a person's open, so restores, starts after a crash and Move into T3 are never refused.

GPU memory is a second budget, against 90% of one card's memory: a program's card isn't known, so it must fit the roomiest. The hardware is read outside SQLite; what hosted programs reserved of the GPU is counted inside the admission transaction, so two opens never both take the same room. As for memory, an open fits when none of T3's programs is on the GPU, since waiting would free nothing. NVIDIA is read through `nvidia-smi -q -d PIDS`, which lists graphics clients (a viewport) as well as compute ones, counted only when it exits cleanly with a whole listing, and read afresh for each admission, not NVML through FFI, whose wrong struct layout would crash the server where a failed process only fails a read; a process it can't measure is unknown, never none, and a profile's GPU seed stands until a GPU reading replaces it. AMD and Intel use DRM fdinfo per process (resident `vram`/`localN`/`vramN`, deduped by client id) with card totals from sysfs (`mem_info_vram_*` on amdgpu, `tileN/physical_vram_size_bytes` on xe). i915 reports no card size and xe no card-wide use, so neither card is checked against. An integrated GPU is system memory: Intel's sits at `00:02.0`; amdgpu tells an unprivileged reader nothing of being an APU, so one with under 2 GB of carve-out counts as integrated, and Settings says so. Only NVIDIA is proven on hardware; the fdinfo keys per driver version are not.

## The OS-account check, and why versions are pinned

Blender Lab's listener is plain loopback TCP with no authentication, so any process on the machine
could run Python in the user's Blender, and loopback TCP carries no peer credentials. The owner of a
connection's client end is read from `/proc/net/tcp` and `/proc/net/tcp6`, by two implementations
that must keep the same rules: the control add-on's, inside Blender
([`agentGuard.ts`](../../apps/server/src/hostedBlender/agentGuard.ts)), and the server's, for
connections T3 relays itself ([`loopbackPeer.ts`](../../apps/server/src/hostedBlender/loopbackPeer.ts)).
Our end is found by the accepted socket's own inode, so a reused address and port can't stand in
for it. The client end must be exactly one row, established, with a nonzero inode and our uid, and a
second read must show the same. A table with any row that doesn't parse proves nothing. An
orphaned or closing socket lists uid 0 and inode 0, which would otherwise read as root's.

The check covers a different account opening its own TCP connection. A socket the owner hands over
on purpose (`SCM_RIGHTS`), or a proxy the owner runs, still has an owner-uid end and is outside it.

Blender Lab is never in T3's settings copy, so Blender can't load it at startup from there. Each
launch that may grant an agent gets its own snapshot of the user's copy, in that launch's private
folder, checked to be whole and unchanged while it was copied. The snapshot is disposable: it goes
with the launch folder, and a folder left behind when T3 dies is reaped like any other launch's.
The control add-on loads only that
snapshot, as an extension repository of its own, and reads its version there. A startup script
T3 writes into the copy, which Blender runs before it enables add-ons (at launch and on Reload
Scripts), strips any Blender Lab entry from the settings and leaves proof that it ran. The add-on
grants nothing without that proof, if any Blender Lab module was already imported when it loaded,
or if a Blender Lab listener is already running.

Once granted, the add-on replaces two functions Blender Lab's `poll()` looks up by name. Accepting a
connection applies the check above. Before the agent's code runs, and before each check of a
deferred call, the add-on reads what T3 has sent and runs nothing if the connection is gone or a
stop is waiting; it doesn't wait for its own timer. After the code it pushes one undo step, which
is what marks the file unsaved; Blender's data API alone leaves it clean. A call is one step,
plus one more when its deferred part can change the file: that step comes when the part finishes,
fails or is dropped, or when access ends while it is still pending (recorded on the way out of
the grant, without asking the part again), and marks the file unsaved again if it was saved
meanwhile. If access ended because another file was opened, nothing is pushed into that file. Change detection
can't decide this (a Text or image pixel write triggers no depsgraph update), so the add-on
decides by what the deferred part is. Only Blender Lab's renders, which defer through its file
output checker with job `RENDER`, count as read-only; the agent's own deferred code and any path
it doesn't recognise count as writing. The push reports success even when it records nothing, so the add-on reads
Undo Steps and Global Undo itself and warns the agent. Any listener without a live, guarded grant
is stopped, so Reload Scripts ends access.

Because the guard reaches into Blender Lab's internals, nothing is enabled unless the snapshot's
manifest has a top-level string `version`, parsed as TOML, that is in
`TESTED_BLENDER_LAB_MCP_VERSIONS`. When Blender Lab releases a version, check that
`_accept_clients`, `_Client`, `_ExecResult`, `_state`, `_execute_code(code, strict_json)` and
`deferred_tool._deferred_clients` still mean what the guard assumes, and only then add it.
