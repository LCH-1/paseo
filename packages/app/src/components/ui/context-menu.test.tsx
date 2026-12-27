import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextMenuTrigger } from "./context-menu";

const captured = vi.hoisted(() => ({
  style: undefined as unknown,
  electron: false,
  rightClick: undefined as undefined | ((event: unknown) => void),
  open: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "web" },
  StatusBar: {},
}));

vi.mock("@/constants/platform", () => ({
  getIsElectron: () => captured.electron,
  isNative: false,
  isWeb: true,
}));

vi.mock("@/components/ui/menu", () => ({
  MenuHint: () => null,
  MenuItem: () => null,
  MenuLabel: () => null,
  MenuRoot: () => null,
  MenuSeparator: () => null,
  MenuSurface: () => null,
  useMenuContext: () => ({
    open: false,
    setAnchorRect: vi.fn(),
    setOpen: captured.open,
    triggerRef: undefined,
  }),
}));

vi.mock("@/components/ui/press-highlight", () => ({
  PressHighlight: (props: { style?: unknown; onContextMenu?: (event: unknown) => void }) => {
    captured.style = props.style;
    captured.rightClick = props.onContextMenu;
    return null;
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  captured.electron = false;
  captured.open.mockClear();
});

describe("ContextMenuTrigger", () => {
  it.each([true, false])(
    "handles desktop-only right clicks without a fine pointer in Electron (%s)",
    (electron) => {
      vi.stubGlobal("React", React);
      captured.electron = electron;
      renderToStaticMarkup(<ContextMenuTrigger enabledOnMobile={false} />);
      const preventDefault = vi.fn();
      captured.rightClick?.({ pageX: 10, pageY: 12, preventDefault });
      expect(preventDefault).toHaveBeenCalledTimes(electron ? 1 : 0);
      expect(captured.open.mock.calls).toEqual(electron ? [[true]] : []);
    },
  );

  it("preserves a static trigger style for the native pressable", () => {
    vi.stubGlobal("React", React);
    const rowStyle = [{ borderRadius: 8 }, { backgroundColor: "#111" }];

    renderToStaticMarkup(<ContextMenuTrigger style={rowStyle} />);

    expect(captured.style).toBe(rowStyle);
  });
});
