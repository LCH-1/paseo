import { describe, expect, it } from "vitest";
import { formatAgentModeLabel, formatModelLabel, formatThinkingOptionLabel } from "./labels";

describe("formatModelLabel", () => {
  it.each([
    ["claude-fable-5-2", "Fable 5.2"],
    ["claude-fable-5", "Fable 5"],
    ["claude-sonnet-4-6", "Sonnet 4.6"],
    ["claude-opus-4-6[1m]", "Opus 4.6 1M"],
    ["claude-haiku-4-5-20251001", "Haiku 4.5"],
    ["claude-fable-5-2-custom", "claude-fable-5-2-custom"],
    ["claude-custom-4-5", "claude-custom-4-5"],
    ["gpt-6.1-sol", "gpt-6.1-sol"],
    ["Default (Sonnet 4.6)", "Default (Sonnet 4.6)"],
  ])("formats %s for display only", (id, label) => {
    expect(formatModelLabel(id)).toBe(label);
  });
});

describe("formatAgentModeLabel", () => {
  it("sentence-cases provider mode labels", () => {
    expect(formatAgentModeLabel({ id: "plan", label: "Plan" })).toBe("Plan");
    expect(formatAgentModeLabel({ id: "full-access", label: "Full Access" })).toBe("Full access");
    expect(formatAgentModeLabel({ id: "auto-review", label: "Auto-review" })).toBe("Auto-review");
    expect(formatAgentModeLabel({ id: "read_only", label: "read_only" })).toBe("Read only");
    expect(formatAgentModeLabel({ id: "acceptEdits", label: "acceptEdits" })).toBe("Accept edits");
  });

  it("splits compact mode ids when no provider label is available", () => {
    expect(formatAgentModeLabel({ id: "auto-review" })).toBe("Auto review");
  });
});

describe("formatThinkingOptionLabel", () => {
  it("formats compact thinking option labels for display", () => {
    expect(formatThinkingOptionLabel({ id: "none", label: "none" })).toBe("None");
    expect(formatThinkingOptionLabel({ id: "low", label: "low" })).toBe("Low");
    expect(formatThinkingOptionLabel({ id: "medium", label: "medium" })).toBe("Medium");
    expect(formatThinkingOptionLabel({ id: "high", label: "high" })).toBe("High");
    expect(formatThinkingOptionLabel({ id: "xhigh", label: "xhigh" })).toBe("Extra high");
  });

  it("sentence-cases split provider labels", () => {
    expect(formatThinkingOptionLabel({ id: "extra_high", label: "extra_high" })).toBe("Extra high");
    expect(formatThinkingOptionLabel({ id: "think-hard", label: "think-hard" })).toBe("Think hard");
    expect(formatThinkingOptionLabel({ id: "xhigh", label: "XHigh" })).toBe("Extra high");
  });

  it("preserves provider-supplied xhigh labels with extra detail", () => {
    expect(formatThinkingOptionLabel({ id: "xhigh", label: "XHigh (56 | 8m)" })).toBe(
      "X high (56 | 8m)",
    );
    expect(formatThinkingOptionLabel({ id: "xhigh", label: "XHigh (45 | 6m)" })).toBe(
      "X high (45 | 6m)",
    );
    expect(formatThinkingOptionLabel({ id: "xhigh" })).toBe("Extra high");
    expect(formatThinkingOptionLabel({ id: "xhigh", label: "Extra high" })).toBe("Extra high");
  });
});
