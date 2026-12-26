import { useLayoutEffect, useRef, type RefObject } from "react";

interface LinuxPillInteractivityOptions {
  pillRef: RefObject<HTMLElement | null>;
  captureWindow: boolean;
  pillInteractive: boolean;
  hideMicPill: boolean;
}

// Native input shaping leaves hover delivery to the compositor, including
// when the pointer crosses between XWayland and native Wayland applications.
// Windows uses the same samples: main turns click-through on and off by
// whether the cursor is over the pill or a toast card.
export function useLinuxPillInteractivity({
  pillRef,
  captureWindow,
  pillInteractive,
  hideMicPill,
}: LinuxPillInteractivityOptions): void {
  const nativeVisibleRef = useRef(true);
  useLayoutEffect(() => {
    const api = window.electronAPI;
    const platform = api?.getPlatform?.();
    if (platform !== "linux" && platform !== "win32") {
      if (platform !== "darwin" || !hideMicPill) return;
      // Outside a warning macOS uses hover and does not listen for show events.
      nativeVisibleRef.current = true;
    }
    let disposed = false;
    let generation = 0;
    let pending = false;
    let timer: ReturnType<typeof setInterval> | undefined;

    const stop = (): void => {
      generation += 1;
      clearInterval(timer);
      timer = undefined;
    };
    const applyRegion = async (
      region: Parameters<typeof api.setMainWindowInputRegion>[0]
    ): Promise<void> => {
      const requestGeneration = generation;
      try {
        const visible = await api.setMainWindowInputRegion(region);
        if (disposed || requestGeneration !== generation) return;
        if (!visible) {
          nativeVisibleRef.current = false;
          stop();
        }
      } catch {
        // The native writer restores full input when shaping is unavailable.
        // A failure from an older effect must not stop its replacement.
        if (!disposed && requestGeneration === generation) stop();
      }
    };
    const sample = async (): Promise<void> => {
      if (disposed || pending || !nativeVisibleRef.current || document.hidden) return;
      pending = true;
      try {
        let target: Element | null = pillInteractive ? pillRef.current : null;
        if (platform === "linux" && hideMicPill) {
          // Linux shapes one rectangle. The cards touch and their parent fits the stack.
          const cards = document.querySelectorAll("[data-toast-input-region]");
          target = cards.length > 1 ? cards[0].parentElement : cards[0];
        }
        const rect = target?.getBoundingClientRect();
        const toastRects =
          platform !== "linux"
            ? Array.from(document.querySelectorAll("[data-toast-input-region]"), (card) => {
                const { x, y, width, height } = card.getBoundingClientRect();
                return { x, y, width, height };
              })
            : undefined;
        await applyRegion({
          x: rect?.x ?? 0,
          y: rect?.y ?? 0,
          width: rect?.width ?? 0,
          height: rect?.height ?? 0,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          toastRects,
        });
      } finally {
        pending = false;
      }
    };
    const start = (): void => {
      stop();
      if (!nativeVisibleRef.current) return;
      if (captureWindow) {
        // Full input joins the same native FIFO immediately, even while an
        // older narrow-region update is still awaiting acknowledgement.
        void applyRegion(null);
        return;
      }
      // Reapply even unchanged geometry: native resizes can reset input shape.
      timer = setInterval(() => void sample(), 50);
      void sample();
    };
    const unsubscribe = api.onMainWindowVisibilityChanged((visible) => {
      nativeVisibleRef.current = visible;
      if (visible) start();
      else stop();
    });
    start();
    return () => {
      disposed = true;
      stop();
      unsubscribe();
      // The native writer orders this after any pending narrow-region update.
      void api.setMainWindowInputRegion(null).catch(() => {});
    };
  }, [captureWindow, pillInteractive, pillRef, hideMicPill]);
}
