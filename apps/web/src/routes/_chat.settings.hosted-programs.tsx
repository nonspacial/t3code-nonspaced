import { createFileRoute } from "@tanstack/react-router";
import { HostedProgramsSettingsPanel } from "../components/settings/HostedProgramsSettings";

export const Route = createFileRoute("/_chat/settings/hosted-programs")({
  component: HostedProgramsSettingsPanel,
});
