import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import ChatGPTSignIn from "./ChatGPTSignIn";
import { cn } from "./lib/utils";
import LocalCleanupSettings from "./settings/LocalCleanupSettings";
import LocalSpeechModel from "./settings/LocalSpeechModel";
import MistralKeyRow from "./settings/MistralKeyRow";
import ModelSection from "./settings/ModelSection";
import { blurBehindOverlays } from "./ui/overlayBlur";
import type { SetupNeeds } from "../hooks/useSetupNeeds";

/**
 * Over the control panel while Speech or Cleanup is missing. It has no close
 * button, and Esc or a click outside does nothing. It goes away by itself.
 */
export default function SetupWindow({ needs }: { needs: SetupNeeds }) {
  const { t } = useTranslation();

  // The app downloads Speech at launch. Its files can also go away later.
  useEffect(() => {
    if (needs.speech) void window.electronAPI.downloadLocalModel().catch(() => {});
  }, [needs.speech]);

  return (
    <DialogPrimitive.Root open={needs.speech || needs.cleanup}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          className={cn("fixed inset-0 z-50 bg-black/60", blurBehindOverlays && "backdrop-blur-sm")}
        />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          // Radix would focus the first button or link.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement).focus();
          }}
          // In a small window it stays below the program's own window buttons.
          className="pz-window fixed top-1/2 left-1/2 z-50 max-h-[calc(100vh-5.5rem)] w-[min(540px,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 space-y-5 overflow-y-auto rounded-(--radius-shell) border border-border px-6 pt-5.5 pb-6 shadow-[0_24px_60px_-12px_#000a] outline-none"
        >
          <DialogPrimitive.Title className="mb-4 text-center text-lg text-foreground">
            {t("setupWindow.title")}
          </DialogPrimitive.Title>
          {needs.speech && (
            <ModelSection title={t("localSpeech.title")}>
              <LocalSpeechModel inSetupWindow />
              <MistralKeyRow inSetupWindow />
            </ModelSection>
          )}
          {needs.cleanup && (
            <ModelSection title={t("localCleanup.title")}>
              <LocalCleanupSettings inSetupWindow />
              <ChatGPTSignIn />
            </ModelSection>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
