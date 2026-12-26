import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestLinkedThreadsResult } from "@t3tools/contracts/pullRequest";

import type { DraftId } from "./composerDraftStore";
import type { ActiveProjectTarget } from "./hooks/useActiveProjectTarget";
import type { ProgramToOpen } from "./components/programs/useOpenInProgram";
import {
  dispatchCommandPalette,
  isCommandPaletteMounted,
  isCommandPalettePopupMounted,
  useCommandPaletteStore,
} from "./commandPaletteStore";

export interface CommandPaletteLinkedThreads {
  readonly environmentId: EnvironmentId;
  readonly threads: PullRequestLinkedThreadsResult["threads"];
}

export interface CommandPaletteOpenDetail {
  readonly open?: "add-project" | "new-thread-in" | "program-files";
  /** With program-files: the project and thread to open in, such as the Programs pane's own. */
  readonly target?: ActiveProjectTarget | null;
  /** With program-files: how the picked file opens; without it, the profile's default. */
  readonly workingCopy?: boolean;
  /** With program-files: the program whose files it lists and opens; Blender without one. */
  readonly program?: ProgramToOpen;
  /** With add-project: the draft the new project is picked for. */
  readonly draftId?: DraftId | null;
  readonly query?: string;
  readonly linkedThreads?: CommandPaletteLinkedThreads;
}

export function openCommandPalette(detail: CommandPaletteOpenDetail = {}): void {
  // With no palette on screen (e.g. /pair) the request is dropped; kept in the
  // store, it would pop a stale palette once the app shell mounts.
  if (!isCommandPaletteMounted()) return;
  if (detail.open === "new-thread-in") {
    dispatchCommandPalette({ _tag: "OpenNewThreadIn" });
  } else if (detail.open === "program-files") {
    dispatchCommandPalette({
      _tag: "OpenBlendFiles",
      ...(detail.target === undefined ? {} : { target: detail.target }),
      ...(detail.workingCopy === undefined ? {} : { workingCopy: detail.workingCopy }),
      ...(detail.program === undefined ? {} : { program: detail.program }),
    });
  } else if (detail.open === "add-project") {
    dispatchCommandPalette({
      _tag: "OpenAddProject",
      ...(detail.draftId ? { draftId: detail.draftId } : {}),
    });
  } else if (detail.query !== undefined) {
    dispatchCommandPalette({
      _tag: "OpenSearch",
      query: detail.query,
      ...(detail.linkedThreads ? { linkedThreads: detail.linkedThreads } : {}),
    });
  } else {
    dispatchCommandPalette({ _tag: "SetOpen", open: true });
  }
}

/**
 * True while the palette popup is on screen, including its closing animation. The palette opens
 * in the main window only, so it never covers `view` when that is a thread pop-out.
 */
export function isCommandPaletteOpen(view?: Window): boolean {
  return (
    (view === undefined || view === window) &&
    (useCommandPaletteStore.getState().open || isCommandPalettePopupMounted())
  );
}
