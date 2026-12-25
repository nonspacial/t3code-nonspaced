import type { HostedProgramProfile } from "@t3tools/contracts/hostedProgram";

import type { OsRelease } from "./setupChecks.ts";

const distroOf = (release: OsRelease | null) =>
  release === null
    ? "unknown"
    : release.idLike.length === 0
      ? release.id
      : `${release.id} (like ${release.idLike.join(", ")})`;

/** A profile's install steps for this distro: its own id first, then a family's, then `linux`. */
const installStepsFor = (
  profile: HostedProgramProfile,
  release: OsRelease | null,
): ReadonlyArray<string> | null => {
  const steps = profile.install?.steps;
  if (steps === undefined) return null;
  const keys = [...(release === null ? [] : [release.id, ...release.idLike]), "linux"];
  for (const key of keys) {
    const found = steps[key];
    if (found !== undefined) return found;
  }
  return null;
};

/** A step that runs a script it downloads, which T3 Code hasn't read at the version it fetches. */
const runsFetchedCode = (step: string) =>
  /\b(curl|wget)\b/.test(step) &&
  /\|\s*(sudo\s+)?(ba|z|da)?sh\b|\b(ba|z|da)?sh\s+(<\(|-c\b)/.test(step);

const SUDO_RULE =
  "- When a command needs sudo, ask for the password with T3 Code's private secret card (the `request_secret` tool, with `delivery: \"file\"`), then run `sudo -S -p '' <command> < \"$file\"`. Never ask for a password in chat. If you don't have `request_secret`, don't run sudo: give the person the commands to run in their own terminal.";

const mcpRule = (name: string) =>
  [
    `- After the profile is saved, look for an existing MCP server for ${name} (its own, or a maintained one others use), with a few searches at most. If you find one, propose it in this thread: what it is, where it comes from, what it can do, and the \`mcp\` entry you would add to the profile, with T3 Code's placeholders (\`{port}\`, \`{folder}\`, \`{file}\`, \`{instanceId}\`) for what changes per launch. If there is none, say so. Don't write an MCP server unless the person asks for one.`,
    '- Never install third-party code the person didn\'t name (an MCP server, a plugin, a script from the web) in the turn you find it. Propose it, ask in so many words ("Shall I install it and add it to the profile?"), and wait for their answer. Code the person named for you to install (in their notes or a reply) is theirs to ask for: install it.',
  ].join("\n");

const testSteps = (id: string, name: string) =>
  [
    `Test it as T3 Code tests a profile:`,
    `1. \`program_open\` with profile \`${id}\`, with no path unless ${name} needs a file to start.`,
    `2. \`program_screenshot\` with profile \`${id}\`: check the pane shows ${name}'s main window. If it shows something else, fix the window rule and test again.`,
    `3. \`program_quit\` with profile \`${id}\`, without saving: ${name} should exit, or show its own save prompt in the pane.`,
    `4. Report back with that screenshot: what you found, what the profile runs, and how the close went.`,
    "",
    `T3 Code marks the profile tested itself when the window matched and the close was answered. Never say it is tested on your own word; Settings › Hosted programs shows T3 Code's mark.`,
  ].join("\n");

const allowAgentsRule = (name: string) =>
  `- If \`program_open\` refuses because agents aren't allowed for ${name}, ask the person to switch on "Allow agents" for it in Settings › Hosted programs.`;

const confirmRule = (name: string) =>
  `- If \`program_open\` refuses because no one has confirmed the profile, or because agents aren't allowed for ${name}, don't work around it (no other profile, no launching ${name} yourself). Report what you saved and your MCP proposal, end with "Confirm ${name} and switch on Allow agents for it in Settings › Hosted programs, and I'll test it", and end your turn. T3 Code messages you here once both are done.`;

/** Install with agent: a shipped profile's program is missing, and the agent installs it. */
export const programInstallPrompt = (
  profile: HostedProgramProfile,
  release: OsRelease | null,
  /** T3's own profile as it ships, whose steps run as they are; any other's are a proposal. */
  options: { readonly shipped: boolean },
): string => {
  const steps = installStepsFor(profile, release);
  return [
    `Install ${profile.name} on this machine so T3 Code can host it in the Programs pane (profile \`${profile.id}\`).`,
    "",
    `Distro: ${distroOf(release)}.`,
    `T3 Code looks for it as: ${profile.find.map((entry) => `\`${entry}\``).join(", ")}, and found none of them.`,
    ...(profile.install?.link === undefined
      ? []
      : [`About ${profile.name}: ${profile.install.link}`]),
    "",
    ...(steps === null
      ? [
          `${profile.name}'s profile has no install steps for this distro: find the right way to install it here, tell the person what you would run, and run it only once they say yes.`,
        ]
      : options.shipped && !steps.some(runsFetchedCode)
        ? [
            `${profile.name}'s profile ships these install steps, and the person asked for them by choosing Install with agent. Run them unless something on this machine says they won't work here; if one fails, find what this machine needs instead:`,
            "```sh",
            ...steps,
            "```",
          ]
        : [
            `${
              options.shipped
                ? `${profile.name}'s profile ships these install steps, but one runs a script it downloads, which T3 Code hasn't read at the version it fetches`
                : `${profile.name}'s profile names these install steps, but a person or an agent wrote or changed them, not T3 Code`
            }: they are a proposal. Show them to the person, say what each does, and run them only once the person says yes to them; until then, install nothing:`,
            "```sh",
            ...steps,
            "```",
          ]),
    "",
    "Rules:",
    SUDO_RULE,
    `- Install ${profile.name} and what it needs, nothing else, and put it where the profile looks. Don't change the profile: it is T3 Code's.`,
    mcpRule(profile.name),
    allowAgentsRule(profile.name),
    "- Explain any step you couldn't finish. T3 Code checks again whether it is installed when your turn ends.",
    "",
    testSteps(profile.id, profile.name),
  ].join("\n");
};

