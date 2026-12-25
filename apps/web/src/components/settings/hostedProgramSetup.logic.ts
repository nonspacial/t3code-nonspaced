import { type HostedProgramListing, hostedProgramBuiltIn } from "@t3tools/contracts/hostedProgram";

/**
 * The hosted programs route's search: `create` opens Create with agent's form, as the Programs
 * rail's `+` and the palette ask. Anything but `true` leaves it closed.
 */
export const validateHostedProgramsSearch = (
  raw: Record<string, unknown>,
): { create?: true | undefined } =>
  Object.hasOwn(raw, "create") ? { create: raw.create === true ? true : undefined } : {};

/**
 * What the drawer offers to get a profile's program onto this server: a setup thread to start,
 * the one running to open, or nothing once it is installed. Blender's setup has its own.
 */
export const installOffer = (
  listing: Pick<HostedProgramListing, "profile" | "program" | "setupThread">,
): "install" | "openThread" | null =>
  hostedProgramBuiltIn(listing.profile) || listing.program !== undefined
    ? null
    : listing.setupThread === undefined
      ? "install"
      : "openThread";
