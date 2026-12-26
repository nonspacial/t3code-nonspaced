# Hosted programs

A hosted program is a desktop program, such as Blender, TouchDesigner or FreeCAD, that T3 Code runs for a thread on the computer it's connected to. It draws to a hidden display rather than your screen, and the side panel's **Programs** tab shows it live, with an icon for each running program on the tab's rail. You can watch it, take control of it, and let the thread's agent work in it. It runs apart from any copy of the program you run yourself: T3 Code never opens, closes or changes your own running Blender, FreeCAD or TouchDesigner, except in two ways in your desktop Blender: when you choose [Move into T3 Code](#move-into-t3-code), and when the agent [copies approved changes back](#the-master-and-copying-back) into a master your desktop Blender has open, and saves it there. What it shares with your own install depends on the program. Hosted Blender runs on its own copy of your Blender settings, so changes made there stay out of your desktop Blender. FreeCAD uses your own preferences and recent files; only its recovery files are kept apart. TouchDesigner runs in your own Wine prefix, so it shares your preferences, recent files and licence.

Hosted programs are off until you switch them on, and work when T3 Code runs on Linux. The Programs tab works on web, desktop and mobile, including over a remote connection or T3 Connect.

## Set it up

Open **Settings › Hosted programs** and switch on **Hosted programs**. The **Profiles** table below the switch lists every program T3 Code knows how to host on this server, whether it's installed, whether it's confirmed and tested, whether agents may use it, and how much memory it takes. Choose a row to see its details: the exact command and environment it runs, how it opens files, how T3 Code tells it has unsaved changes, what it keeps after a crash, and what it shares with your own install of the program.

If a program T3 Code ships a profile for isn't installed, its details show how to install it for your Linux distribution, and **Install with agent** starts a thread where an agent installs it with the steps T3 Code ships for your distribution (**Open setup thread** goes back to it). If no steps match your distribution, a step runs a script it downloads (as TouchDesigner's does), or you changed the profile, the agent shows you what it would run and runs it only once you agree. When a command needs your password, the agent asks for it in a private card, never in the chat. It installs other third-party code only if you named it or approve it. T3 Code checks again whether the program is installed when the agent's turn ends.

Blender needs more than the program, so it has a setup check of its own. When you switch hosted programs on, T3 Code checks the server for Blender 4.5 or later, labwc, GStreamer 1.24 or later with an H.264 encoder (and its OpenGL plugin on NVIDIA), access to the GPU, and the official Blender Lab MCP server, and runs a one-second test encode. The result stays until you choose **Check again**, so check again after you install or change something. Every program needs the display and encoding parts of this check (labwc, GStreamer and a working encoder), so if another program won't open, look here first. The GPU and Blender MCP parts only warn; the MCP server is what lets agents work in Blender. If something is missing, choose **Install with an agent** or, for Blender's setup only, **Show me the commands**, which shows `pacman`, `apt` or `dnf` commands to run yourself. T3 Code never installs system packages itself. If T3 Code doesn't find `blender-mcp` on your PATH or in `~/.local/bin`, set **Blender MCP path**.

Without a GPU, or without access to it, hosted programs still work, but slowly; Settings and the pane say so.

