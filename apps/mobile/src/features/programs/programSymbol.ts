/** A profile's `icon` as the app draws it, or a window for any other, as web's rail does. */
export const programSymbol = (icon: string | undefined) => {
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
