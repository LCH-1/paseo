import { expect, it } from "vitest";
import {
  messagePreview,
  projectTimelineSummary,
  TimelineSummaryBuilder,
} from "./timeline-summary.js";

it("normalizes whitespace across chunks without reading the rest of the body", () => {
  const text = "  \u00A0 처음\n한글\t\t \uFEFF\n 끝 \n  " + "🙂".repeat(170);
  for (const input of [
    text,
    text.slice(0, 16),
    "  ",
    "a".repeat(239) + "  끝",
    "a".repeat(238) + "🙂\n \t",
  ]) {
    const expected = input.replace(/\s+/g, " ").trim().slice(0, 240);
    for (const n of [1, 2, 7, 100]) {
      function* chunks() {
        for (let i = 0; i < input.length; i += n) yield input.slice(i, i + n);
        if (expected.length === 240) throw new Error("read past preview");
      }
      expect(messagePreview(chunks())).toBe(expected);
    }
  }
});

it("retains request sort order and hides completion for a new or running request", () => {
  const time = Date.parse("2026-12-19T01:23:45Z");
  const view = new TimelineSummaryBuilder();
  view.message("user_message", new Date(time).toISOString(), () => {
    throw new Error("unneeded text");
  });
  view.message("assistant_message", new Date(time + 1000).toISOString(), () => "안녕하세요");
  const summary = view.finish(time + 1200);
  const idle = { lastUserMessageAt: new Date(time).toISOString(), status: "idle" };
  expect(projectTimelineSummary(summary, idle)).toMatchObject({
    lastUserAt: time,
    completedAt: time + 1200,
    preview: "안녕하세요",
  });
  expect(projectTimelineSummary(summary, { ...idle, status: "running" }).completedAt).toBeNull();
  expect(
    projectTimelineSummary(summary, { ...idle, activeTurn: { id: "turn" } }).completedAt,
  ).toBeNull();
  const later = new Date(time + 1300).toISOString();
  expect(projectTimelineSummary(summary, { ...idle, lastUserMessageAt: later })).toMatchObject({
    completedAt: null,
    lastRequestAt: time + 1300,
    lastResponseAt: time + 1000,
  });
  expect(projectTimelineSummary(null, idle)).toMatchObject({
    completedAt: null,
    lastRequestAt: time,
    lastResponseAt: null,
    preview: "",
  });
});