Switching hosted programs off stops new programs from starting and closes the ones running, as [a settled thread does](#when-a-program-closes).

## Profiles

A profile tells T3 Code how to find, start, show and close one program. T3 Code ships profiles for Blender, TouchDesigner and FreeCAD. For any other program:

- **Create with agent**, in Settings or at the foot of the rail's **+** menu, asks for the program's name and any notes, such as where your launcher is. It starts a setup thread where an agent finds the program, writes its profile, test-launches it, closes it and reports back with a screenshot. It proposes an existing MCP server for the program if there is one, and asks before installing any code you didn't name.
- **Add profile** in Settings lets you write one yourself.

Install with agent and Create with agent need hosted programs switched on; Blender's own **Install with an agent** works either way.

You can also change a shipped profile, say to point TouchDesigner at your own launcher. Only the fields you change are yours; the rest follow T3 Code's updates, and **Reset** goes back to T3 Code's own profile. Blender's profile can't be changed this way: T3 Code builds its launch itself. Profiles you or an agent made can be deleted.

### Confirming what runs

A profile is a command that runs as you on the server, so nothing an agent writes runs on its own say. A profile someone else wrote shows **Review** until you confirm it: its details show the program its search finds on this server and the exact command, environment and MCP server it runs, and **Confirm** approves that version of the profile and the program it found. The program an MCP server runs is looked up each time it starts, from the first word of its command; only Blender's can point elsewhere, with **Blender MCP path**. When you add or edit a profile, **Preview** shows the same before **Save**, and saving confirms what the preview showed. If the profile changes later, or its search finds a different program, it shows **Changed since you confirmed it** and needs confirming again.

You can only open confirmed profiles. An agent can open a profile without a current confirmation (never confirmed, or changed since) only if an agent in its own thread made that profile, and only in a thread with **Full access**; otherwise it asks you to confirm it first. Even in Full access, Plan mode, **Allow agents**, an administrator's limit on access modes or a restricted link can refuse it. A profile confirmed before its program was installed needs confirming again once it is. A setup thread waiting on you goes on to test the program once you've confirmed its profile and switched on **Allow agents** for it. If T3 Code restarts in between, ask the thread to carry on.

Changing profiles, **Blender path** or **Blender MCP path** needs settings and terminal access on the server, and confirming needs terminal access.

### Tested

**Tested** means T3 Code saw the program work: a launch of this exact version of the profile, yours or an agent's, showed the window its profile names and answered a close. T3 Code marks it itself, never on an agent's word. If an agent took a screenshot during that launch, the profile's details show the latest one; a later test without one keeps the earlier screenshot. Any change to the profile clears the mark until it's tested again, and so does updating Blender to another version.

## Open a program

Open a program from:

- **+** at the foot of the rail, or the command palette: **Open** followed by the program's name. A program that opens files lists every kind of file its profile names, or any file if it names none, with its other way of opening beside it (**…as working copy…** or **…directly…**). One that opens a folder lets you pick a folder or **This workspace**, and one with no project starts empty;
- a `.blend` in the file tree or a file link: choose **Open in hosted Blender** above its preview;
- your agent: ask it to "open TouchDesigner in the hosted pane", or to change a file in a program.

If the computer is short of memory or GPU memory, T3 Code names what is holding it and asks **Open anyway?**. An agent's open waits its turn instead. See [Heavy runs](./heavy-runs.md#hosted-programs-hold-memory-too). On a computer whose GPU shares its memory, a program's RAM and GPU memory [count together](./heavy-runs.md#when-the-gpu-shares-the-computers-memory).

Only files and folders inside the thread's project or worktree can be opened. A folder program works on the real folder, and one with no project starts empty, so you save wherever you like.

A thread runs one of each program at once, so Blender and TouchDesigner can sit side by side, each with its own icon on the rail. To open a different file in the same program, quit it first. If another thread opens the same file directly in TouchDesigner or FreeCAD, both threads share the one running program, so the project never ends up open twice.

### Working copies

Each program has its own default. TouchDesigner and FreeCAD open your file directly, so you keep working in your real project with the program's own undo and saves. Blender opens a working copy: T3 Code copies the file beside it and opens the copy, so the agent's work never touches the file you chose until you copy it back. That file is the copy's master. Any program can open either way: choose it from **+** or the palette, or tell the agent "open that as a working copy and let me check". The mobile app opens each program its default way.

Each program in a thread has its own working copy and master. Blender's copy is `<name>.wip-<id>.blend`; other programs' copies carry the program in their name, such as `part.wip-<id>-freecad.FCStd`. A program with a working copy shows a `›` beside its icon on the rail. When it's the program showing, click its icon to open its menu: **Working copy**, **Master** (Blender only: no other program opens its master, for you or the agent) and **Copy back**. (When another program is showing, the first click switches to it and the second opens the menu.) **Copy back** is under ⓘ too, and on a phone in the copies sheet.

**Copy back** replaces the master with the whole working copy as last saved (over a remote connection it needs `filesystem:write`), and waits while T3 Code can't tell whether the copy is saved. The master keeps its permissions, group and access list; if T3 Code can't give the copy those, it leaves the master as it was. If the master changed since the copy was made, T3 Code asks first, and what changed in it meanwhile is lost if you agree. FreeCAD and TouchDesigner can't tell T3 Code what they have open, so quit them first; Blender can stay open. To copy back only what changed in Blender, ask the agent, which copies back object by object through Blender's add-on (see [The master and copying back](#the-master-and-copying-back)). If you dismissed a closed program's card, **Copy back** returns when you open that program again.

Once a thread settles or is archived and its programs have closed, T3 Code moves each working copy out of your project into a hidden `.t3/held-working-copies` folder at the root of the thread's workspace, so your project only keeps the files you made. The folder ignores itself in git, so it never shows in `git status`, but `git clean -fdx` deletes it. If T3 Code can't move a copy into that folder (for example when the master sits on another drive mounted inside the project, or `.t3` links somewhere else), it keeps the copy in its own state folder instead, which may be on your system drive. **Settings › Hosted programs** lists the copies T3 Code holds under **Held working copies**, with their thread and master, and **Delete** removes one for good. Opening that thread's program again puts the copy back. T3 Code deletes a held copy 30 days after it held it, and deleting a thread deletes its copy. Once the master has changed since a copy was held, the pane of a thread working on that master asks once whether to delete those copies or keep them.

## Watching and taking control

The pane opens view-only. Unsaved changes show as yes, no, or unknown: a program without a way to tell T3 Code shows unknown, which never counts as saved.

Click the stream, or choose **Take control**, to use the program with your own mouse and keyboard. A left click only takes control; a middle or right press, or a scroll, takes control and goes on to the program. To give control back, click anywhere outside the stream or press F6.

- **Keyboard.** Every key goes to the program as the physical key you pressed, typed with your keyboard layout. If the layout is wrong, choose it under **Keyboard layout** in the pane's menu.
- **Scrolling.** If a mouse wheel is taken for a trackpad or the other way round, choose under **Scrolling** in the pane's menu.
- **Browser shortcuts.** The desktop app passes its own shortcuts, like Ctrl+N, to the program while you're in control. In a browser, Ctrl+W, Ctrl+T, Ctrl+N and Ctrl+Tab stay with the browser, and your system's shortcuts always stay with the system.

One device is in control at a time; while someone else is, the pane offers **Take over**. Taking control needs permission to use terminals, because a program can run anything. Anyone who can see the thread can watch. Guests can't.

The program's display follows the size of the pane of whoever is in control. A program is only captured while a pane shows it: switch to another program on the rail, hide the pane or minimize the window, and it keeps running but costs nothing to stream. To keep an eye on one program while you work in another, choose **Watch in mini-player** under ⓘ. When the GPU encoder has no room for another stream, T3 Code encodes on the CPU and the status row says **Software encode**.

Programs play sound through your computer's audio when their profile has **Audio** on (TouchDesigner's does), and a profile's details say what that allows.

## Agents in hosted programs

Agents can work in a program when its profile's **Allow agents** is on. Switching it off cuts off T3 Code's program tools and the program's MCP server for agents at once; the program keeps running, and its profile's details say when something else, such as an MCP server an agent wired to the program itself or the program's own port, stays connected.

An agent drives a program through the program's own MCP server when its profile has one (Blender's does), or otherwise through screenshots and clicks and keys, as you would. While the program reports the agent at work, the status row says **Agent is working: input refused**: your clicks and keys don't reach the program until it's done, but **Screenshot** still works.

What the agent may do without asking follows the thread's access mode. In Plan mode it can only look: it can't open, drive or quit a program.

## When a program closes

When a thread settles or is archived, T3 Code asks its programs to close and never forces them. A program closes the way its window's ✕ closes it, so if it has unsaved changes its own save prompt appears in the pane and you answer it there. T3 Code closes a program it knows is saved, leaves one with unsaved changes, or one that can't say, open at its own prompt, and leaves running one another thread still uses or one that doesn't answer. Deleting a thread does the same, but stops a program that thread alone was using if it doesn't close in time, unless the program was opened to be shared with other threads. A program that has already agreed to save or quit may finish after that, even when T3 Code stops. When T3 Code stops, it asks each program to close, waits briefly, then stops it; what each program keeps then is in its profile's **Recovery** details. Blender is the exception: it [asks in T3 Code](#quitting-blender).

To quit a program yourself, choose **Quit** under ⓘ in the pane, the program's **Quit** in the command palette, or **Quit** beside it in **Settings › Hosted programs › Running programs**, which lists every program running on the server.

If a program crashes, or keeps running with no window for a minute, it stops and the pane says so. **Reopen** opens the file again. Only Blender puts kept changes back itself, with **Restore autosave** after a crash. FreeCAD offers its own document recovery as it opens, whether you reopen from the card or open the file again, and also after T3 Code restarts. TouchDesigner opens the project as last saved; a crash save T3 Code kept stays where its card says (**Copy path** on web and desktop, selectable text on a phone), and where TouchDesigner writes it under Wine hasn't been confirmed. While a card holds kept changes or the program's own recovery, its button is **Discard**, which asks first and then deletes them for good; a card with nothing kept offers **Dismiss**, which only clears it. A card that kept several files lists the others under **Also kept**; pick one to reopen or discard it.

## Blender

Blender in a hosted pane works as on a desktop, with a few things of its own.

### Its viewport window

The pane shows a 3D Viewport window of its own, with its header and menus and Blender's Timeline along the bottom. Blender's other windows, such as the render view or Preferences, float in front of it. To hide the Timeline, untick **Timeline** in the pane's menu or in **Settings › Hosted programs**; that applies to every hosted Blender on the server.

The first time a hosted Blender starts, T3 Code copies your newest Blender settings (from `~/.config/blender`) into a copy of its own, so your preferences and add-ons come along; changes a hosted Blender makes stay in its copy. Python scripts embedded in `.blend` files follow your **Auto Run Python Scripts** preference only in a working Blender started from a Full access thread outside Plan mode; otherwise they never run.

### The agent's working copy

Ask the agent to change a `.blend`, say `models/hero.blend`. It edits a working copy beside it, and posts a link to the copy when it's done or when you ask to watch; the link opens the pane. T3 Code records each piece of code the agent runs in Blender as an undo step where it can, so **Ctrl+Z** in the pane undoes its edits and they count as unsaved changes, which Blender autosaves and asks about before quitting. When Blender can't confirm the step or the unsaved change, such as with undo turned off, the agent is told. In threads below Full access, the agent asks before it runs code or writes files. To have the agent work in your own Blender instead, say so.

Only the working copy the agent started takes its calls. Opening another file in that Blender, saving the copy under another name, or switching **Allow agents** off ends the agent's access to it until the agent starts it again; Blender keeps running and you can still use it.

### The master and copying back

Once the agent's change is proven in its working copy, it copies the change back into the master itself, object by object, through whichever Blender has the master open: your desktop Blender, if it has the master open and runs Blender Lab's MCP add-on, or otherwise a master Blender, a hosted Blender T3 Code starts for the master. Threads working on the same master share it. The agent replaces only the objects it changed, and stops to ask you if any of them changed in the master meanwhile. Each copy back is saved, and T3 Code closes the master Blender again once the agent is done, so it doesn't hold memory nobody is using. To watch a copy back, or to undo one in Blender, choose **Master** in the program's menu first: the master Blender then stays open until you switch back to **Working copy**, which closes it, asking first if it has unsaved changes. If the master can't open, the **Master** side says why, such as not enough memory and what holds it.

### Move into T3 Code

If your desktop Blender has the master open, the pane's **Master** side offers **Move into T3 Code**. T3 Code has your desktop Blender save the file and quit, then opens it in a master Blender. Undo history from your desktop Blender is lost. This needs Blender Lab's MCP add-on running in your desktop Blender; without it, T3 Code can't tell what your Blender has open, so it only warns you.

### When the file changes on disk

When something else changes the `.blend` a hosted Blender has open, such as an agent's script or a checkout, Blender reloads it, straight away while its pane is on screen, otherwise the next time a pane shows it or the agent next works in it. Unsaved changes are kept first as that file's copy, and **Restore changes** puts them back over the reloaded file.

### Quitting Blender

Quitting Blender asks in T3 Code, with **Save and quit** and **Quit without saving**. A Blender with unsaved image or asset catalog edits, which a `.blend` copy can't hold, stays open when a thread settles and says which edits to save. **Save and quit** saves them as Blender's own quit does. If Blender is too busy to answer, such as during a long render, it's left running with its changes rather than stopped. That includes **Quit without saving**; if choosing it again also gets no answer, Blender is stopped, keeping only what it last autosaved.

When Blender closes with unsaved changes, it keeps them as a copy of that file in T3 Code's own folder. The pane offers **Reopen**, which opens the file with those changes restored, or **Open as last saved**. Saving the file, or **Discard**, removes the copy.

### Point the agent at something

**Screenshot & annotate** in the status row freezes the 3D view so you can draw on it, mark regions and write or dictate a comment, with the same tools as the [3D preview](3d-previews.md#point-the-agent-at-part-of-a-model). The agent gets the picture, the camera it was taken from, and for each mark the object under it.

A link to the open `.blend` ending in `#view=` and six numbers, such as `models/hero.blend#view=6,-6,5,0,0,0`, opens the pane and moves the viewport to look from the first three numbers at the last three, in Blender's scene coordinates. It never moves the agent's own view.

## On a phone

In the mobile app, the thread's **Programs** button opens the program it names. As on the web, the first tap on a program's icon switches to it, and a second tap on the shown program opens its copies. To open a file, choose **Open in hosted Blender**, or **Open in** another program whose profile is confirmed, such as FreeCAD for a `.FCStd` or TouchDesigner for a `.toe`, from the file's menu in the thread's files. The app opens a program only from a file, its default way; to open a folder program, one with no project, or a file the other way, use the web or desktop app, or ask your agent.

Tap the stream, or choose **Take control**, to control the program by touch: a tap clicks, a long-press right-clicks, and a one-finger drag drags with the left button. In Blender a one-finger drag orbits instead, a two-finger drag pans, a pinch zooms, and **Z** in the toolbar opens the shading pie.

Choose **Done** to give control back. Typing on a phone isn't supported yet. If the stream can't reach the server from the network you're on, the pane says so and keeps trying.

**Settings › Hosted programs** on the phone lists the profiles; choose one to see its details, confirm it, edit it, switch **Allow agents** or use **Install with agent**. **Create with agent** is there too. Adding a profile by hand is on the web and desktop.

## Where it works

Hosted programs work when T3 Code runs on Arch, Fedora 43 or later, Ubuntu 24.04 or later, or Debian 13 or later. Ubuntu 22.04 and Debian 12 ship labwc and GStreamer too old for it, and Flatpak and Snap builds of Blender and FreeCAD aren't supported yet. On macOS and Windows hosted programs aren't available; the [3D preview](3d-previews.md) still works there. TouchDesigner runs through Wine with the TouchDesigner-Linux launcher, in your own Wine prefix, so it shares your preferences, recent files and licence.

A Windows program fills its pane and follows it as you resize it. When its profile runs a launcher script rather than Wine itself, that holds only if the launcher starts the program in the Wine desktop T3 Code names in `T3_WINE_DESKTOP`, through the program in `T3_WINE_FIT`, as **Create with agent** sets it up. On Wine 9 and 10 it usually keeps the size it opened at.
