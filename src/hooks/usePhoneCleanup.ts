import { useEffect } from "react";
import { cancelRequest, isRequestCancelled } from "../services/ai/requestCancellation";
import { cleanSavedText } from "../utils/cleanSavedText";
import logger from "../utils/logger";

// The pill cleans up phone dictations and saved audio for main.
export function usePhoneCleanup() {
  useEffect(() => {
    const stopClean = window.electronAPI?.onPhoneTextToClean?.(async (id, text) => {
      let failed = false;
      let cleanupMessageKey: string | undefined;
      const cleaned = await cleanSavedText(
        text,
        (error) => {
          // A normal dictation or a Cancel on the phone stopped it.
          if (isRequestCancelled(id)) return;
          failed = true;
          const key = (error as { messageKey?: string })?.messageKey;
          if (
            key === "hooks.audioRecording.errorDescriptions.localCleanupFailed" ||
            key === "hooks.audioRecording.errorDescriptions.instructionsFailed" ||
            key === "hooks.audioRecording.errorDescriptions.cleanupChangedText"
          ) {
            cleanupMessageKey = key;
          }
          logger.warn("Cleanup failed", { error: "cleanup_failed" }, "phone");
        },
        id
      );
      window.electronAPI.phoneTextCleaned(id, cleaned, failed, cleanupMessageKey);
    });
    const stopCancel = window.electronAPI?.onPhoneTextCancelled?.(cancelRequest);
    return () => {
      stopClean?.();
      stopCancel?.();
    };
  }, []);
}