/** Create with agent: a program no profile covers, which the agent finds, describes and tests. */
export const programCreatePrompt = (input: {
  readonly id: string;
  readonly name: string;
  readonly notes: string;
  readonly release: OsRelease | null;
}): string =>
  [
    `Make a hosted program profile for ${input.name} so T3 Code can host it in the Programs pane.`,
    "",
    `The person's notes: ${input.notes === "" ? "none." : input.notes}`,
    `Distro: ${distroOf(input.release)}.`,
    "",
    `1. Find ${input.name} on this machine: a command on PATH, a launcher, a Flatpak, an AppImage, or a Wine prefix. If it isn't installed, say how it could be installed and ask the person before installing it.`,
    `2. Save the profile first, before any research: read \`program_profiles\` for how T3 Code's profiles are written, then call \`program_profile_save\` with id \`${input.id}\`. Make its window rule (\`window.titleMatch\` or \`window.appIdMatch\`) match ${input.name}'s main window and nothing else, and set \`window.unsavedTitleMarker\` and \`quit.saveShortcut\` when ${input.name} has them. A Windows program under Wine runs in a Wine desktop of its own: T3 Code starts one when the command's program is \`wine\` or \`wine64\`; a launcher that runs Wine itself needs \`launch.wineDesktop: true\` and must start the program in it: \`explorer "/desktop=$T3_WINE_DESKTOP" "$(winepath -w "$T3_WINE_FIT")" program.exe args\` when \`T3_WINE_FIT\` is set (T3 Code's program that keeps the main window filling the desktop), else \`explorer "/desktop=$T3_WINE_DESKTOP" program.exe args\`.`,
    `3. Look for an MCP server for ${input.name} and propose it (rules below).`,
    "4. Test the profile (below), then report.",
    "",
    "Rules:",
    SUDO_RULE,
    confirmRule(input.name),
    mcpRule(input.name),
    "",
    testSteps(input.id, input.name),
  ].join("\n");

/** Sent to a Create with agent thread once the person confirms its profile. */
export const programConfirmedPrompt = (
  profile: Pick<HostedProgramProfile, "id" | "name">,
): string =>
  [
    `The person confirmed the \`${profile.id}\` profile (${profile.name}) in Settings › Hosted programs.`,
    "",
    testSteps(profile.id, profile.name),
  ].join("\n");

/** A Create with agent profile id from the program's name: `TouchDesigner 2025` is `touchdesigner-2025`. */
export const profileIdFor = (name: string) => {
  const slug = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const id = /^[a-z]/.test(slug) ? slug : slug === "" ? "program" : `program-${slug}`;
  return id.slice(0, 48).replace(/-+$/, "");
};
