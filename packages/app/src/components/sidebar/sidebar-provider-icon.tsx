import { View, type ViewStyle } from "react-native";
import { useProviderIcon } from "@/components/provider-icons";
import { DensityIcon } from "@/components/ui/density-icon";
import { useSidebarWorkspaceAgentField } from "./use-sidebar-workspace-agent";

export function WorkspaceProviderIcon({
  serverId,
  workspaceId,
}: {
  serverId: string;
  workspaceId: string;
}) {
  const provider = useSidebarWorkspaceAgentField(serverId, workspaceId, "provider");
  return provider ? <SidebarProviderIcon provider={provider} serverId={serverId} /> : null;
}

export function SidebarProviderIcon({
  provider,
  serverId,
}: {
  provider: string;
  serverId: string;
}) {
  const Icon = useProviderIcon(provider, serverId);
  let label = provider;
  if (provider === "claude") label = "Claude";
  else if (provider === "codex") label = "Codex";
  return (
    <View
      style={iconStyle}
      accessible
      accessibilityRole="image"
      accessibilityLabel={label}
      testID="sidebar-provider-icon"
    >
      <DensityIcon icon={Icon} size="xs" color="foregroundMuted" />
    </View>
  );
}

const iconStyle: ViewStyle = {
  flexShrink: 0,
  alignSelf: "center",
  alignItems: "center",
  justifyContent: "center",
};
