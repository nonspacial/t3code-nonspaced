import {
  AppWindowIcon,
  BoxIcon,
  BrushIcon,
  MusicIcon,
  RulerIcon,
  WorkflowIcon,
} from "lucide-react";

/** How the pane and Settings show a profile's program: its `icon`, or a window for any other. */
export function ProfileIcon(props: {
  readonly icon: string | undefined;
  readonly className?: string;
}) {
  switch (props.icon) {
    case "box":
      return <BoxIcon className={props.className} aria-hidden />;
    case "workflow":
      return <WorkflowIcon className={props.className} aria-hidden />;
    case "ruler":
      return <RulerIcon className={props.className} aria-hidden />;
    case "brush":
      return <BrushIcon className={props.className} aria-hidden />;
    case "music":
      return <MusicIcon className={props.className} aria-hidden />;
    default:
      return <AppWindowIcon className={props.className} aria-hidden />;
  }
}
