import { useAtomValue } from "@effect/atom-react";
import {
  type HostStorageSummary,
  percentOf,
  percentText,
  summarizeHostStorage,
  threadGpuLoad,
  type UsageSplit,
  usageSplit,
} from "@t3tools/client-runtime/host-storage";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  HostPressureLevel,
  HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, plural, part } from "gt-react";
import { use, useState, useSyncExternalStore } from "react";

import { isPageInView, subscribePageInView } from "../../lib/documentActivity";
import { formatBytes } from "../../lib/formatBytes";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { HiddenThreadContext } from "./backgroundThread";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { toneFillClass, UsageRow, type UsageTone } from "./ThreadDetailsUsage";

const IDLE_HOST_RESOURCES_ATOM = Atom.make(
  AsyncResult.initial<HostResourcesSnapshot, never>(),
).pipe(Atom.withLabel("thread-details:machine-load:idle"));

const toneOf = (level: HostPressureLevel | undefined): UsageTone =>
  level === "severe" ? "error" : level === "elevated" ? "warning" : null;

function DiskTooltip({
  storage,
  diskPressure,
  pressureFreeBytes,
}: {
  readonly storage: HostStorageSummary;
  readonly diskPressure: HostPressureLevel | undefined;
  readonly pressureFreeBytes: number | null | undefined;
}) {
  const gt = useGT();
  const primaryFree = formatBytes(storage.primary.freeBytes);
  const primaryTotal = formatBytes(storage.primary.totalBytes);
  const diskCount = storage.disks.length;
  const hasWarning = diskPressure === "severe" || diskPressure === "elevated";
  const warningFreeBytes =
    storage.primarySource === "t3"
      ? pressureFreeBytes != null
        ? Math.min(storage.primary.freeBytes, pressureFreeBytes)
        : storage.primary.freeBytes
      : (pressureFreeBytes ?? null);
  const warningFree = warningFreeBytes === null ? null : formatBytes(warningFreeBytes);
  const singleDiskMatchesGauge =
    diskCount === 1 &&
    (storage.primarySource === "disks" ||
      (storage.disks[0]!.totalBytes === storage.primary.totalBytes &&
        storage.disks[0]!.freeBytes === storage.primary.freeBytes));
  const showDiskBreakdown = diskCount > 1 || (diskCount === 1 && !singleDiskMatchesGauge);

  let summaryHeadline: string;
  let summaryDetail: string;
  if (diskCount > 1 && storage.combined !== null) {
    const totalUsed = formatBytes(storage.combined.usedBytes);
    const totalCapacity = formatBytes(storage.combined.totalBytes);
    const totalFree = formatBytes(storage.combined.freeBytes);
    summaryHeadline = gt`${{ free: totalFree }} free across ${plural(
      { count: diskCount },
      {
        one: part`${{ count: diskCount }} disk`,
        other: part`${{ count: diskCount }} disks`,
      },
    )}`;
    summaryDetail = gt`${{ used: totalUsed }} / ${{ total: totalCapacity }} used (${{ percent: storage.combined.usedPercent }}%)`;
  } else if (singleDiskMatchesGauge) {
    summaryHeadline = gt`${{ free: primaryFree }} free of ${{ total: primaryTotal }}`;
    summaryDetail = gt`${{ percent: storage.primary.usedPercent }}% used · 1 disk · ${{ name: storage.disks[0]!.displayName }}`;
  } else {
    summaryHeadline = gt`${{ free: primaryFree }} free of ${{ total: primaryTotal }}`;
    summaryDetail = gt`${{ percent: storage.primary.usedPercent }}% used`;
  }

  return (
    <>
      {diskPressure === "severe" ? (
        <>
          <span className="text-error-foreground">
            {warningFree !== null
              ? gt`Almost out of disk space · ${{ free: warningFree }} free`
              : gt`Almost out of disk space`}
          </span>
          <span className="text-muted-foreground">
            {gt`Agents fail once the disk is full. Free space or remove unused worktrees.`}
          </span>
        </>
      ) : diskPressure === "elevated" ? (
        <span className="text-warning-foreground">
          {warningFree !== null
            ? gt`Running low on disk space · ${{ free: warningFree }} free`
            : gt`Running low on disk space`}
        </span>
      ) : null}
      <div
        className={
          hasWarning
            ? "mt-1.5 flex flex-col gap-0.5 border-t border-border/60 pt-1.5"
            : "flex flex-col gap-0.5"
        }
      >
        <span className="text-foreground">{summaryHeadline}</span>
        <span className="text-muted-foreground">{summaryDetail}</span>
      </div>
      {showDiskBreakdown ? (
        <div className="mt-1.5 grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-3 gap-y-0.5 border-t border-border/60 pt-1.5 tabular-nums">
          {storage.disks.map((disk) => (
            <div key={disk.mount} className="col-span-3 grid grid-cols-subgrid items-baseline">
              <span className="flex min-w-0 items-baseline gap-1.5">
                <span
                  dir={disk.displayName === disk.mount ? "ltr" : "auto"}
                  className="truncate text-foreground"
                >
                  {disk.displayName}
                </span>
                {disk.isT3Storage ? (
                  <span className="shrink-0 text-3xs text-muted-foreground">T3</span>
                ) : null}
              </span>
              <span className="whitespace-nowrap text-end text-foreground/80">
                {`${formatBytes(disk.usedBytes)} / ${formatBytes(disk.totalBytes)}`}
              </span>
              <span className="whitespace-nowrap text-end text-muted-foreground">
                {`${disk.usedPercent}%`}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

/** This thread's colour, or everything else's in the bar's tone, as `UsageRow` fills them. */
function Swatch({ mine, tone }: { readonly mine: boolean; readonly tone: UsageTone }) {
  return (
    <span
      aria-hidden
      className={cn(
        "me-1.5 inline-block size-2 rounded-xs",
        // Machine-load rows are muted.
        mine ? "bg-primary" : toneFillClass(tone, true),
      )}
    />
  );
}

/**
 * This thread · everything else, then what is left: the lines a split bar's tooltip shows. Only
 * what is left when this thread's part can't be read.
 */
function useSplitLines() {
  const gt = useGT();
  return {
    bytes: (split: UsageSplit) => {
      const free = gt`${{ free: formatBytes(split.free) }} free of ${{ total: formatBytes(split.total) }}`;
      return split.mine === null || split.others === null
        ? [free]
        : [
            gt`This thread · ${{ bytes: formatBytes(split.mine) }}`,
            gt`Everything else · ${{ bytes: formatBytes(split.others) }}`,
            free,
          ];
    },
    percent: (mine: number, used: number) => [
      gt`This thread · ${{ percent: percentText(mine) }}%`,
      gt`Everything else · ${{ percent: percentText(Math.max(0, used - mine)) }}%`,
    ],
  };
}

function SplitTooltip({
  heading,
  lines,
  tone = null,
}: {
  readonly heading?: string | undefined;
  /** This thread, everything else, and an optional muted line after them. */
  readonly lines: ReadonlyArray<string>;
  readonly tone?: UsageTone;
}) {
  return (
    <>
      {heading === undefined ? null : <span className="text-foreground">{heading}</span>}
      {lines.map((line, index) => (
        <span key={line} className={index < 2 ? "text-foreground" : "text-muted-foreground"}>
          {index < 2 ? <Swatch mine={index === 0} tone={tone} /> : null}
          {line}
        </span>
      ))}
    </>
  );
}

/**
 * CPU, memory, disk and, where this thread uses one, the GPU on the machine the thread runs on,
 * colored by whether work there stalls. Memory and GPU bars start with this thread's share.
 */
export function ThreadDetailsMachineLoad({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const splitLines = useSplitLines();
  const hiddenThread = use(HiddenThreadContext);
  const view = useOwnerWindow();
  const inView = useSyncExternalStore(
    (listener) => subscribePageInView(listener, view),
    () => isPageInView(view),
  );
  const pollingActive = !hiddenThread && inView;
  const result = useAtomValue(
    pollingActive
      ? serverEnvironment.liveHostResources({ environmentId, input: { threadId } })
      : IDLE_HOST_RESOURCES_ATOM,
  );
  const machineSample = useAtomValue(serverEnvironment.lastMachineHostResources(environmentId));
  const pressure = useAtomValue(environmentHostPressureAtom, (pressures) =>
    pressures.get(environmentId),
  );
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(environmentId)?.connection.phase === "connected",
  );
  // Out of view nothing polls, so a return starts a new read. The last sample stays up until that
  // read answers, or the card would collapse and reappear on every return. A failed read drops it.
  // Until this thread's first reply, the machine's last reading shows without a thread split.
  const [lastSample, setLastSample] = useState<HostResourcesSnapshot | null>(null);
  const sample =
    result._tag === "Initial"
      ? (lastSample ?? machineSample)
      : result._tag === "Success"
        ? result.value
        : null;
  if (result._tag !== "Initial" && sample !== lastSample) setLastSample(sample);
  // A reconnecting query keeps its last sample, also briefly after it reconnects. Live gauges
  // stay hidden until a sample newer than the one held when the connection dropped arrives.
  const [staleSample, setStaleSample] = useState<typeof sample>(null);
  if (!connected && sample !== null && sample !== staleSample) setStaleSample(sample);
  if (!connected || sample === null || sample === staleSample) return null;
  const snapshot = sample;
  const usedMemory = snapshot.totalMemoryBytes - snapshot.availableMemoryBytes;
  const memorySplit =
    snapshot.thread?.memoryBytes === undefined
      ? null
      : usageSplit(usedMemory, snapshot.totalMemoryBytes, snapshot.thread.memoryBytes);
  const memoryTone = toneOf(pressure?.memory);
  const memoryCalm = pressure?.memory === undefined || pressure.memory === "none";
  const storage = summarizeHostStorage(snapshot);
  const gpu = threadGpuLoad(snapshot);
  const gpuName = gpu === null ? "" : gpu.names.join(", ");
  const gpuLabel = gt({ context: "machine load row label" })`GPU`;
  const gpuMemoryLabel = gt({ context: "machine load row label" })`GPU memory`;
  const cpuTone = toneOf(pressure?.cpu);
  const ioTone = toneOf(pressure?.io);
  const ioDetail = gt`Some tasks are waiting for disk reads or writes.`;
  return (
    <ThreadDetailsSection
      headingId="thread-details-machine-load-heading"
      title={gt`Machine load`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(1.5rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt({ context: "machine load row label" })`CPU`}
          fill={snapshot.cpuUtilization === null ? null : percentOf(snapshot.cpuUtilization)}
          tone={cpuTone}
          muted
          value={
            snapshot.cpuUtilization === null
              ? gt`Unavailable`
              : `${percentOf(snapshot.cpuUtilization)}%`
          }
          tooltip={
            <span className="text-foreground">
              {cpuTone === null
                ? gt`${plural(
                    { count: snapshot.cpuCount },
                    {
                      one: part`${{ count: snapshot.cpuCount }} CPU`,
                      other: part`${{ count: snapshot.cpuCount }} CPUs`,
                    },
                  )}`
                : gt`Some tasks are waiting for a free CPU.`}
            </span>
          }
        />
        <UsageRow
          label={gt({ context: "machine load row label" })`Memory`}
          fill={
            memorySplit !== null
              ? memorySplit.usedPercent
              : snapshot.totalMemoryBytes > 0
                ? percentOf(usedMemory / snapshot.totalMemoryBytes)
                : null
          }
          lead={memorySplit?.minePercent ?? null}
          tone={memoryTone}
          muted
          value={`${formatBytes(usedMemory)} / ${formatBytes(snapshot.totalMemoryBytes)}`}
          description={memorySplit === null ? [] : splitLines.bytes(memorySplit)}
          tooltip={
            memorySplit === null ? (
              <span className="text-foreground">
                {memoryCalm
                  ? gt`${{ available: formatBytes(snapshot.availableMemoryBytes) }} available`
                  : gt`Agents keep waiting while the system frees up memory.`}
              </span>
            ) : (
              <SplitTooltip
                heading={
                  memoryCalm ? undefined : gt`Agents keep waiting while the system frees up memory.`
                }
                lines={splitLines.bytes(memorySplit)}
                tone={memoryTone}
              />
            )
          }
        />
        {storage !== null ? (
          <UsageRow
            label={gt({ context: "machine load row label" })`Disk`}
            fill={storage.primary.usedPercent}
            tone={toneOf(pressure?.disk)}
            muted
            value={`${formatBytes(storage.primary.usedBytes)} / ${formatBytes(storage.primary.totalBytes)}`}
            ariaValue={gt`${{ used: formatBytes(storage.primary.usedBytes) }} of ${{ total: formatBytes(storage.primary.totalBytes) }} used, ${{ free: formatBytes(storage.primary.freeBytes) }} free`}
            tooltip={
              <DiskTooltip
                storage={storage}
                diskPressure={pressure?.disk}
                pressureFreeBytes={pressure?.diskFreeBytes}
              />
            }
          />
        ) : null}
        {ioTone !== null ? (
          <UsageRow
            label={gt({ context: "machine load row label" })`Disk I/O`}
            fill={null}
            tone={ioTone}
            value={
              ioTone === "error"
                ? gt({ context: "disk I/O wait time" })`High wait time`
                : gt({ context: "disk I/O wait time" })`Elevated wait time`
            }
            description={[ioDetail]}
            tooltip={ioDetail}
          />
        ) : null}
        {gpu !== null ? (
          <>
            <div aria-hidden className="col-span-3 h-1.5" />
            {gpu.busy !== null ? (
              <UsageRow
                label={gpuLabel}
                fill={gpu.busy.usedPercent}
                lead={gpu.busy.minePercent}
                tone={null}
                muted
                value={`${percentText(gpu.busy.usedPercent)}%`}
                description={
                  gpu.busy.minePercent === null
                    ? [gpuName]
                    : [gpuName, ...splitLines.percent(gpu.busy.minePercent, gpu.busy.usedPercent)]
                }
                tooltip={
                  gpu.busy.minePercent === null ? (
                    <>
                      <span className="text-foreground">{gpuName}</span>
                      <span className="text-muted-foreground">
                        {gt`${{ percent: percentText(gpu.busy.usedPercent) }}% busy`}
                      </span>
                    </>
                  ) : (
                    <SplitTooltip
                      heading={gpuName}
                      lines={splitLines.percent(gpu.busy.minePercent, gpu.busy.usedPercent)}
                    />
                  )
                }
              />
            ) : null}
            <UsageRow
              label={gpuMemoryLabel}
              fill={gpu.memory.usedPercent}
              lead={gpu.memory.minePercent}
              tone={null}
              muted
              value={`${formatBytes(gpu.memory.total - gpu.memory.free)} / ${formatBytes(gpu.memory.total)}`}
              description={[gpuName, ...splitLines.bytes(gpu.memory)]}
              tooltip={
                gpu.memory.mine === null ? (
                  <>
                    <span className="text-foreground">{gpuName}</span>
                    <span className="text-muted-foreground">{splitLines.bytes(gpu.memory)[0]}</span>
                  </>
                ) : (
                  <SplitTooltip heading={gpuName} lines={splitLines.bytes(gpu.memory)} />
                )
              }
            />
          </>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
