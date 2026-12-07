import type { CopyStatus, RailItem } from "@t3tools/client-runtime/state/hosted-programs";
import type { HostedBlenderRole } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useRef } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { PaneSheet } from "../../components/ui/PaneSheet";
import { cn } from "../../lib/cn";
import { formSheetDetents } from "../../native/sheet-surface";

const baseName = (relativePath: string) => relativePath.split("/").at(-1) ?? relativePath;

function StatusDot(props: { readonly status: CopyStatus }) {
  return (
    <View
      className={cn(
        "h-2 w-2 rounded-full",
        props.status === "running"
          ? "bg-adaptive-emerald-600-400"
          : props.status === "starting"
            ? "bg-warning"
            : props.status === "failed"
              ? "bg-danger"
              : "bg-subtle-strong",
      )}
    />
  );
}

/**
 * The copies menu as a bottom sheet: the program's working copy and its master, each with its
 * state and file, and Copy back where the host can. A choice runs once the sheet has closed:
 * presenting over a closing sheet races its dismissal.
 */
export function CopiesSheet(props: {
  readonly item: RailItem | null;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onShowCopy: (role: HostedBlenderRole) => void;
  /** Absent where the host can't copy back, or this session may not. */
  readonly onCopyBack?: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const afterClose = useRef<(() => void) | null>(null);
  const copies = props.item?.copies ?? null;
  const choose = (action: () => void) => {
    afterClose.current = action;
    props.onClose();
  };
  const closed = () => {
    props.onClose();
    const action = afterClose.current;
    afterClose.current = null;
    action?.();
  };
  const statusText = (status: CopyStatus) =>
    status === "running"
      ? gt`Running`
      : status === "starting"
        ? gt`Starting`
        : status === "failed"
          ? gt`Didn't start`
          : gt`Not running`;
  if (props.item === null || copies === null) return null;
  return (
    <PaneSheet
      isOpen={props.open}
      detents={formSheetDetents(0.42, 0.6)}
      onDismiss={closed}
      onNativeDismiss={closed}
    >
      <View className="gap-4 px-4 pt-5" style={{ paddingBottom: Math.max(insets.bottom, 16) }}>
        <AppText className="px-2 font-t3-bold text-lg">
          {gt`${{ program: props.item.name }} copies`}
        </AppText>
        <ListSection>
          <ListChoiceRow
            label={gt`Working copy`}
            leading={<StatusDot status={copies.workingStatus} />}
            description={`${statusText(copies.workingStatus)} · ${copies.working ?? gt`Not open`}`}
            selected={copies.shown === "working"}
            onPress={() => choose(() => props.onShowCopy("working"))}
          />
          <ListChoiceRow
            label={gt({ context: "the master .blend file" })`Master`}
            leading={<StatusDot status={copies.masterStatus} />}
            description={`${statusText(copies.masterStatus)} · ${copies.master}`}
            meta={
              <AppText className="text-xs text-foreground-muted">
                {gt`Shared with the threads working on it`}
              </AppText>
            }
            selected={copies.shown === "master"}
            separated
            onPress={() => choose(() => props.onShowCopy("master"))}
          />
        </ListSection>
        {props.onCopyBack === undefined || copies.copyBackTo === null ? null : (
          <ListSection>
            <ListActionRow
              label={gt`Copy back to ${{ master: baseName(copies.copyBackTo) }}`}
              onPress={() => {
                const copyBack = props.onCopyBack;
                if (copyBack !== undefined) choose(copyBack);
              }}
            />
          </ListSection>
        )}
      </View>
    </PaneSheet>
  );
}
