import type { RailItem } from "@t3tools/client-runtime/state/hosted-programs";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";

/** A profile's `icon` as the app draws it, or a window for any other, as web's rail does. */
const symbolOf = (icon: string | undefined) => {
  switch (icon) {
    case "box":
      return "cube";
    case "workflow":
      return "flowchart";
    case "ruler":
      return "ruler";
    case "brush":
      return "paintbrush";
    case "music":
      return "music.note";
    default:
      return "macwindow";
  }
};

/**
 * The thread's programs with web's marks: running, how the last run ended, unsaved (filled for
 * yes, hollow when it can't tell) and an agent at work, with `›` on a program that has copies.
 * A row above the stream on a phone; a rail beside it where the window has columns.
 */
export function ProgramRail(props: {
  readonly items: ReadonlyArray<RailItem>;
  readonly activeId: string | null;
  readonly orientation: "row" | "rail";
  readonly onTap: (item: RailItem) => void;
}) {
  const gt = useGT();
  return (
    <View
      accessibilityRole="tablist"
      accessibilityLabel={gt`Hosted programs`}
      className={cn(
        "items-center gap-1.5",
        props.orientation === "row" ? "flex-row" : "w-14 border-r border-border-subtle py-2",
      )}
    >
      {props.items.map((item) => {
        const active = item.id === props.activeId;
        const states = [
          item.running ? gt`Running` : null,
          item.unsaved === "yes"
            ? gt`unsaved changes`
            : item.unsaved === "unknown"
              ? gt`can't tell if unsaved`
              : null,
          item.agentWorking ? gt`agent working` : null,
          item.ended === "crashed"
            ? gt`crashed`
            : item.ended === "failed"
              ? gt`didn't start`
              : item.ended === "closed"
                ? gt`closed`
                : null,
          item.copies === null ? null : gt`has a working copy and a master`,
        ].filter((state) => state !== null);
        return (
          <Pressable
            key={item.id}
            testID={`program-${item.id}`}
            accessibilityRole="tab"
            accessibilityLabel={item.name}
            accessibilityHint={states.join(", ")}
            accessibilityState={{ selected: active }}
            onPress={() => props.onTap(item)}
            className={cn(
              "h-10 flex-row items-center justify-center rounded-lg px-2",
              active ? "bg-subtle-strong" : "bg-transparent",
            )}
          >
            <View className="h-9 w-9 items-center justify-center">
              <SymbolView
                name={symbolOf(item.icon)}
                size={20}
                tintColorClassName={active ? "accent-foreground" : "accent-icon"}
              />
              {item.running ? (
                <View className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-adaptive-emerald-600-400" />
              ) : item.ended !== null ? (
                <View
                  className={cn(
                    "absolute top-1 right-1 h-1.5 w-1.5 rounded-full",
                    item.ended === "closed" ? "bg-foreground-muted" : "bg-danger",
                  )}
                />
              ) : null}
              {item.unsaved === "yes" || item.unsaved === "unknown" ? (
                <View
                  className={cn(
                    "absolute right-1 bottom-1 h-1.5 w-1.5 rounded-full",
                    item.unsaved === "yes" ? "bg-warning" : "border border-warning",
                  )}
                />
              ) : null}
              {/* Static: an agent's call can hold the program for a long time. */}
              {item.agentWorking ? (
                <View className="absolute bottom-0.5 left-0.5 h-3 w-3 items-center justify-center rounded-full bg-primary">
                  <SymbolView
                    name="brain"
                    size={8}
                    tintColorClassName="accent-primary-foreground"
                  />
                </View>
              ) : null}
            </View>
            {item.copies === null ? null : (
              <SymbolView name="chevron.right" size={10} tintColorClassName="accent-icon-subtle" />
            )}
          </Pressable>
        );
      })}
    </View>
  );
}
