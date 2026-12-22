import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import { describe, expect, it } from "vitest";
import { findModelByReference, pickerModelOptions } from "./model-catalog";

describe("findModelByReference", () => {
  it("prefers an exact model id over another model's alias", () => {
    const models: AgentModelDefinition[] = [
      {
        provider: "claude",
        id: "canonical-model",
        label: "Canonical model",
        aliases: ["gateway-model"],
      },
      {
        provider: "claude",
        id: "gateway-model",
        label: "Exact gateway model",
      },
    ];

    expect(findModelByReference(models, "gateway-model")?.label).toBe("Exact gateway model");
  });
});

describe("pickerModelOptions", () => {
  it.each(["claude", "claude-123456abcdef"])(
    "keeps only the offered 5.5 releases for Opus and Sonnet on %s",
    (provider) => {
      const ids = [
        "claude-opus-5-6",
        "claude-opus-5-5",
        "claude-opus-5",
        "claude-sonnet-5-6[1m]",
        "claude-sonnet-5-5",
        "claude-sonnet-4-6",
        "claude-fable-5-2",
        "claude-haiku-5-5",
        "sonnet",
        "opus",
      ];
      const models = ids.map((id) => ({ id, provider, label: id }));
      const before = structuredClone(models);
      expect(pickerModelOptions(models).map((x) => x.id)).toEqual([
        "claude-opus-5-5",
        "claude-sonnet-5-5",
        "claude-fable-5-2",
        "claude-haiku-5-5",
      ]);
      expect(models).toEqual(before);
      expect(findModelByReference(models, "claude-opus-5-6")).toBe(models[0]);
    },
  );
  it("keeps unrelated providers and never invents 5.5 or exposes unavailable rows", () => {
    const other = { provider: "copilot", id: "claude-opus-5-6", label: "Other" };
    expect(
      pickerModelOptions([
        other,
        { ...other, provider: "claude" },
        { ...other, provider: "claude", id: "claude-opus-5-5", isSelectable: false },
      ]),
    ).toEqual([other]);
    expect(pickerModelOptions(null)).toEqual([]);
  });
});
