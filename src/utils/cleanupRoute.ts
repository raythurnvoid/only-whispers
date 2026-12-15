import { isLongDictation } from "./cleanupOutput";

// Which cleanup models a dictation may use. It is fixed at the start, before
// any warm-up, so a dictation never sends text to a model it may not use.
export type CleanupMode = "local-and-luna" | "local-only" | "luna-only" | "none";
export type CleanupRoute = "local" | "luna";

// The local model id the runner serves (localCleanup.js).
export const LOCAL_CLEANUP_MODEL = "Qwen3.5-4B-Q4_K_M.gguf";

export async function resolveCleanupMode(
  settings: { useCleanupModel: boolean; localCleanupOnly: boolean },
  voiceAgentRequested = false
): Promise<CleanupMode> {
  if (!settings.useCleanupModel || voiceAgentRequested) return "none";
  const localReady = !!(await window.electronAPI?.localCleanupReady?.().catch(() => false));
  if (settings.localCleanupOnly) return localReady ? "local-only" : "none";
  // The ChatGPT sign-in is optional: signed out, Luna is never used.
  const status = await window.electronAPI?.chatgptStatus?.().catch(() => null);
  if (!status?.signedIn) return localReady ? "local-only" : "none";
  return localReady ? "local-and-luna" : "luna-only";
}

// Local cleanup takes short dictations; Luna was clearly better from 50 words.
export function cleanupRouteFor(mode: CleanupMode | null, text: string): CleanupRoute | null {
  if (mode === "luna-only") return "luna";
  if (mode === "local-only") return "local";
  if (mode === "local-and-luna") return isLongDictation(text) ? "luna" : "local";
  return null;
}
