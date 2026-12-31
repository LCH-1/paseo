import { expect, it } from "vitest";
import {
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
  ServerInfoStatusPayloadSchema,
} from "./messages.js";

it("keeps the timeline summary capability optional and the result independent of timeline delivery", () => {
  const status = { status: "server_info", serverId: "server" };
  expect(
    ServerInfoStatusPayloadSchema.parse(status).features?.agentTimelineSummary,
  ).toBeUndefined();
  const features = { agentTimelineSummary: true };
  expect(
    ServerInfoStatusPayloadSchema.parse({ ...status, features }).features?.agentTimelineSummary,
  ).toBe(true);
  const request = { type: "agent.timeline.summary.request", agentId: "agent", requestId: "id" };
  expect(SessionInboundMessageSchema.parse(request)).toEqual(request);
  const summary = {
    lastRequestAt: 12,
    lastResponseAt: 42,
    previewAt: 42,
    preview: "완료",
    completedAt: 42,
    lastUserAt: 12,
  };
  const response = {
    type: "agent.timeline.summary.response",
    payload: { agentId: "agent", requestId: "id", summary, error: null },
  };
  expect(SessionOutboundMessageSchema.parse(response)).toEqual(response);
  expect(
    SessionOutboundMessageSchema.safeParse({
      ...response,
      payload: { ...response.payload, summary: { ...summary, preview: "x".repeat(241) } },
    }).success,
  ).toBe(false);
  expect(
    SessionOutboundMessageSchema.safeParse({
      ...response,
      payload: { ...response.payload, summary: null, error: "unknown agent" },
    }).success,
  ).toBe(true);
});
