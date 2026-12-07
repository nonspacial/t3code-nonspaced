import type { ReactNode } from "react";
import { View } from "react-native";

import { useAdaptiveWorkspaceLayout } from "./adaptive-workspace-context";

/** A slim row in the screen's bar, or a rail beside the content. */
export type RailOrientation = "row" | "rail";

/**
 * A screen's switcher and the content it switches: a row in the bar on a phone, so the content
 * keeps the width, and a side rail where the window has columns (an unfolded foldable or a
 * tablet). The content keeps its place in the tree, so a fold never remounts it.
 */
export function RailLayout(props: {
  /** The screen's bar, given the row when the switcher sits in it. */
  readonly renderBar: (row: ReactNode) => ReactNode;
  readonly renderRail: (orientation: RailOrientation) => ReactNode;
  readonly children: ReactNode;
}) {
  const { layout } = useAdaptiveWorkspaceLayout();
  const orientation: RailOrientation = layout.variant === "compact" ? "row" : "rail";
  const rail = props.renderRail(orientation);
  return (
    <>
      {props.renderBar(orientation === "row" ? rail : null)}
      <View className="flex-1 flex-row">
        {orientation === "rail" ? rail : null}
        <View className="min-w-0 flex-1">{props.children}</View>
      </View>
    </>
  );
}
