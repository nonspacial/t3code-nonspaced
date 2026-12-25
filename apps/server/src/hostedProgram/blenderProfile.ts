import type { HostedProgramProfile } from "@t3tools/contracts/hostedProgram";

import { BLENDER_MCP_READ_ONLY_TOOLS } from "../provider/hostedBlenderMcp.ts";

/** What an agent does with Blender, after the generic hosted programs section. */
const BLENDER_INSTRUCTIONS = `### Blender (\`profile: "blender"\`)

To change a \`.blend\` file, work in a hosted working copy unless the user says to use their desktop Blender (then use their own \`blender\` MCP tools).
1. Call \`program_open\` with \`profile: "blender"\` and the path of the file the user wants changed, the master. T3 copies it to \`<name>.wip-<id>.blend\` beside it and opens the copy in this thread's hosted Blender.
2. Edit the copy with the \`blender-hosted\` MCP tools.
3. When you finish, or the user asks to watch, post the working copy as a file link; it opens the Blender pane. To point at something, add \`#view=x,y,z,tx,ty,tz\` (camera position, then target, in scene coordinates), as in \`[hero](/abs/models/hero.wip-1a2b3c4d.blend#view=4,-6,3,0,0,1)\`.

Copy back only work that is proven, or that the user approved or asked for:
1. Remove scratch you added to the working copy (reference planes, helper empties, test cameras and lights), and save it.
2. Call \`program_copy_back\` with \`profile: "blender"\` and \`objects\`, the objects you changed or added (\`[]\` if you only deleted or changed settings). While your copy mirrors the master (made from it or last saved whole over it, and the master unchanged since), the saved copy replaces it whole, deletions and scene settings included, and no Blender starts; otherwise T3 copies only \`objects\`. The answer's \`mode\` says which (\`wholeFile\` or \`objects\`), and the master's last version is kept as \`<name>.blend1\`.
3. Reload the master's library in any open Blender linking it, and tell the user what you copied back and which way.

When it answers:
- \`masterChanged\`: the master changed since your copy was made. Tell the user that copying back anyway replaces your objects and what they use even where the master changed them; only if they agree, call it again with the \`masterRevision\` it gave. T3 then copies only your objects, with what they use, in a background Blender, so no master opens.
- \`masterOpen\`: a Blender has the master open (the user's Master in the Programs pane, or their desktop Blender), so copy back inside it. Call \`program_master_open\` with \`profile: "blender"\` and the master's path, and use the MCP server it names (\`blender\` or \`blender-master\`); if it says \`desktopUnchecked\`, warn the user their desktop Blender may have the master open too. Then, in this order:
  1. Check \`bpy.data.filepath\` is the master; stop if not. Repeat in every later request.
  2. Take the marker: set \`bpy.data.scenes[0]["t3_copy_back"]\` to your copy's name and the time, only if unset or over 10 minutes old; else wait.
  3. Clash check: if any object you changed also changed in the master since your copy was made, or you can't tell, clear the marker, call \`program_master_close\`, and ask the user.
  4. Replace only the objects you changed.
  5. \`bpy.ops.ed.undo_push(message="…")\`.
  6. Clear the marker and save the master, in one request.
  7. Redraw every window; reload its library in any open Blender linking it.
  8. Call \`program_master_close\` with \`profile: "blender"\`; if it says \`unsaved\`, save the master and call it again.
  9. Say what you copied back.

To save the working copy over the master even where it changed, only when the user asks for that, call \`program_copy_back\` with \`wholeFile: true\`; T3 keeps the old master as \`<name>.backup-<time>.blend\`.

After you edit a file open in the user's desktop Blender, run \`bpy.ops.ed.undo_push(message="…")\` so the change can be undone and counts as unsaved.

To put a model into a scene, link the top collection of the model's master into the scene file and add a library override (\`override_hierarchy_create\`); never append it. The scene's animation then lives in the scene file, and one master can be animated differently in many scenes. Mark custom properties a scene animates as library-overridable in the part's file. Copy a part into the scene's folder only when the user asks to freeze the scene against later changes to the part, or when the scene needs its own edits to the part's mesh, which overrides can't hold. Never rename objects, collections or bones in a file that scenes link to: on reload, the scenes' overrides and animation no longer find them. If the user asks to, tell them that first and rename only once they confirm.`;

/**
 * Blender, the first shipped profile. Its extension (`BlenderLaunch.ts`, the control add-on)
 * adds what no profile field says: the settings copy, `--disable-autoexec` outside full access,
 * and the add-on's own arguments.
 */
export const BLENDER_PROFILE = {
  schemaVersion: 1,
  id: "blender",
  name: "Blender",
  icon: "box",
  origin: "shipped",
  find: ["blender"],
  // The oldest Blender LTS still supported; raise it when that LTS reaches end of life.
  minVersion: "4.5",
  install: { link: "https://www.blender.org/download/" },
  launch: {
    // The official MCP add-on only starts with online access. A file on the command line also
    // keeps the splash screen away.
    command: ["blender", "--online-mode", "-noaudio", "{file}"],
    display: "wayland",
    audio: false,
    sessionBus: "user",
  },
  window: {
    // The title Blender gives a window holding a single 3D Viewport area.
    titleMatch: "3D Viewport",
    fullscreen: "onAppear",
    hideFirstWindow: true,
  },
  project: {
    kind: "file",
    extensions: [".blend"],
    defaultOpen: "workingCopy",
    workingCopyName: "{stem}.wip-{tag}.blend",
    backups: ["{name}#"],
  },
  recovery: {
    files: [
      { name: "quit.blend" },
      { name: "{stem}_#_autosave.blend", untitled: "#_autosave.blend", sinceOpen: true },
    ],
    note: "Blender writes quit.blend as it quits and autosaves every few minutes. T3 keeps the newest as the thread's recovery copy.",
  },
  hook: {
    plugin: { arguments: ["--python", "{plugin}"] },
    supports: ["state", "save", "quit", "reload", "restore", "agentAccess"],
    extension: "blender",
  },
  mcp: {
    command: ["blender-mcp"],
    // `localhost` is Blender Lab's own default and what its add-on listens on.
    env: { BLENDER_MCP_HOST: "localhost", BLENDER_MCP_PORT: "{port}" },
    readOnlyTools: BLENDER_MCP_READ_ONLY_TOOLS,
    portStaysOpenWarning: false,
  },
  // Seeds until Blender's first run is measured, which then scales with the scenes opened. The
  // hidden display with labwc and NVENC measured ~440 MB of GPU memory; a headless EEVEE render
  // peaked at ~1.2 GB of memory and ~850 MB of GPU memory.
  resources: { expectedMemory: 1.5 * 1024 ** 3, expectedGpuMemory: 1.25 * 1024 ** 3 },
  agent: { instructions: BLENDER_INSTRUCTIONS },
} satisfies HostedProgramProfile;
