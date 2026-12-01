# Heavy runs

Agents working side by side on one computer can each start a long, memory-hungry command, such as a headless Blender job, a render or a big test suite. Two at once can use up the computer's memory, and the system then kills programs, possibly a Blender holding unsaved work. Heavy runs go through one queue for your user account on the computer. A run starts as soon as it fits in memory beside the runs already going. One that doesn't fit waits.

The queue works on Linux with systemd, where T3 Code can measure each run's memory. Elsewhere, heavy runs start straight away, as if run directly.

## What goes through the queue

- **`blender -b` from an agent's shell.** When T3 Code finds Blender, an agent that runs Blender in the background (`-b` or `--background`) waits in the queue, with its thread as the holder. Any other Blender call, such as opening Blender or `blender --version`, runs as usual. Your own terminal's `blender` isn't affected.
- **`t3 heavy-run`.** Run any command through the queue from a shell:

  ```sh
  t3 heavy-run -- ./render.sh scene.blend
  t3 heavy-run --who "Hero rig" --mem 40G -- blender -b hero.blend --python rig_fix.py
  ```

  `--who` names who the run is for (an agent's thread by default, otherwise `shell`). `--mem` gives the memory the run needs, such as `13G` or `500M`. The command's output and exit code come through unchanged; messages from the queue go to stderr.

- **The `heavy_run` tool.** Agents in a thread with Full access can run a command through the queue with this tool; it isn't available in Plan mode. If the run hasn't finished within about 30 seconds, the tool hands back an id and the agent carries on, and the result arrives in the thread when the run ends. The result gives the exit code, the end of the output, how long the run waited and ran, and its peak memory, or "peak unknown" when T3 Code couldn't measure it.

  A `heavy_run` run that's going keeps going if T3 Code restarts, and the next start reports it to its thread, even if it ended while T3 Code was closed. One still waiting when T3 Code restarts is dropped, and its thread is told to run it again.

There's one queue per OS user, shared across that user's T3 apps and shells, so runs started by the background service, the desktop app and any shell all wait for each other. A run that's going keeps going if T3 Code restarts or updates.

## Why a run waits

Each run has a memory budget:

1. The size given with `--mem` or the tool, if any.
2. Otherwise, about 10% more than the most this holder's recent runs of the job used.
3. Otherwise, if this holder hasn't run the job before, about 10% more than the most anyone's recent runs of it used.
4. Otherwise, about half of the computer's memory, until the job has run once.

T3 Code remembers how much a job used, by holder and script, for:

- the script Blender runs with `--python`
- a script file given straight to an interpreter, such as `python3 bake.py` or `bash chain.sh`
- a script run by its path, such as `./chain.sh`, which is known by its file name wherever it runs from

Other commands, such as a program run by name, `blender -b scene.blend` on its own, or inline code, are budgeted at about half of memory every time, so give them `--mem`.

A run starts when, after its budget and what the runs already going might still grow into, free memory stays above a floor. The floor keeps T3 Code, hosted Blenders and your desktop responsive. It's about a sixth of the computer's memory (around 20 GB on a 128 GB computer), and at least 8 GB. A run also starts when nothing else is running, even if it's larger than the free memory.

A run that has waited more than about 20 minutes goes first: newer runs wait behind it even if they would fit, so a large run isn't held up by a stream of small ones.

A run keeps its place until all of its processes have ended, including ones its command left running in the background.

While a run waits, it says why and who holds the memory: each running run's holder, how much it uses of its budget, and roughly how long it has left, going by how long its last run took.

## See the queue

- `t3 heavy-run --status` shows free memory, the floor, and each running and waiting run with its id.
- Agents call `blender_status`, which lists every heavy run in the queue. Their own thread's runs show as "this thread".

## Cancel a run

- `t3 heavy-run --cancel <id>`, with the id from `--status`, cancels a waiting or running run from any shell. A run that was going is stopped with everything it started.
- Pressing Ctrl+C on `t3 heavy-run` or `blender -b` stops it as it would the command itself. A run still waiting leaves the queue.
- An agent cancels its thread's run by its id with `heavy_run`. That asks the run to stop; how it ended arrives in the thread as usual.

`t3 heavy-run` exits with code 130 when its run is cancelled while waiting.
