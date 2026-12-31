import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { AgentCapabilityFlags } from "@getpaseo/protocol/agent-types";

export type RewindMode = "conversation" | "files" | "both";

// Older Claude hosts restore files first, even if the subsequent conversation fork fails.
export function needsRewindUpgrade(
  mode: RewindMode,
  provider: string | undefined,
  preparedClaudeRewind: boolean | undefined,
): boolean {
  return mode === "both" && (!provider || provider === "claude") && !preparedClaudeRewind;
}

export interface RewindMenuItem {
  mode: Exclude<RewindMode, "files">;
  label: string;
  testID: string;
}

export interface RewindMenuLabels {
  conversation: string;
}

const DEFAULT_REWIND_MENU_LABELS: RewindMenuLabels = {
  conversation: "Rewind conversation",
};

export function isRewindableMessage(messageId: string | undefined, text: string): boolean {
  return Boolean(messageId) && text.trim().length > 0;
}

/**
 * Whether a user prompt belongs to the active provider segment (after the latest provider switch).
 * Prompts from earlier provider segments cannot be rewound.
 */
export function isPromptInActiveSegment(
  timelineCursor: { anchorSeq?: number; seq?: number } | undefined,
  activeSegmentStartSeq: number | undefined,
): boolean {
  if (!activeSegmentStartSeq || activeSegmentStartSeq <= 0) return true;
  const anchor = timelineCursor?.anchorSeq ?? timelineCursor?.seq;
  if (anchor === undefined) return true;
  return anchor > activeSegmentStartSeq;
}

export function resolveRewindMenuItems(
  capabilities:
    | Pick<
        AgentCapabilityFlags,
        "supportsRewindConversation" | "supportsRewindFiles" | "supportsRewindBoth"
      >
    | null
    | undefined,
  labelsInput?: Partial<RewindMenuLabels>,
): RewindMenuItem[] {
  if (!capabilities?.supportsRewindBoth && !capabilities?.supportsRewindConversation) {
    return [];
  }
  // One user action. Never simulate a joint rewind with two independent RPCs.
  return [
    {
      mode: capabilities.supportsRewindBoth ? "both" : "conversation",
      label: labelsInput?.conversation ?? DEFAULT_REWIND_MENU_LABELS.conversation,
      testID: "rewind-menu-conversation",
    },
  ];
}

export function useRewindMenuItems(
  capabilities: Parameters<typeof resolveRewindMenuItems>[0],
): RewindMenuItem[] {
  const { t } = useTranslation();
  return useMemo(
    () =>
      resolveRewindMenuItems(capabilities, {
        conversation: t("rewind.actions.conversation"),
      }),
    [capabilities, t],
  );
}
