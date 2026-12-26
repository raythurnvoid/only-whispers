import { useEffect, useRef, useState } from "react";
import { createPillVisibilityHandoff } from "../utils/pillVisibilityHandoff";
import { SIZE_RANK, resolveMainWindowSizeKey } from "../utils/windowSizeLadder";

// The pill container fades with App.jsx's `transition-opacity duration-150`;
// wait out that fade plus a couple of frames so setBounds can never catch a
// half-visible pill — change together.
const PANEL_RETURN_FADE_MS = 180;

/**
 * Single owner of the main window size: panel > toast > compact pill > base.
 * Grows apply immediately so content never clips; shrinks wait for the
 * content collapse animation to finish. Hide the pill during the native resize.
 */
export function useMainWindowSizeOwner({
  requestMainWindowSize,
  toastCount,
  hideMicPill,
  isCompactPill,
  assistantOpen,
  assistantMounted,
  assistantOpenRef,
  liveTranscriptOpen,
  liveTranscriptMounted,
  liveTranscriptOpenRef,
}) {
  // Hide the pill during the native resize so the old panel never flashes.
  const [panelReturnResizeActive, setPanelReturnResizeActive] = useState(false);
  const panelReturnSuppressedRef = useRef(false);
  const panelReturnHandoffRef = useRef(null);
  useEffect(() => {
    const panelReturnHandoff = createPillVisibilityHandoff({
      onSuppressedChange: (suppressed) => {
        panelReturnSuppressedRef.current = suppressed;
        setPanelReturnResizeActive(suppressed);
      },
    });
    panelReturnHandoffRef.current = panelReturnHandoff;
    return () => {
      panelReturnHandoff.dispose();
      if (panelReturnHandoffRef.current === panelReturnHandoff) {
        panelReturnHandoffRef.current = null;
      }
    };
  }, []);

  const lastSizeKeyRef = useRef(null);
  const panelSizeReservationRef = useRef(false);
  useEffect(() => {
    const panelOwnsWindow =
      assistantOpenRef.current ||
      liveTranscriptOpenRef.current ||
      assistantMounted ||
      liveTranscriptMounted;
    if (panelOwnsWindow) {
      panelSizeReservationRef.current = true;
      if (panelReturnSuppressedRef.current) {
        // A panel reopened during the masked shrink; the pill re-docks inside
        // it and must not stay hidden.
        void panelReturnHandoffRef.current?.releaseAfter(async () => {});
      }
      return undefined;
    }

    const returningFromPanel = panelSizeReservationRef.current;
    panelSizeReservationRef.current = false;
    const target = resolveMainWindowSizeKey({
      panelOpen: false,
      toastCount,
      hideMicPill,
      compactPill: isCompactPill,
    });
    const prev = lastSizeKeyRef.current;
    lastSizeKeyRef.current = target;
    if (target === prev && !returningFromPanel) return undefined;

    if (returningFromPanel) {
      // The panel exit leaves the native window at panel bounds. Suppress the
      // pill through its opacity fade, resize while nothing is visible, and
      // reveal once bounds settle.
      const panelReturnHandoff = panelReturnHandoffRef.current;
      if (!panelReturnHandoff) {
        void requestMainWindowSize(target);
        return undefined;
      }
      panelReturnHandoff.suppress();
      void (async () => {
        await new Promise((resolve) => setTimeout(resolve, PANEL_RETURN_FADE_MS));
        // A panel reopening during the fade re-takes the window; leave its
        // bounds alone and let the ownership branch reveal the pill.
        if (panelSizeReservationRef.current) return;
        await panelReturnHandoff.releaseAfter(async () => {
          // A menu/toast edge can supersede the target while the fade runs.
          // Follow the latest target before revealing.
          let settledTarget = lastSizeKeyRef.current;
          await requestMainWindowSize(settledTarget);
          while (lastSizeKeyRef.current !== settledTarget) {
            settledTarget = lastSizeKeyRef.current;
            await requestMainWindowSize(settledTarget);
          }
        });
      })();
      return undefined;
    }
    // The warning already faded. Restore the pill's own anchor before it can reappear.
    if (!prev || prev === "MIC_WARNING" || SIZE_RANK[target] >= SIZE_RANK[prev]) {
      void requestMainWindowSize(target);
      return undefined;
    }
    const timeout = setTimeout(() => void requestMainWindowSize(target), 340);
    return () => clearTimeout(timeout);
  }, [
    assistantOpen,
    assistantMounted,
    assistantOpenRef,
    liveTranscriptOpen,
    liveTranscriptMounted,
    liveTranscriptOpenRef,
    toastCount,
    hideMicPill,
    isCompactPill,
    requestMainWindowSize,
  ]);

  return { panelReturnResizeActive };
}
