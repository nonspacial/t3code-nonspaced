import { createFileRoute } from "@tanstack/react-router";
import { HostedProgramsSettingsPanel } from "../components/settings/HostedProgramsSettings";

export const Route = createFileRoute("/_chat/settings/hosted-programs")({
  // `create`: Create with agent's form is open, as the Programs rail's `+` and the palette ask.
  validateSearch: (raw: Record<string, unknown>): { create?: true | undefined } =>
    Object.hasOwn(raw, "create") ? { create: raw.create === true ? true : undefined } : {},
  component: HostedProgramsSettingsPanel,
});
