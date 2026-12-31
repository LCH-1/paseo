import { describe, expect, test } from "vitest";

import { resolveRewindMenuItems } from "./use-rewind-capabilities";

describe("resolveRewindMenuItems", () => {
  test.each([false, true])(
    "hides file-only providers (file support: %s)",
    (supportsRewindFiles) => {
      expect(
        resolveRewindMenuItems({
          supportsRewindConversation: false,
          supportsRewindFiles,
          supportsRewindBoth: false,
        }),
      ).toEqual([]);
      expect(resolveRewindMenuItems(null)).toEqual([]);
    },
  );

  test.each([
    [true, true],
    [true, false],
    [false, false],
  ])(
    "one action rewinds both even without separate actions (%s, %s)",
    (supportsRewindConversation, supportsRewindFiles) => {
      expect(
        resolveRewindMenuItems(
          { supportsRewindConversation, supportsRewindFiles, supportsRewindBoth: true },
          { conversation: "대화 되감기" },
        ),
      ).toEqual([{ mode: "both", label: "대화 되감기", testID: "rewind-menu-conversation" }]);
    },
  );

  test.each([false, true])(
    "does not synthesize a file operation without joint support (%s)",
    (supportsRewindFiles) => {
      expect(
        resolveRewindMenuItems({
          supportsRewindConversation: true,
          supportsRewindFiles,
          supportsRewindBoth: false,
        }),
      ).toEqual([
        { mode: "conversation", label: "Rewind conversation", testID: "rewind-menu-conversation" },
      ]);
    },
  );
});
