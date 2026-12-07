import { createFileRoute } from "@tanstack/react-router";
import { validateHostedProgramsSearch } from "../components/settings/hostedProgramSetup.logic";
import { HostedProgramsSettingsPanel } from "../components/settings/HostedProgramsSettings";

export const Route = createFileRoute("/_chat/settings/hosted-programs")({
  validateSearch: validateHostedProgramsSearch,
  component: HostedProgramsSettingsPanel,
});
