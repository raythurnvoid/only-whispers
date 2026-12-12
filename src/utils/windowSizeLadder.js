// Single owner of the pill window's size priority: panel > toast > compact
// listening pill > base. The assistant panel must never be collapsed by a toast
// dismissing underneath it — higher states always win.
export const SIZE_RANK = {
  BASE: 0,
  RECORDING: 1,
  WITH_TOAST: 2,
  ASSISTANT: 3,
};

export function resolveMainWindowSizeKey({ panelOpen, toastCount, compactPill }) {
  if (panelOpen) return "ASSISTANT";
  if (toastCount > 0) return "WITH_TOAST";
  if (compactPill) return "RECORDING";
  return "BASE";
}
