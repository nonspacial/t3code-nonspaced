import { useAtomValue } from "@effect/atom-react";
import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { PROJECT_SEARCH_ENTRIES_MAX_LIMIT } from "@t3tools/contracts/project";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";

import type { MessageResolver } from "~/i18n/messages";

import { useActiveProjectTarget, type ActiveProjectTarget } from "~/hooks/useActiveProjectTarget";
import { useDelayedStatus } from "~/hooks/useDelayedStatus";
import { useTheme } from "~/hooks/useTheme";
import { closeMobileSidebar } from "~/mobileSidebar";
import { useRightPanelStore } from "~/rightPanelStore";
import { primaryServerKeybindingsAtom } from "~/state/server";

import { PierreEntryIcon } from "../chat/PierreEntryIcon";
import { Spinner } from "../ui/spinner";
import { CommandPaletteContent } from "../CommandPaletteContent";
import { type CommandPaletteActionItem } from "../CommandPalette.logic";
import { CommandPaletteResults } from "../CommandPaletteResults";
import {
  getProjectFilePickerMatches,
  groupMatchRanges,
  PROJECT_FILE_PICKER_RESULT_LIMIT,
} from "./ProjectFilePicker.logic";
import { useProjectFilePickerQuery } from "./projectFilesQueryState";
import { useServerConfigs } from "~/state/entities";
import { requestProgramOpen } from "../programs/paletteOpen";
import { BLENDER_PROFILE_ID } from "@t3tools/contracts/hostedProgram";
import type { ProgramToOpen } from "../programs/useOpenInProgram";

interface ProjectFilePickerProps {
  readonly setOpen: (open: boolean) => void;
  /**
   * Lists only what that program opens, its files or folders, and opens the one picked in the
   * thread's hosted program.
   */
  readonly opensIn?: ProgramToOpen;
  /**
   * The project and thread to pick for, such as the Programs pane's own; null where that thread
   * has no project. Absent picks for the thread on screen.
   */
  readonly target?: ActiveProjectTarget | null;
  /** With `opensIn`: how the picked file opens; without it, the profile's default. */
  readonly workingCopy?: boolean;
}

function HighlightedFuzzyText(props: {
  readonly active: boolean;
  readonly indices: ReadonlyArray<number>;
  readonly value: string;
}) {
  if (!props.active) return props.value;

  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const [start, end] of groupMatchRanges(props.indices)) {
    if (cursor < start) parts.push(props.value.slice(cursor, start));
    parts.push(
      <strong className="font-semibold text-foreground" key={start}>
        {props.value.slice(start, end)}
      </strong>,
    );
    cursor = end;
  }
  if (cursor < props.value.length) parts.push(props.value.slice(cursor));

  return <span className="text-muted-foreground">{parts}</span>;
}

function getPendingMessage(query: string, resolve: MessageResolver): string {
  return query.trim().length > 0
    ? resolve(msg("Searching workspace files…"))
    : resolve(msg("Indexing workspace files…"));
}

function getEmptyStateMessage(
  query: string,
  error: string | null,
  isPending: boolean,
  resolve: MessageResolver,
  /** The kinds of file a program lists, with their dots, as one text. */
  extension: string | undefined,
  folders: boolean,
): string {
  if (error) return error;
  const isSearching = query.trim().length > 0;
  if (isPending) return getPendingMessage(query, resolve);
  if (folders) {
    return isSearching
      ? resolve(msg("No matching folders."))
      : resolve(msg("No folders in this project."));
  }
  if (extension !== undefined) {
    return isSearching
      ? resolve(msg`No matching ${{ extension }} files.`)
      : resolve(msg`No ${{ extension }} files in this project.`);
  }
  return isSearching ? resolve(msg("No matching files.")) : resolve(msg("No files found."));
}

function EmptyProjectFilePicker() {
  const gt = useGT();
  return (
    <CommandPaletteContent
      aria-label={gt`File picker`}
      escapeLabel={gt({ context: "button, leaves the file picker" })`Back`}
      footerActionLabel={gt`Open file`}
      inputProps={{ disabled: true, placeholder: gt`Search files…` }}
      mode="none"
      testId="project-file-picker"
      value=""
    >
      <div className="py-10 text-center text-sm text-muted-foreground">
        <T>Open a project to search its files.</T>
      </div>
    </CommandPaletteContent>
  );
}

