import { railTap } from "@t3tools/client-runtime/state/hosted-programs";
import type { HostedBlenderRole } from "@t3tools/contracts/hostedBlender";
import { BotIcon, ChevronRightIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { type ReactNode, useId, useState } from "react";

import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
} from "~/components/ui/menu";
import { cn } from "~/lib/utils";

import type { CopyStatus, RailProgram } from "./railProgram";

/**
 * The Programs pane's rail: one icon per program. A program with a working copy and a master has
 * a copies menu; from another program the first click only switches, so switching never opens a
 * menu by accident, and once it is shown a click opens or closes the menu.
 */
export function ProgramRail(props: {
  readonly programs: ReadonlyArray<RailProgram>;
  readonly activeId: string | null;
  readonly onSwitch: (id: string) => void;
  readonly onShowCopy: (id: string, role: HostedBlenderRole) => void;
  /** Copies the program's working copy back to its master; absent where the host can't. */
  readonly onCopyBack?: (id: string) => void;
  /** Under the programs, at the rail's foot. */
  readonly foot: ReactNode;
}) {
  const gt = useGT();
  const describedBy = useId();
  // The button anchors the menu beside the rail.
  const [menu, setMenu] = useState<{ readonly id: string; readonly anchor: HTMLElement } | null>(
    null,
  );
  const menuProgram = props.programs.find(
    (program) => program.id === menu?.id && program.id === props.activeId && program.copies,
  );
  return (
    <nav
      aria-label={gt`Hosted programs`}
      className="flex w-12 shrink-0 flex-col items-center gap-1.5 border-e border-border py-2"
    >
      {props.programs.map((program) => {
        const active = program.id === props.activeId;
        const Icon = program.icon;
        const states = [
          program.running ? gt`Running` : null,
          program.unsaved === "yes"
            ? gt`unsaved changes`
            : program.unsaved === "unknown"
              ? gt`can't tell if unsaved`
              : null,
          program.agentWorking ? gt`agent working` : null,
          program.ended === "crashed"
            ? gt`crashed`
            : program.ended === "failed"
              ? gt`didn't start`
              : program.ended === "closed"
                ? gt`closed`
                : null,
        ].filter((state) => state !== null);
        return (
          <div key={program.id} className="relative">
            {states.length > 0 ? (
              <span id={`${describedBy}-${program.id}`} className="sr-only">
                {states.join(", ")}
              </span>
            ) : null}
            <button
              type="button"
              aria-label={program.name}
              aria-describedby={states.length > 0 ? `${describedBy}-${program.id}` : undefined}
              // With copies it is a menu button, and the shown program is current; otherwise a
              // toggle, pressed while shown.
              {...(program.copies
                ? {
                    "aria-haspopup": "menu" as const,
                    "aria-expanded": menuProgram?.id === program.id,
                    "aria-current": active ? ("true" as const) : undefined,
                  }
                : { "aria-pressed": active })}
              onClick={(event) => {
                const tap = railTap(
                  { activeId: props.activeId, copiesOpen: menu?.id === program.id },
                  { id: program.id, copies: program.copies },
                );
                if (tap === "switch") {
                  setMenu(null);
                  props.onSwitch(program.id);
                } else if (tap === "openCopies") {
                  setMenu({ id: program.id, anchor: event.currentTarget });
                } else if (tap === "closeCopies") {
                  setMenu(null);
                }
              }}
              className={cn(
                "relative flex size-9 cursor-pointer items-center justify-center rounded-md",
                active
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
              )}
            >
              <Icon className="size-4.5" />
              {program.running ? (
                <span
                  data-mark="running"
                  aria-hidden
                  className="absolute top-1 right-1 size-1.5 rounded-full bg-success"
                />
              ) : program.ended != null ? (
                <span
                  data-mark={program.ended}
                  aria-hidden
                  className={cn(
                    "absolute top-1 right-1 size-1.5 rounded-full",
                    program.ended === "closed" ? "bg-muted-foreground/60" : "bg-destructive",
                  )}
                />
              ) : null}
              {program.unsaved === "yes" || program.unsaved === "unknown" ? (
                <span
                  data-mark={program.unsaved === "yes" ? "unsaved" : "unsaved-unknown"}
                  aria-hidden
                  className={cn(
                    "absolute right-1 bottom-1 size-1.5 rounded-full",
                    program.unsaved === "yes" ? "bg-warning" : "border border-warning",
                  )}
                />
              ) : null}
              {/* Static: an agent's call can hold the program for a long time. */}
              {program.agentWorking ? (
                <span
                  data-mark="agent"
                  aria-hidden
                  className="absolute bottom-0.5 left-0.5 flex size-3 items-center justify-center rounded-full bg-info text-info-foreground"
                >
                  <BotIcon className="size-2" />
                </span>
              ) : null}
            </button>
            {program.copies ? (
              <ChevronRightIcon
                data-copies-marker
                aria-hidden
                className="pointer-events-none absolute top-1/2 -right-2 size-3 -translate-y-1/2 text-muted-foreground"
              />
            ) : null}
          </div>
        );
      })}
      <div className="mt-auto">{props.foot}</div>
      {menu !== null && menuProgram?.copies ? (
        <Menu
          open
          modal={false}
          onOpenChange={(open, details) => {
            if (open) return;
            if (details.reason === "escape-key") menu.anchor.focus();
            // The program's own button toggles the menu on its click.
            const target = details.event?.target;
            if (
              details.reason === "outside-press" &&
              target instanceof Node &&
              menu.anchor.contains(target)
            ) {
              return;
            }
            setMenu(null);
          }}
        >
          <MenuPopup
            aria-label={gt`${{ program: menuProgram.name }} copies`}
            anchor={menu.anchor}
            side="right"
            align="start"
            sideOffset={10}
          >
            <MenuRadioGroup
              value={menuProgram.copies.shown}
              onValueChange={(role) => {
                setMenu(null);
                if (role === "working" || role === "master") props.onShowCopy(menuProgram.id, role);
              }}
            >
              <MenuRadioItem value="working">
                <CopyRow
                  label={<T>Working copy</T>}
                  path={menuProgram.copies.working ?? gt`Not open`}
                  status={menuProgram.copies.workingStatus}
                />
              </MenuRadioItem>
              <MenuRadioItem value="master" disabled={!menuProgram.copies.showsMaster}>
                <CopyRow
                  label={<T context="the master .blend file">Master</T>}
                  path={menuProgram.copies.master}
                  status={menuProgram.copies.masterStatus}
                  note={<T>Shared with the threads working on it</T>}
                />
              </MenuRadioItem>
            </MenuRadioGroup>
            {props.onCopyBack === undefined || menuProgram.copies.copyBackTo === null ? null : (
              <>
                <MenuSeparator />
                <MenuItem
                  onClick={() => {
                    setMenu(null);
                    props.onCopyBack?.(menuProgram.id);
                  }}
                >
                  {gt`Copy back to ${{ master: baseName(menuProgram.copies.copyBackTo) }}`}
                </MenuItem>
              </>
            )}
          </MenuPopup>
        </Menu>
      ) : null}
    </nav>
  );
}

function CopyRow(props: {
  readonly label: ReactNode;
  readonly path: string;
  readonly status: CopyStatus;
  readonly note?: ReactNode;
}) {
  const gt = useGT();
  return (
    <span className="flex max-w-72 flex-col gap-0.5 py-0.5">
      <span className="flex items-center gap-1.5">
        <span
          data-copy-status={props.status}
          aria-hidden
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            props.status === "running"
              ? "bg-success"
              : props.status === "starting"
                ? "bg-warning"
                : props.status === "failed"
                  ? "bg-destructive"
                  : "bg-muted-foreground/40",
          )}
        />
        <span className="font-medium">{props.label}</span>
        <span className="text-muted-foreground text-xs">
          {props.status === "running"
            ? gt`Running`
            : props.status === "starting"
              ? gt`Starting`
              : props.status === "failed"
                ? gt`Didn't start`
                : gt`Not running`}
        </span>
      </span>
      <span className="truncate font-mono text-muted-foreground text-xs">{props.path}</span>
      {props.note ? <span className="text-muted-foreground text-xs">{props.note}</span> : null}
    </span>
  );
}

const baseName = (relativePath: string) => relativePath.split("/").at(-1) ?? relativePath;
