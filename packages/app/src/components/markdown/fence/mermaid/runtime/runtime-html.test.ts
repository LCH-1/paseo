/**
 * @vitest-environment jsdom
 */
import { createElement } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MermaidIframeRuntime } from "../iframe-runtime.web";
import { mermaidRuntimeHtml } from "./html.gen";
import { loadMermaidRuntimeHtml } from "./load-html";

vi.mock("./load-html", () => ({ loadMermaidRuntimeHtml: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const request = { revision: 1, source: "flowchart TD\nA --> B", colorScheme: "dark" as const };

describe("Mermaid runtime document", () => {
  it("ships a closed network policy", () => {
    expect(mermaidRuntimeHtml).toContain("default-src 'none'");
    expect(mermaidRuntimeHtml).toContain("connect-src 'none'");
    expect(mermaidRuntimeHtml).toContain("img-src data: blob:");
    expect(mermaidRuntimeHtml).toContain("font-src 'none'");
    expect(mermaidRuntimeHtml).toContain("frame-src 'none'");
  });

  it("loads the document on a render request and retains the sandbox after rendering", async () => {
    const props = { onRendered: vi.fn(), onRenderFailed: vi.fn() };
    vi.mocked(loadMermaidRuntimeHtml).mockResolvedValue("<html></html>");
    const view = render(createElement(MermaidIframeRuntime, { ...props, request: null }));
    expect(loadMermaidRuntimeHtml).not.toHaveBeenCalled();
    expect(view.container.querySelector("iframe")).toBeNull();

    await act(async () => {
      view.rerender(createElement(MermaidIframeRuntime, { ...props, request }));
    });
    const frame = view.container.querySelector("iframe");
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame?.srcdoc).toBe("<html></html>");
    view.rerender(createElement(MermaidIframeRuntime, { ...props, request: null }));
    expect(view.container.querySelector("iframe")).toBe(frame);
    expect(loadMermaidRuntimeHtml).toHaveBeenCalledTimes(1);
  });

  it("reports a chunk load failure so the original source stays visible", async () => {
    const onRenderFailed = vi.fn();
    vi.mocked(loadMermaidRuntimeHtml).mockRejectedValue(new Error("offline"));
    const view = render(
      createElement(MermaidIframeRuntime, { request, onRendered: vi.fn(), onRenderFailed }),
    );
    await act(async () => {});
    expect(onRenderFailed).toHaveBeenCalledWith(request.revision);
    expect(view.container.querySelector("iframe")).toBeNull();
  });

  it("ignores a stale chunk rejection after the diagram unmounts", async () => {
    const onRenderFailed = vi.fn();
    let rejectLoad!: (error: Error) => void;
    vi.mocked(loadMermaidRuntimeHtml).mockReturnValue(
      new Promise((_, reject) => {
        rejectLoad = reject;
      }),
    );
    const view = render(
      createElement(MermaidIframeRuntime, { request, onRendered: vi.fn(), onRenderFailed }),
    );
    view.unmount();
    await act(async () => {
      rejectLoad(new Error("offline"));
    });
    expect(onRenderFailed).not.toHaveBeenCalled();
  });
});
