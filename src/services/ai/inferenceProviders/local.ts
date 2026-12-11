import type { InferenceProvider } from "./types";
import { wrapCleanupTranscript } from "../../../config/prompts";
import { applySpokenFormatting } from "../../../utils/spokenFormatting";
import { localCleanupRejection } from "../../../utils/localCleanupGuard";
import logger from "../../../utils/logger";

const failure = (message: string, code: string) =>
  Object.assign(new Error(message), {
    code,
    messageKey: "hooks.audioRecording.errorDescriptions.localCleanupFailed",
  });

// Cleanup on the local runner (Settings → AI Models → Local cleanup).
export const localProvider: InferenceProvider = {
  id: "local",
  async call({ text, agentName, config, ctx }) {
    const input = applySpokenFormatting(text);
    const result = await window.electronAPI?.localCleanupRequest?.(
      ctx.getSystemPrompt(agentName, config.toneStyle),
      wrapCleanupTranscript(input)
    );
    if (!result?.success || !result.text) {
      throw failure(result?.error || "Local cleanup is not available.", "LOCAL_CLEANUP_FAILED");
    }
    // A small model can answer the dictation or change its meaning.
    const reason = localCleanupRejection(input, result.text);
    if (reason) {
      logger.logReasoning("CLEANUP_OUTPUT_REJECTED", { reason, provider: "local" });
      throw failure(`Local cleanup output rejected: ${reason}`, "LOCAL_CLEANUP_REJECTED");
    }
    return result.text;
  },
};
