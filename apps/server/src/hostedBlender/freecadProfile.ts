import { FREECAD_PROFILE_ID, type HostedProgramProfile } from "@t3tools/contracts";

/**
 * FreeCAD, opened directly on its file, with no hook: unsaved comes from its title, and a save
 * from Ctrl+S confirmed by the title or the file. Its titles are `<doc> - FreeCAD <version>`, with
 * `* ` before the name while unsaved; its splash and start page say only `FreeCAD`.
 */
export const FREECAD_PROFILE = {
  schemaVersion: 1,
  id: FREECAD_PROFILE_ID,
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
    // Its title says `Unnamed`, then shows `*` for about a second, while it loads the file.
    titleSettleMs: 2000,
    placeholderTitles: ["Unnamed"],
  },
  project: { kind: "file", extensions: [".FCStd"], defaultOpen: "direct" },
  recovery: {
    files: [],
    note: "FreeCAD autosaves recovery files into this thread's own temporary folder for it, apart from your desktop FreeCAD's. After a crash or a stop, FreeCAD offers to recover them when you open it again in this thread; a clean close or a discard removes them.",
  },
  quit: { saveShortcut: "Ctrl+S" },
  // With a small part open, FreeCAD measured ~510 MB of memory (~710 MB with the hidden display)
  // and ~40 MB of GPU memory; the hidden display with labwc and NVENC adds ~440 MB of GPU memory.
  resources: { expectedMemory: 768 * 1024 ** 2, expectedGpuMemory: 512 * 1024 ** 2 },
} satisfies HostedProgramProfile;
