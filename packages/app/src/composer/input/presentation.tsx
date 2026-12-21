import { useCallback, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { View, type ViewProps } from "react-native";
import Maximize2 from "lucide-react-native/icons/maximize-2";
import Minimize2 from "lucide-react-native/icons/minimize-2";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { ComposerFullscreenBody, ComposerFullscreenFooter } from "@/composer/dock";
import { useComposerKeyboardScope } from "@/composer/keyboard-scope";
import { isWeb } from "@/constants/platform";
import {
  iconSizeFor,
  TOOLBAR_CONTROL_HEIGHT,
  TOOLBAR_CONTROL_SIZES,
  type ControlSizing,
} from "@/components/ui/control-geometry";
import { StyleSheet } from "react-native-unistyles";
import { useComposerFullscreenExit } from "./fullscreen-exit";
import { resolveGlyphRailOffset } from "./state";

interface ResizeControl {
  min: number;
  max: number;
  height: number;
  readHeight: () => number;
  resize: (height: number | undefined) => void;
}

function ComposerGrip({ control }: { control: ResizeControl }) {
  const { t } = useTranslation();
  const label = t("composer.input.resize");
  const drag = useRef<{ id: number; y: number; height: number; moved?: boolean } | null>(null);
  const [active, setActive] = useState(false);
  const handlers = useMemo<React.HTMLAttributes<HTMLDivElement>>(
    () => ({
      style: {
        position: "absolute",
        top: -5,
        left: "50%",
        transform: "translateX(-50%)",
        width: 84,
        height: 22,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        cursor: "ns-resize",
        touchAction: "none",
        userSelect: "none",
        borderRadius: 8,
      },
      onPointerEnter: () => setActive(true),
      onPointerLeave: () => {
        if (!drag.current) setActive(false);
      },
      onPointerDown: (event) => {
        if (!event.isPrimary || event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, y: event.clientY, height: control.readHeight() };
      },
      onPointerMove: (event) => {
        const start = drag.current;
        if (!start || event.pointerId !== start.id) return;
        const dy = start.y - event.clientY;
        if (!start.moved && Math.abs(dy) < 3) return;
        start.moved = true;
        control.resize(start.height + dy);
      },
      onLostPointerCapture: () => {
        drag.current = null;
        setActive(false);
      },
      onDoubleClick: (event) => {
        event.preventDefault();
        event.stopPropagation();
        control.resize(undefined);
      },
      onKeyDown: (event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        switch (event.key) {
          case "ArrowUp":
            control.resize(control.readHeight() + 24);
            break;
          case "ArrowDown":
            control.resize(control.readHeight() - 24);
            break;
          case "Home":
            control.resize(control.min);
            break;
          case "End":
            control.resize(control.max);
            break;
          case "Enter":
            control.resize(undefined);
            break;
          default:
            return;
        }
        event.preventDefault();
        event.stopPropagation();
      },
    }),
    [control],
  );
  return (
    <div
      data-testid="composer-resize"
      role="separator"
      aria-orientation="horizontal"
      aria-label={label}
      title={label}
      aria-valuemin={control.min}
      aria-valuemax={control.max}
      aria-valuenow={control.height}
      tabIndex={0}
      {...handlers}
    >
      <View pointerEvents="none" style={[styles.grip, { opacity: active ? 0.95 : 0.48 }]} />
    </div>
  );
}

function keepEditorFocused(event: import("react-native").PointerEvent) {
  if (isWeb) event.preventDefault();
}

/**
 * One tree for both layout modes. The editing surface keeps its position so the
 * mounted editor, its native buffer, selection, and focus survive every toggle;
 * only the chrome around it changes. Fullscreen keeps the exit glyph on the text
 * rail and Send at the bottom right; a send error sits
 * in the same footer as Send.
 */
export function ComposerInputPresentation({
  fullscreen,
  controlSizing,
  surface,
  toolbar,
  send,
  error,
  onExit,
  inputWrapperRef,
  inputWrapperStyle,
  inputPointerEvents,
  resizeControl,
  attachmentSlot,
  showFullscreenButton,
  onEnter,
  overlay,
}: {
  fullscreen: boolean;
  /** The sizing the toolbar's stylesheet resolves to; see `resolveControlSizing`. */
  controlSizing: ControlSizing;
  surface: ReactNode;
  toolbar: ReactNode;
  send: ReactNode;
  error: ReactNode;
  onExit: () => void;
  inputWrapperRef: Ref<View>;
  inputWrapperStyle: ViewProps["style"];
  inputPointerEvents: ViewProps["pointerEvents"];
  resizeControl?: ResizeControl;
  attachmentSlot: ReactNode;
  showFullscreenButton: boolean;
  onEnter: () => void;
  overlay: ReactNode;
}) {
  const { t } = useTranslation();
  // A retained tab keeps its fullscreen editor mounted while hidden; the global exit
  // action (Escape, hardware back) belongs only to the pane the user is in.
  const { isActiveComposer } = useComposerKeyboardScope();
  const exitScopeRef = useComposerFullscreenExit(fullscreen && isActiveComposer, onExit);
  const glyphSize = iconSizeFor("md")[controlSizing];
  const railOffset = resolveGlyphRailOffset({
    controlSize: TOOLBAR_CONTROL_SIZES[controlSizing],
    glyphIconSize: glyphSize,
  });
  const maximizeIcon = useCallback(
    (color: string) => <Maximize2 color={color} size={glyphSize} />,
    [glyphSize],
  );
  const minimizeIcon = useCallback(
    (color: string) => <Minimize2 color={color} size={glyphSize} />,
    [glyphSize],
  );
  // Fullscreen controls share the text rail; the toolbar disc owns its separate corner inset.
  const enterStyle = useMemo(() => [styles.enterButton, { right: railOffset }], [railOffset]);
  const exitStyle = useMemo(() => [styles.iconButton, { marginRight: railOffset }], [railOffset]);
  return (
    <View
      ref={exitScopeRef}
      style={fullscreen ? styles.fullscreen : styles.inline}
      testID={fullscreen ? "composer-fullscreen" : undefined}
    >
      {fullscreen ? (
        <View style={styles.exitRow}>
          <Button
            variant="ghost"
            size="sm"
            accessibilityLabel={t("composer.input.exitFullscreen")}
            onPointerDown={keepEditorFocused}
            onPress={onExit}
            style={exitStyle}
            leftIcon={minimizeIcon}
            hitSlop={8}
          >
            {null}
          </Button>
        </View>
      ) : null}
      <ComposerFullscreenBody fullscreen={fullscreen}>
        <View
          ref={inputWrapperRef}
          // Keeps the editor's native parent across the toggle; see message-input-root.
          collapsable={false}
          style={fullscreen ? styles.fullscreenInputWrapper : inputWrapperStyle}
          pointerEvents={inputPointerEvents}
        >
          {fullscreen ? null : attachmentSlot}
          <View style={fullscreen ? styles.fullscreenTextSurface : styles.inlineTextSurface}>
            {surface}
            {showFullscreenButton && !fullscreen ? (
              <Button
                variant="ghost"
                size="sm"
                accessibilityLabel={t("composer.input.fullscreen")}
                leftIcon={maximizeIcon}
                onPointerDown={keepEditorFocused}
                onPress={onEnter}
                style={enterStyle}
                hitSlop={8}
              >
                {null}
              </Button>
            ) : null}
          </View>
          {/* Keep the agent controls mounted for composer commands in fullscreen. */}
          {toolbar}
          {!fullscreen && inputPointerEvents !== "none" && resizeControl ? (
            <ComposerGrip control={resizeControl} />
          ) : null}
        </View>
      </ComposerFullscreenBody>
      {fullscreen ? (
        <ComposerFullscreenFooter style={styles.footer}>
          {error}
          <View style={styles.sendRow}>{send}</View>
        </ComposerFullscreenFooter>
      ) : null}
      {overlay}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  grip: { width: 36, height: 4, borderRadius: 4, backgroundColor: theme.colors.foregroundMuted },
  inline: { flexShrink: 1, position: "relative" },
  inlineTextSurface: { flexShrink: 1, position: "relative" },
  iconButton: {
    width: TOOLBAR_CONTROL_HEIGHT,
    height: TOOLBAR_CONTROL_HEIGHT,
    padding: 0,
    borderWidth: 0,
    borderRadius: theme.borderRadius.full,
  },
  enterButton: {
    position: "absolute",
    top: 0,
    width: TOOLBAR_CONTROL_HEIGHT,
    height: TOOLBAR_CONTROL_HEIGHT,
    padding: 0,
    borderWidth: 0,
    borderRadius: theme.borderRadius.full,
  },
  fullscreen: {
    flex: 1,
    backgroundColor: theme.colors.surface1,
    padding: theme.spacing[4],
    gap: theme.spacing[3],
  },
  fullscreenInputWrapper: { flex: 1, minHeight: 0 },
  fullscreenTextSurface: { flex: 1, minHeight: 0 },
  exitRow: { alignItems: "flex-end", flexShrink: 0 },
  // The send error rides the keyboard with Send; below the body it would sit behind it.
  footer: { flexShrink: 0, gap: theme.spacing[3] },
  sendRow: { alignItems: "flex-end" },
}));
