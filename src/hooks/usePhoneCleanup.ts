import { useEffect } from "react";
import { cancelRequest, isRequestCancelled } from "../services/ai/requestCancellation";
import { cleanSavedText } from "../utils/cleanSavedText";
import logger from "../utils/logger";

// Cleans up phone dictations for the main process (phoneDictation.js). It runs in the pill window,
// which is always there, and shows nothing.
export function usePhoneCleanup() {
  useEffect(() => {
    const stopClean = window.electronAPI?.onPhoneTextToClean?.(async (id, text) => {
      const cleaned = await cleanSavedText(
        text,
        (error) => {
          // A normal dictation or a Cancel on the phone stopped it.
          if (isRequestCancelled(id)) return;
          logger.warn("Phone cleanup failed", { error: (error as Error).message }, "phone");
        },
        id
      );
      window.electronAPI.phoneTextCleaned(id, cleaned);
    });
    const stopCancel = window.electronAPI?.onPhoneTextCancelled?.(cancelRequest);
    return () => {
      stopClean?.();
      stopCancel?.();
    };
  }, []);
}
