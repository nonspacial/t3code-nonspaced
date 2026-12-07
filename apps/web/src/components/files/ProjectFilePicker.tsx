import { useAtomValue } from "@effect/atom-react";
import { PROJECT_SEARCH_ENTRIES_MAX_LIMIT } from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";

import type { MessageResolver } from "~/i18n/messages";

import { useActiveProjectTarget, type ActiveProjectTarget } from "~/hooks/useActiveProjectTarget";
import { useTheme } from "~/hooks/useTheme";
import { useRightPanelStore } from "~/rightPanelStore";
import { primaryServerKeybindingsAtom } from "~/state/server";

import { PierreEntryIcon } from "../chat/PierreEntryIcon";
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
import { requestHostedBlenderOpen } from "../blender/paletteOpen";
import { BLENDER_PROFILE_ID } from "@t3tools/contracts";
import type { ProgramToOpen } from "../programs/useOpenInProgram";

interface ProjectFilePickerProps {
  readonly setOpen: (open: boolean) => void;
  /** Lists only that program's files and opens the one picked in the thread's hosted program. */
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

function getEmptyStateMessage(
  query: string,
  error: string | null,
  isPending: boolean,
  resolve: MessageResolver,
  /** The one kind of file a program lists, with its dot. */
  extension: string | undefined,
): string {
  if (error) return error;
  const isSearching = query.trim().length > 0;
  if (isPending)
    return isSearching
      ? resolve(msg("Searching workspace files…"))
      : resolve(msg("Indexing workspace files…"));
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
  const extension = program?.extension;
  // Decided once per host: a host from before `extension` ignores it, so it gets the extension
  // as its query, as many results as one search returns, and the check below. Only Blender's
  // files were ever listed from such a host.
  const byExtension =
    useServerConfigs().get(target.environmentId)?.environment?.capabilities.searchByExtension ===
    true;
  const oldHost = extension !== undefined && !byExtension;
  const result = useProjectFilePickerQuery(
    target.environmentId,
    target.cwd,
    oldHost && query.trim() === "" ? extension : query,
    oldHost ? PROJECT_SEARCH_ENTRIES_MAX_LIMIT : PROJECT_FILE_PICKER_RESULT_LIMIT,
    extension !== undefined && byExtension ? { extension } : undefined,
    messages,
  );
  const { resolvedTheme } = useTheme();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const matches = getProjectFilePickerMatches(
    extension !== undefined
      ? result.entries.filter((entry) => entry.path.toLowerCase().endsWith(extension.toLowerCase()))
      : result.entries,
    result.matchedQuery,
  );
  // The old host's extension query highlights nothing the person typed.
  const hasMatchedQuery = /\S/.test(result.matchedQuery) && (!oldHost || /\S/.test(query));
  const items: CommandPaletteActionItem[] = matches.map((match) => ({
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
    icon: <PierreEntryIcon pathValue={match.path} kind="file" theme={resolvedTheme} />,
    run: async () => {
      if (program !== undefined) {
        requestHostedBlenderOpen(
          target.threadRef,
          match.path,
          props.shownThread,
          props.workingCopy,
          program.id === BLENDER_PROFILE_ID ? undefined : program,
        );
      } else useRightPanelStore.getState().openFile(target.threadRef, match.path);
    },
  }));

  // Kept rows never re-trigger the primitive's auto-highlight event, so default to the first row.
  const activeItemValue = items.some((item) => item.value === highlightedItemValue)
    ? highlightedItemValue
    : (items[0]?.value ?? null);

  const emptyStateMessage = getEmptyStateMessage(
    query,
    result.error,
    result.isPending,
    messages,
    extension,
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
      footerActionLabel={openLabel ?? gt`Open file`}
      inputProps={{
        placeholder:
          program === undefined
            ? gt`Search files…`
            : gt`Search ${{ extension: program.extension }} files…`,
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
