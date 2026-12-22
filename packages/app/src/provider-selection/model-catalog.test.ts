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
    "keeps the newest offered releases for Opus and Sonnet on %s",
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
        "claude-opus-5-6",
        "claude-sonnet-5-6[1m]",
        "claude-fable-5-2",
        "claude-haiku-5-5",
      ]);
      expect(models).toEqual(before);
      expect(findModelByReference(models, "claude-opus-5-6")).toBe(models[0]);
    },
  );
  it("keeps unrelated providers and never invents models or exposes unavailable rows", () => {
    const other = {
      provider: "copilot",
      id: "claude-opus-5-6",
      label: "Other",
    };
    expect(
      pickerModelOptions([
        other,
        { ...other, provider: "claude" },
        {
          ...other,
          provider: "claude",
          id: "claude-opus-5-5",
          isSelectable: false,
        },
      ]),
    ).toEqual([other, { ...other, provider: "claude" }]);
    expect(pickerModelOptions(null)).toEqual([]);
  });
  it("compares versions numerically per account and retains saved references", () => {
    const models = [
      "claude-opus-5-9",
      "claude-opus-5-10",
      "claude-opus-6",
      "claude-sonnet-5-10",
      "claude-sonnet-5-9",
      "opus",
      "claude-sonnet-5-5-20261101",
    ].map((id) => ({ provider: "claude", id, label: id }));
    const alias = { ...models[0], provider: "claude-123456abcdef" };
    expect(
      pickerModelOptions([
        ...models,
        alias,
        { ...models[0], id: "claude-opus-7", isSelectable: false },
      ]),
    ).toEqual([models[2], models[3], alias]);
    expect(pickerModelOptions(models.slice(0, 2))).toEqual([models[1]]);
    expect(findModelByReference(models, models[0].id)).toBe(models[0]);
  });
});

describe("Codex picker releases", () => {
  it.each(["codex", "codex-123456abcdef"])(
    "keeps the newest selectable release per Codex family for %s",
    (provider) => {
      const models = [
        "gpt-6.3-astra",
        "gpt-6.2-astra",
        "gpt-6.2-sol",
        "gpt-6.1-terra",
        "gpt-6.1-sol",
        "gpt-6-astra",
        "gpt-6-sol",
        "gpt-6-luna",
        "gpt-5.6-luna",
      ].map((id) => ({ provider, id, label: id }));
      expect(pickerModelOptions(models)).toEqual([models[0], models[2], models[3], models[7]]);
      const terra = { provider, id: "gpt-6.2-terra", label: "Terra" };
      const luna = { provider, id: "gpt-7-luna", label: "Luna" };
      const next = { provider, id: "gpt-6.10-sol", label: "Sol" };
      const other = { ...models[1], provider: "other" };
      expect(
        pickerModelOptions([
          ...models,
          next,
          terra,
          luna,
          { ...luna, id: "gpt-8-luna", isSelectable: false },
          { ...next, id: "gpt-7-astra", isSelectable: false },
          other,
        ]),
      ).toEqual([models[0], next, terra, luna, other]);
      expect(findModelByReference(models, "gpt-5.6-luna")).toBe(models[8]);
    },
  );
});
