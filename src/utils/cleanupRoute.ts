import { isLongDictation, isShortDictation } from "./cleanupOutput";

// The starting route fixes whether the dictation may go online.
// After a Luna failure, local availability is checked again.
export type CleanupMode = "local-and-luna" | "local-only" | "luna-only" | "none";
export type CleanupRoute = "local" | "luna";

// Only a name for the checks and logs. The runner picks the file (localCleanup.js).
export const LOCAL_CLEANUP_MODEL = "local-cleanup";

export async function resolveCleanupMode(
  voiceAgentRequested = false,
  instructions = ""
): Promise<CleanupMode> {
  if (voiceAgentRequested) return "none";
  const localReady = (await window.electronAPI?.localCleanupReady?.().catch(() => false)) ?? false;
  // The ChatGPT sign-in is optional: signed out, Luna is never used.
  const status = await window.electronAPI?.chatgptStatus?.().catch(() => null);
  return cleanupModeFor(localReady, !!status?.signedIn, instructions);
}

// The status line of the local model in Settings also uses this.
export function cleanupModeFor(
  localReady: boolean | "slow",
  signedIn: boolean,
  instructions: string
): CleanupMode {
  if (localReady === "slow") return signedIn ? "luna-only" : "local-only";
  if (!signedIn) return localReady ? "local-only" : "none";
  // Qwen missed rules when the saved instructions had several (FINDINGS, 2026-12-22).
  return localReady && !instructions ? "local-and-luna" : "luna-only";
}

// Parakeet can write English in Cyrillic or Greek. Luna recovered words Qwen missed.
const otherScript = /(?=\p{L})[\p{Script=Cyrillic}\p{Script=Greek}]/u;

// Luna may have taken long enough for a local runner to start or stop.
export async function canRetryLocally(model: string, text: string) {
  if (model !== "gpt-6-luna" || isShortDictation(text, 3) || otherScript.test(text)) return false;
  return !!(await window.electronAPI?.localCleanupReady?.().catch(() => false));
}

export function shouldSkipDictationCleanup(
  model: string,
  text: string,
  mode: CleanupMode | null,
  instructions = ""
) {
  // Saved instructions also apply to short dictations.
  if (model !== "gpt-6-luna" || instructions) return false;
  if ((mode === "local-and-luna" || mode === "luna-only") && otherScript.test(text)) return false;
  return isShortDictation(text, mode === "local-only" || mode === "local-and-luna" ? 3 : 5);
}

export function cleanupRouteFor(mode: CleanupMode | null, text: string): CleanupRoute | null {
  if (mode === "luna-only") return "luna";
  if (mode === "local-only") return "local";
  if (mode === "local-and-luna") {
    return isLongDictation(text) || otherScript.test(text) ? "luna" : "local";
  }
  return null;
}