function OpenProjectFilePicker(
  props: Omit<ProjectFilePickerProps, "target"> & {
    readonly target: ActiveProjectTarget;
    readonly shownThread: ActiveProjectTarget["threadRef"] | null;
  },
) {
  const { target } = props;
  const gt = useGT();
  const messages = useMessages();
  const [query, setQuery] = useState("");
  const [highlightedItemValue, setHighlightedItemValue] = useState<string | null>(null);
  const program = props.opensIn;
  const folders = program?.kind === "folder";
  const extensions = program?.kind === "file" ? program.extensions : [];
  const shownExtensions = extensions.length === 0 ? undefined : extensions.join(", ");
  const single = extensions.length === 1 ? extensions[0] : undefined;
  // Decided once per host: a host from before `extension` (or `extensions`) ignores it, so it
  // gets as many results as one search returns, and the check below; with one extension, the
  // extension as its query. Only Blender's files were ever listed from such a host.
  const capabilities = useServerConfigs().get(target.environmentId)?.environment?.capabilities;
  const filtered =
    single !== undefined
      ? capabilities?.searchByExtension === true
      : capabilities?.searchByExtensions === true;
  const oldHost = extensions.length > 0 && !filtered;
  const result = useProjectFilePickerQuery(
    target.environmentId,
    target.cwd,
    oldHost && single !== undefined && query.trim() === "" ? single : query,
    oldHost ? PROJECT_SEARCH_ENTRIES_MAX_LIMIT : PROJECT_FILE_PICKER_RESULT_LIMIT,
    {
      ...(folders ? { folders } : {}),
      ...(!filtered || extensions.length === 0
        ? {}
        : single !== undefined
          ? { extension: single }
          : { extensions }),
    },
    messages,
  );
  const { resolvedTheme } = useTheme();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const matches = getProjectFilePickerMatches(
    extensions.length > 0
      ? result.entries.filter((entry) =>
          extensions.some((extension) =>
            entry.path.toLowerCase().endsWith(extension.toLowerCase()),
          ),
        )
      : result.entries,
    result.matchedQuery,
    PROJECT_FILE_PICKER_RESULT_LIMIT,
    folders ? "directory" : "file",
  );
  // The old host's extension query highlights nothing the person typed.
  const hasMatchedQuery = /\S/.test(result.matchedQuery) && (!oldHost || /\S/.test(query));
  const openIn = (relativePath: string) => {
    closeMobileSidebar();
    if (program === undefined)
      return useRightPanelStore.getState().openFile(target.threadRef, relativePath);
    requestProgramOpen(
      target.threadRef,
      relativePath,
      props.shownThread,
      props.workingCopy,
      program.id === BLENDER_PROFILE_ID ? undefined : program,
    );
  };
  // A folder program may open the workspace itself.
  const workspaceItem: CommandPaletteActionItem | null =
    folders && query.trim() === ""
      ? {
          kind: "action",
          value: "folder:.",
          searchTerms: [target.projectName],
          title: gt`This workspace`,
          description: target.cwd,
          icon: <PierreEntryIcon pathValue="." kind="directory" theme={resolvedTheme} />,
          run: async () => openIn("."),
        }
      : null;
  const matchItems: CommandPaletteActionItem[] = matches.map((match) => ({
    kind: "action",
    value: `file:${match.path}`,
    searchTerms: [match.name, match.path],
    title: (
      <HighlightedFuzzyText
        active={hasMatchedQuery}
        value={match.name}
        indices={match.nameMatchIndices}
      />
    ),
    description: (
      <HighlightedFuzzyText
        active={hasMatchedQuery}
        value={match.path}
        indices={match.pathMatchIndices}
      />
    ),
    icon: (
      <PierreEntryIcon
        pathValue={match.path}
        kind={folders ? "directory" : "file"}
        theme={resolvedTheme}
      />
    ),
    run: async () => openIn(projectPanelPath(match.path)),
  }));
  const items = workspaceItem === null ? matchItems : [workspaceItem, ...matchItems];

  const hasPendingKeptRows = result.isPending && items.length > 0;
  const shownPendingKeptRows = useDelayedStatus(
    "project-file-picker",
    hasPendingKeptRows ? true : null,
    150,
  );
  const isSearchingKeptRows = hasPendingKeptRows && shownPendingKeptRows !== null;
  // Kept rows never re-trigger the primitive's auto-highlight event, so default to the first row.
  const activeItemValue = isSearchingKeptRows
    ? null
    : items.some((item) => item.value === highlightedItemValue)
      ? highlightedItemValue
      : (items[0]?.value ?? null);

  const emptyStateMessage = getEmptyStateMessage(
    query,
    result.error,
    result.isPending,
    messages,
    shownExtensions,
    folders,
  );
  const openLabel =
    program === undefined
      ? null
      : props.workingCopy === true
        ? gt`Open a working copy in ${{ program: program.name }}`
        : gt`Open in ${{ program: program.name }}`;

  return (
    <CommandPaletteContent
      aria-label={openLabel ?? gt`File picker`}
      autoHighlight="always"
      escapeLabel={gt({ context: "button, leaves the file picker" })`Back`}
      footerActionLabel={isSearchingKeptRows ? undefined : (openLabel ?? gt`Open file`)}
      footerTrailing={
        isSearchingKeptRows ? (
          <span className="flex items-center gap-1.5 text-xs">
            <Spinner size="xs" tone="muted" />
            {getPendingMessage(query, messages)}
          </span>
        ) : null
      }
      inputProps={{
        dir: "ltr",
        placeholder: folders
          ? gt`Search folders…`
          : shownExtensions === undefined
            ? gt`Search files…`
            : gt`Search ${{ extension: shownExtensions }} files…`,
      }}
      mode="none"
      items={items.map((item) => item.value)}
      onItemHighlighted={(value) => {
        setHighlightedItemValue(typeof value === "string" ? value : null);
      }}
      onValueChange={(value) => {
        setHighlightedItemValue(null);
        setQuery(value);
      }}
      panelSize="tall-list"
      testId="project-file-picker"
      value={query}
    >
      <CommandPaletteResults
        groups={
          items.length > 0 ? [{ value: "project-files", label: target.projectName, items }] : []
        }
        highlightedItemValue={activeItemValue}
        isActionsOnly={false}
        keybindings={keybindings}
        onExecuteItem={(item) => {
          if (item.kind !== "action" || result.isPending) return;
          props.setOpen(false);
          void item.run();
        }}
        emptyStateMessage={emptyStateMessage}
      />
    </CommandPaletteContent>
  );
}

export function ProjectFilePicker(props: ProjectFilePickerProps) {
  const active = useActiveProjectTarget();
  const target = props.target === undefined ? active : props.target;

  if (!target) {
    return <EmptyProjectFilePicker />;
  }

  return (
    <OpenProjectFilePicker
      setOpen={props.setOpen}
      {...(props.opensIn ? { opensIn: props.opensIn } : {})}
      {...(props.workingCopy === undefined ? {} : { workingCopy: props.workingCopy })}
      target={target}
      shownThread={active?.threadRef ?? null}
    />
  );
}
