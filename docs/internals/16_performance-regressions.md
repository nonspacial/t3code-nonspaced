# Performance regression checks

Compare matched workloads with `ab <checkoutA> <checkoutB>` on one machine.
Use each runner's `--help` for cases.

- [Server](../../scripts/metrics/server) — `vp run report:server run --only rest,quiet,working`
  measures fixed cost, thread scaling and editing throughput. Requires the real Claude CLI.
  Use `--no-agent-scope` **only on Linux** to match macOS and Windows.
- [Web](../../scripts/metrics/web) — install with `node scripts/node_modules/playwright-core/cli.js install --only-shell chromium`.
  For `vp run report:client`, inspect later long tasks in `--trace` for shortcut latency.
  Compare `--renders` runs separately. Use at least two independent runs per side.

## Wire and payload budgets

Capture both checkouts for stream, schema, sync or subscription changes.
[CI](../../.github/workflows/ci.yml) runs the checks. [The reporter](../../.github/workflows/thread-transfer-report.yml) posts results.

```sh
vp run report:wire run --out /tmp/before.json
# In the changed checkout
vp run report:wire run --out /tmp/after.json
vp run report:wire compare /tmp/before.json /tmp/after.json
```

- Bound bytes and rows before decoding. Represent skipped history as gaps only for clients
  that render them. Never detach visible fork ancestry. A page can start mid-run without a prompt.
- Keep raw command, tool and file-change bodies off snapshots. Stream command output through
  [CommandOutputHub](../../apps/server/src/orchestration-v2/CommandOutputHub.ts) before ingestion
  and only to expanded rows. Per-chunk events stall every thread.
- Seek indexes for cursors and recovery. Serialize log writes asynchronously.
  Coalesce background work per thread and ignore output deltas.

## Hosted program streams

A hosted program captures and encodes only while some client shows it: the Programs pane's
shown program, the mini-player, or a phone. Each is a viewer the server counts; a viewer leaves on
unmount or disconnect, and a hidden one counts as gone. With none left the helper pauses, and a
paused helper lets its encoder go, so a program nobody watches holds no hardware encode session
(consumer NVIDIA cards cap them). The case is "streams only the program a pane shows, one keyframe
per switch" in
[`HostedProgram.test.ts`](../../apps/server/src/hostedProgram/HostedProgram.test.ts): two programs
in one thread, a pane switching between them, only the shown one resumed and streaming, and one
keyframe per switch. A change that streams a program in the background, or asks for more than one
keyframe when the pane switches, fails it. It is a service test rather than a `report:client` case
for now: a seeded server needs a second real program installed for a client to open one, and
`report:client` would also need stand-ins for every hosted-program setup check.

## Mobile switch metrics

Use [`vp run mobile:metrics`](../../scripts/metrics/mobile) on one device model with matching native
fingerprints and `--ab-rounds 2` or more. Dev supports render counts but tooling distorts heap growth.
Use iOS `--build release --soak <n>` for leaks. Android requires an attached emulator and dev build.

Nitro shares UIKit's thread. Mount first-screen atoms before app load, read synchronously and
submit rows in a layout effect. Measure the first Core Animation commit after `CellForItem`.
The next-frame mark can lag.

In `apps/mobile`, looping Reanimated commits can starve React under keyboard avoidance.
Use [Animated with the native driver](../../apps/mobile/src/features/threads/thread-work-log.tsx).
