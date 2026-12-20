import { useEffect, useRef } from "react";
import type { TFunction } from "i18next";
import type { ToastContextType } from "../components/ui/useToast";

/**
 * A downloaded update installs on quit anyway; this toast lets the user restart now.
 * One toast at a time: a newer download replaces the card. It shows no version,
 * so it can never name an older one.
 */
export function useUpdateReadyToast({
  toast,
  dismiss,
  t,
}: {
  toast: ToastContextType["toast"];
  dismiss: ToastContextType["dismiss"];
  t: TFunction;
}): void {
  const updateToastId = useRef<string | null>(null);
  useEffect(() => {
    const showUpdateReady = () => {
      if (updateToastId.current) dismiss(updateToastId.current);
      updateToastId.current = toast({
        title: t("controlPanel.update.readyTitle"),
        description: t("controlPanel.update.readyDescription"),
        duration: 0,
        onClose: () => {
          updateToastId.current = null;
        },
        actions: [
          {
            label: t("controlPanel.update.installButton"),
            onClick: () => {
              window.electronAPI?.installUpdate?.();
            },
          },
        ],
      });
    };
    window.electronAPI?.getDownloadedUpdate?.().then((version) => {
      if (version) showUpdateReady();
    });
    const cleanup = window.electronAPI?.onUpdateDownloaded?.(showUpdateReady);
    return () => cleanup?.();
  }, [toast, dismiss, t]);
}
