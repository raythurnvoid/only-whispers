import { hasTextContent } from "../helpers/textContent";
import { trackRequest } from "../services/ai/requestCancellation";
import { getSettings } from "../stores/settingsStore";
import { writeSpokenEmails } from "./addresses";
import { getAgentName } from "./agentName";
import { applyChineseScript, resolveChineseScriptTarget } from "./chineseScript";
import { isShortDictation } from "./cleanupOutput";
import {
  LOCAL_CLEANUP_MODEL,
  canRetryLocally,
  cleanupRouteFor,
  resolveCleanupMode,
  shouldSkipDictationCleanup,
} from "./cleanupRoute";

// Cleans up a text that is not pasted here: Retry, Upload and phone dictations. The same
// models and fallback as dictation (cleanupRoute.ts). After a failure it gives the best text it has.
// backgroundId: for a phone dictation, which can run next to a normal one. cancelRequest(id) stops it.
export async function cleanSavedText(
  rawText: string,
  onFailed: (error: unknown) => void,
  backgroundId?: string
): Promise<string> {
  const release = backgroundId ? trackRequest(backgroundId) : undefined;
  let text = writeSpokenEmails(rawText);
  try {
    text = await cleanUp(text, onFailed, backgroundId);
  } catch (error) {
    onFailed(error);
  } finally {
    release?.();
  }
  // Deterministic Chinese script pass, mirroring dictation (#975). Runs last so
  // it covers the cleaned text, or the raw transcript when cleanup did not run.
  try {
    const { preferredLanguage, chineseScriptPreference } = getSettings();
    return await applyChineseScript(
      writeSpokenEmails(text),
      resolveChineseScriptTarget(preferredLanguage, chineseScriptPreference, text)
    );
  } catch {
    // Conversion failed — keep the text as transcribed
    return text;
  }
}

async function cleanUp(
  text: string,
  onFailed: (error: unknown) => void,
  backgroundId?: string
): Promise<string> {
  const startedAt = Date.now();
  const [{ default: ReasoningService }, { getEffectiveCleanupModel }, { getCleanupInstructions }] =
    await Promise.all([
      import("../services/ReasoningService"),
      import("../stores/settingsStore"),
      import("../config/prompts"),
    ]);
  const model = getEffectiveCleanupModel();
  const mode = await resolveCleanupMode(false, getCleanupInstructions());
  if (!model || shouldSkipDictationCleanup(model, text, mode, getCleanupInstructions())) {
    return text;
  }
  const route = cleanupRouteFor(mode, text);
  const clean = (local: boolean) =>
    ReasoningService.processText(text, local ? LOCAL_CLEANUP_MODEL : model, getAgentName(), {
      disableThinking: getSettings().cleanupDisableThinking,
      reasoningEffort: getSettings().cleanupReasoningEffort,
      requireCompleteOutput: true,
      cleanupStartedAt: startedAt,
      ...(backgroundId ? { background: true, requestId: backgroundId } : {}),
      ...(local
        ? { provider: "local", giveUpEarly: route === "local" && mode === "local-and-luna" }
        : {}),
    });
  const cleanLocally = () =>
    clean(true).catch((error) => {
      if (!error.cleanedText) throw error;
      onFailed(error);
      return error.cleanedText as string;
    });
  let cleaned = text;
  if (route === "local") {
    cleaned = await cleanLocally().catch((error) => {
      if (mode !== "local-and-luna" || isShortDictation(text)) throw error;
      return clean(false);
    });
  } else if (route === "luna") {
    cleaned = await clean(false).catch(async (error) => {
      if (!(await canRetryLocally(model, text))) throw error;
      return cleanLocally();
    });
  }
  return hasTextContent(cleaned) ? cleaned : text;
}
