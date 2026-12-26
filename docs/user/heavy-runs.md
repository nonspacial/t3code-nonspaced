# Heavy runs

Agents working side by side on one computer can each start a long, memory-hungry command, such as a headless Blender job, a render or a big test suite. Two at once can use up the computer's memory, and the system then kills programs, possibly a Blender holding unsaved work. Heavy runs go through one queue for your user account on the computer. A run starts as soon as it fits in memory beside the runs already going. One that doesn't fit waits.

The queue works on Linux with systemd, where T3 Code can measure each run's memory. Elsewhere, heavy runs start straight away, as if run directly.

## What goes through the queue

- **`blender -b` from an agent's shell.** When T3 Code finds Blender, an agent that runs Blender in the background (`-b` or `--background`) waits in the queue, with its thread as the holder. Any other Blender call, such as opening Blender or `blender --version`, runs as usual. Your own terminal's `blender` isn't affected. Such a run belongs to the agent, so it stops with the agent when T3 Code restarts cleanly. If T3 Code is force-killed, the run can keep going on its own: check `t3 heavy-run --status` before you start the job again, and cancel the old run if it's still there.
- **`t3 heavy-run`.** Run any command through the queue from a shell:

  ```sh
  t3 heavy-run -- ./render.sh scene.blend
  t3 heavy-run --who "Hero rig" --mem 40G -- blender -b hero.blend --python rig_fix.py
  ```

  `--who` names who the run is for (an agent's thread by default, otherwise `shell`). `--mem` gives the memory the run needs, such as `13G` or `500M`. The command's output and exit code come through unchanged; messages from the queue go to stderr. A `t3 heavy-run` started inside a heavy run runs at once, as part of that run. If the queue's folder can't be used, it says so on one line and runs the command directly.

- **The `heavy_run` tool.** Agents in a thread with Full access can run a command through the queue with this tool; it isn't available in Plan mode. If the run hasn't finished within about 30 seconds, the tool hands back an id and the agent carries on, and the result arrives in the thread when the run ends. The result gives the exit code, the end of the output, how long the run waited and ran, and its peak memory, or "peak unknown" when T3 Code couldn't measure it.

  Where the queue works, a `heavy_run` run that's going keeps going if T3 Code restarts or updates, and the next start reports it to its thread, even if it ended while T3 Code was closed. One still waiting when T3 Code restarts is dropped, and its thread is told to run it again. Elsewhere, a restart stops it.

There's one queue per OS user, shared across that user's T3 apps and shells, so runs started by the background service, the desktop app and any shell all wait for each other. A run you start with `t3 heavy-run` from your own terminal keeps going if T3 Code restarts.

Together, heavy runs can't take more than about all but 4 GB of the computer's memory, and if memory runs out, a heavy run is among the first programs the system stops.

## Why a run waits

Each run has a memory budget:

1. The size given with `--mem` or the tool, if any.
2. Otherwise, the most this holder's recent runs of the job used.
3. Otherwise, if this holder hasn't run the job before, the most anyone's recent runs of the same script used, from any thread.
4. Otherwise, a budget imported from the old stopgap wrapper with `t3 heavy-run --import-stopgap <folder>` for the same script, or, for a script run by its path such as `./chain.sh`, for a script of that name. A measured run always comes first.
5. Otherwise, about half of the computer's memory, until the job has run once.

T3 Code remembers how much a job used, by holder and script, for:

- the script Blender runs with `--python`
- the `.blend` Blender renders without a script, such as `blender -b scene.blend -a`
- a script file given straight to an interpreter, such as `python3 bake.py` or `bash chain.sh`
- a script run by its path, such as `./chain.sh`, which is known by where it is, so `./run.sh` in two projects are two jobs

A run that fails counts only when it used more than the job's recent runs, as one that ran out of memory does, so quick failures never shrink a budget.

Other commands, such as a program run by name or inline code, are budgeted at about half of memory every time. Give `t3 heavy-run` a `--mem`, or the `heavy_run` tool a `mem`; an agent's own `blender -b` can't take a size, so run it with `--python` and a script file, or through `heavy_run`. A `heavy_run` line with pipes, `&&`, redirects or variables is never measured either: pass `mem`, or run the script itself (`./x.sh`, `blender -b … --python x.py`).

A run starts when free memory, less its budget, stays above a floor. The runs and programs already going count at what they use now; one that has only just started counts at its budget until its use is first read. The floor keeps T3 Code, hosted programs and your desktop responsive. It's 5% of the computer's memory (about 6 GB on a 128 GB computer), or 10% [where the GPU shares that memory](#when-the-gpu-shares-the-computers-memory). A run also starts when nothing else is running, even if it's larger than the free memory.

A run that has waited more than about 20 minutes goes first: newer runs wait behind it even if they would fit, so a large run isn't held up by a stream of small ones. Opening a program never waits behind it: a file that fits opens.

A run keeps its place until all of its processes have ended, including ones its command left running in the background.

## Hosted programs hold memory too

A program open in the [Programs pane](./hosted-programs.md), such as a hosted Blender, counts as a holder at what it uses now. Room it might grow into later isn't held back. A program several threads share counts once. T3 Code never stops a hosted program to free memory, since it may hold unsaved work. Quit one yourself to make room.

What a program needs to open is the most that file used on its recent runs, in memory and in GPU memory. Before the file's first run, the profile's expected size is used, if it gives one.

Opening a program is checked against the computer's memory, and its GPU memory where T3 Code can read it:

- **An agent's open** waits in the queue like a heavy run, and says who holds the memory. It opens once there's room. Quitting the program cancels an open that is still waiting.
- **Your own open** never waits. When it doesn't fit, you're asked "Not enough memory: … Open anyway?"

A graphics card's memory counts as its own budget: an open waits or asks when what the card uses now plus what the file needs would take it past 90%. T3 Code reads NVIDIA cards with `nvidia-smi`, and AMD and Intel cards from the kernel. Settings › Hosted programs lists each GPU, how it's read, and what T3 Code can't read; where a GPU can't be read, only system memory counts.

An agent's open that waits keeps its place, and opens once there's room, if the agent may still open it then. Its wait ends if its thread is archived or deleted, or its session ends. Opening a file another thread already has open in a program, or a master already open, never waits.

While a run waits, it says why and who holds the memory: each running run's holder, how much it uses, and roughly how long it has left, going by how long its last run took.

## When the GPU shares the computer's memory

Some computers have no graphics card, only a GPU that uses the computer's memory: Intel integrated graphics, AMD processors with built-in graphics such as Strix Halo and most handhelds, and NVIDIA's DGX Spark. There, T3 Code adds up the RAM and GPU memory a program needs and checks the total against free memory. A heavy run's use, and the budget learned from it, include the GPU memory it takes from RAM, but not what it holds in memory reserved for the GPU.

- The floor is 10% of the computer's memory instead of 5%, because your desktop draws from the same memory as the GPU.
- If the BIOS reserves a large part of the memory for the GPU, such as 96 of 128 GB, programs' GPU memory fills that part first. A reservation isn't counted as room when it's smaller than the most RAM the GPU may borrow, or the driver doesn't give that limit.
- If an open would take the GPU past 90% of the most RAM it may borrow, T3 Code says GPU memory is short. Freeing other memory doesn't help then, so quit a program, or cancel a heavy run, that uses the GPU.
- The limit on what heavy runs take together doesn't cover their GPU memory.

Settings › Hosted programs shows how much is reserved for the GPU and the most RAM it may borrow, where the driver says. It also tells you when an AMD driver doesn't say whether its GPU is integrated and T3 Code had to guess. A computer that has a graphics card as well as integrated graphics is checked like any other with a card.

We haven't proven this on real hardware of this kind yet, only on simulated machines.

## See the queue

- `t3 heavy-run --status` shows free memory, the floor, each running and waiting run with its id, and the hosted programs holding memory.
- Agents call `program_status`, which lists every heavy run in the queue and every hosted program with its memory and GPU use. Their own thread's runs show as "this thread".
- Settings › Hosted programs shows each program's memory and GPU use while it runs, and its budget otherwise.

## Cancel a run

- `t3 heavy-run --cancel <id>`, with the id from `--status`, cancels a waiting or running run from any shell. A run that was going is stopped with everything it started.
- Pressing Ctrl+C on `t3 heavy-run` or `blender -b` stops it as it would the command itself. A run still waiting leaves the queue.
- An agent cancels its thread's run by its id with `heavy_run`. That asks the run to stop; how it ended arrives in the thread as usual.
- Stopping an agent's turn cancels the `heavy_run` runs it started that are still waiting, and the thread isn't told, so the stopped agent doesn't start again. A run that has started keeps going.
- Archiving or deleting a thread stops its `heavy_run` runs, the running ones included.

`t3 heavy-run` exits with code 130 when its run is cancelled while waiting.
