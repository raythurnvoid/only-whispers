import { useEffect, useRef } from "react";
import type { TFunction } from "i18next";
import type { ToastContextType, ToastProps } from "../components/ui/useToast";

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
  const installing = useRef(false);
  const newerShown = useRef(false);
  useEffect(() => {
    const hide = () => {
      if (updateToastId.current) dismiss(updateToastId.current);
      updateToastId.current = null;
    };
    const show = (props: ToastProps) => {
      hide();
      const id = toast({
        duration: 0,
        onClose: () => {
          if (updateToastId.current === id) updateToastId.current = null;
        },
        ...props,
      });
      updateToastId.current = id;
    };
    const install = async () => {
      // A fast second press reaches the closing card.
      if (installing.current) return;
      installing.current = true;
      newerShown.current = false;
      show({ title: t("controlPanel.update.restarting") });
      const started = await window.electronAPI?.installUpdate?.().catch(() => false);
      installing.current = false;
      if (started) return;
      show({
        title: t("controlPanel.update.downloadError"),
        variant: "destructive",
        actions: [{ label: t("common.retry"), onClick: install }],
      });
    };
    const showUpdateReady = () => {
      if (installing.current) {
        show({ title: t("controlPanel.update.restarting") });
        return;
      }
      show({
        title: t("controlPanel.update.readyTitle"),
        description: t("controlPanel.update.readyDescription"),
        actions: [{ label: t("controlPanel.update.installButton"), onClick: install }],
      });
    };
    window.electronAPI?.getDownloadedUpdate?.().then((version) => {
      if (version) showUpdateReady();
    });
    const cleanups = [
      window.electronAPI?.onUpdateDownloaded?.(showUpdateReady),
      // A newer release is on its way, so the ready one is no longer the latest.
      window.electronAPI?.onUpdateProgress?.((progress) => {
        if (progress.status !== "downloading") return;
        if (!installing.current) {
          hide();
        } else if (!newerShown.current) {
          newerShown.current = true;
          show({
            title: t("controlPanel.update.newerTitle"),
            description: t("controlPanel.update.newerDescription"),
          });
        }
      }),
    ];
    return () => cleanups.forEach((cleanup) => cleanup?.());
  }, [toast, dismiss, t]);
}
