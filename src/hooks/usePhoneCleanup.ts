import { useEffect } from "react";
import { cancelRequest } from "../services/ai/requestCancellation";
import { cleanSavedText } from "../utils/cleanSavedText";
import logger from "../utils/logger";

// Cleans up phone dictations for the main process (phoneDictation.js). It runs in the pill window,
// which is always there, and shows nothing.
export function usePhoneCleanup() {
  useEffect(() => {
    const stopClean = window.electronAPI?.onPhoneTextToClean?.(async (id, text) => {
      const cleaned = await cleanSavedText(
        text,
        (error) => logger.warn("Phone cleanup failed", { code: (error as { code?: string }).code }),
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
