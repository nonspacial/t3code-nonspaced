import type { HostedProgramProfile } from "@t3tools/contracts";

/**
 * FreeCAD, opened directly on its file, with no hook: unsaved comes from its title, and a save
 * from Ctrl+S confirmed by the title or the file. Its titles are `<doc> - FreeCAD <version>`, with
 * `* ` before the name while unsaved; its splash and start page say only `FreeCAD`.
 */
export const FREECAD_PROFILE = {
  schemaVersion: 1,
  id: "freecad",
  name: "FreeCAD",
  icon: "ruler",
  origin: "shipped",
  // `org.freecad.FreeCAD` is the Flatpak's, on PATH where Flatpak exports its programs.
  find: ["freecad", "FreeCAD", "org.freecad.FreeCAD"],
  install: {
    link: "https://www.freecad.org/downloads.php",
    steps: {
      arch: ["sudo pacman -S --needed freecad"],
      debian: ["sudo apt install freecad"],
      ubuntu: ["sudo apt install freecad"],
      fedora: ["sudo dnf install freecad"],
      flatpak: ["flatpak install flathub org.freecad.FreeCAD"],
    },
  },
  launch: {
    // Never `--single-instance`: it would hand the file to the person's desktop FreeCAD.
    command: ["freecad", "{file}"],
    display: "wayland",
    audio: false,
    sessionBus: "user",
    // Its lock and recovery files go there, apart from the desktop FreeCAD's.
    tempDirEnv: ["FREECAD_USER_TEMP"],
  },
  window: {
    titleMatch: "- FreeCAD",
    fullscreen: "onAppear",
    hideFirstWindow: false,
    unsavedTitleMarker: "*",
  },
  project: { kind: "file", extensions: [".FCStd"], defaultOpen: "direct" },
  recovery: {
    files: [],
    note: "FreeCAD autosaves recovery files into this program's own temporary folder, apart from your desktop FreeCAD's. T3 Code doesn't keep them yet: they go with that folder when the program ends.",
  },
  quit: { saveShortcut: "Ctrl+S" },
  // With a small part open, FreeCAD measured ~510 MB of memory (~710 MB with the hidden display)
  // and ~40 MB of GPU memory; the hidden display with labwc and NVENC adds ~440 MB of GPU memory.
  resources: { expectedMemory: 768 * 1024 ** 2, expectedGpuMemory: 512 * 1024 ** 2 },
} satisfies HostedProgramProfile;
