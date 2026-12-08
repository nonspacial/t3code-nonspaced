import { useGT } from "gt-react-native";
import { Pressable } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { programSymbol } from "./programSymbol";

/** Opens the thread's programs, beside its device and browser previews. */
export function ProgramsPreviewButton(props: {
  /** A running program's name, else the first the thread has. */
  readonly name: string;
  readonly icon: string | undefined;
  readonly onPress: () => void;
  readonly compact?: boolean;
}) {
  const compact = props.compact ?? true;
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Hosted programs`}
      accessibilityHint={gt`Watch and control ${{ program: props.name }} and the thread's other programs`}
      onPress={props.onPress}
      className={
        compact
          ? "size-11 shrink-0 items-center justify-center rounded-full active:bg-subtle"
          : "h-11 shrink-0 flex-row items-center justify-center gap-2 rounded-full px-4 active:bg-subtle"
      }
    >
      <SymbolView
        name={programSymbol(props.icon)}
        size={20}
        tintColorClassName="accent-icon"
        type="monochrome"
      />
      {!compact ? (
        <AppText numberOfLines={1} className="font-t3-medium text-xs text-foreground">
          {props.name}
        </AppText>
      ) : null}
    </Pressable>
  );
}
