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
import { type CommandPaletteActionItem, type PaletteProgram } from "../CommandPalette.logic";
import { CommandPaletteResults } from "../CommandPaletteResults";
import {
  getProjectFilePickerMatches,
  groupMatchRanges,
  PROJECT_FILE_PICKER_RESULT_LIMIT,
} from "./ProjectFilePicker.logic";
import { useProjectFilePickerQuery } from "./projectFilesQueryState";
import { useServerConfigs } from "~/state/entities";
import { requestHostedBlenderOpen } from "../blender/paletteOpen";
import { useOpenProgramFile } from "../programs/useOpenProgramFile";

interface ProjectFilePickerProps {
  readonly setOpen: (open: boolean) => void;
  /** Lists only that program's files and opens the one picked in the thread's hosted program. */
  readonly opensIn?: "blender";
  /**
   * The project and thread to pick for, such as the Programs pane's own; null where that thread
   * has no project. Absent picks for the thread on screen.
   */
  readonly target?: ActiveProjectTarget | null;
  /** With `opensIn`: how the picked file opens; without it, the profile's default. */
  readonly workingCopy?: boolean;
  /** With `opensIn`: the program other than Blender whose files it lists and opens. */
  readonly program?: PaletteProgram;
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
  blendOnly: boolean,
  program: PaletteProgram | undefined,
): string {
  if (error) return error;
  const isSearching = query.trim().length > 0;
  if (isPending)
    return isSearching
      ? resolve(msg("Searching workspace files…"))
      : resolve(msg("Indexing workspace files…"));
  if (program !== undefined) {
    const extension = program.extensions.join(", ");
    return isSearching
      ? resolve(msg`No matching ${{ extension }} files.`)
      : resolve(msg`No ${{ extension }} files in this project.`);
  }
  if (blendOnly) {
    return isSearching
      ? resolve(msg("No matching .blend files."))
      : resolve(msg("No .blend files in this project."));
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
  const blendOnly = props.opensIn === "blender";
  // Another program's files, which open in it; otherwise `.blend` files open in Blender.
  const program = blendOnly ? props.program : undefined;
  const extensions = program?.extensions ?? [".blend"];
  const extension = extensions[0] ?? ".blend";
  const isListed = (path: string) =>
    extensions.some((candidate) => path.toLowerCase().endsWith(candidate.toLowerCase()));
  const openProgramFile = useOpenProgramFile();
  // Decided once per host: a host from before `extension` ignores it, so it gets the old ".blend"
  // query, as many results as one search returns, and the check below.
  const byExtension =
    useServerConfigs().get(target.environmentId)?.environment?.capabilities.searchByExtension ===
    true;
  const result = useProjectFilePickerQuery(
    target.environmentId,
    target.cwd,
    blendOnly && !byExtension && query.trim() === "" ? extension : query,
    blendOnly && !byExtension ? PROJECT_SEARCH_ENTRIES_MAX_LIMIT : PROJECT_FILE_PICKER_RESULT_LIMIT,
    blendOnly && byExtension ? { extension } : undefined,
    messages,
  );
  const { resolvedTheme } = useTheme();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const matches = getProjectFilePickerMatches(
    blendOnly ? result.entries.filter((entry) => isListed(entry.path)) : result.entries,
    result.matchedQuery,
  );
  // The old ".blend" query highlights nothing the person typed.
  const hasMatchedQuery = /\S/.test(result.matchedQuery) && (!blendOnly || /\S/.test(query));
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
        await openProgramFile(target.threadRef, match.path, program);
      } else if (blendOnly) {
        requestHostedBlenderOpen(
          target.threadRef,
          match.path,
          props.shownThread,
          props.workingCopy,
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
    blendOnly,
    program,
  );

  const label =
    program !== undefined
      ? gt`Open in ${{ program: program.name }}`
      : blendOnly
        ? gt`Open in Blender`
        : null;
  return (
    <CommandPaletteContent
      aria-label={label ?? gt`File picker`}
      autoHighlight="always"
      escapeLabel={gt({ context: "button, leaves the file picker" })`Back`}
      footerActionLabel={label ?? gt`Open file`}
      inputProps={{
        placeholder:
          program !== undefined
            ? gt`Search ${{ extension: extensions.join(", ") }} files…`
            : blendOnly
              ? gt`Search .blend files…`
              : gt`Search files…`,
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
      {...(props.program === undefined ? {} : { program: props.program })}
      target={target}
      shownThread={active?.threadRef ?? null}
    />
  );
}
