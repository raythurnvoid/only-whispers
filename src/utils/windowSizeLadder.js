// Single owner of the pill window's size priority: panel > toast > compact
// listening pill > base. The assistant panel must never be collapsed by a toast
// dismissing underneath it — higher states always win.
export const SIZE_RANK = {
  BASE: 0,
  RECORDING: 1,
  MIC_WARNING: 2,
  MIC_WARNING_STACK: 2,
  WITH_TOAST: 2,
  ASSISTANT: 3,
};

export function resolveMainWindowSizeKey({ panelOpen, toastCount, hideMicPill, compactPill }) {
  if (panelOpen) return "ASSISTANT";
  if (hideMicPill) return toastCount > 1 ? "MIC_WARNING_STACK" : "MIC_WARNING";
  if (toastCount > 0) return "WITH_TOAST";
  if (compactPill) return "RECORDING";
  return "BASE";
}
