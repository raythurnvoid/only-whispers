// Logging must never hold up a recording or a paste, even during shutdown.
export function logTiming(method, entry) {
  try {
    window.electronAPI?.[method]?.(entry)?.catch?.(() => {});
  } catch {
    // The window can close before the IPC send.
  }
}

export function logProgress(recordingId, stage) {
  if (recordingId) logTiming("logDictationProgress", { recordingId, stage, atEpochMs: Date.now() });
}

export function logDelivery(timing, delivery, details) {
  if (!timing?.recordingId) return;
  const { recordingId, rawMs, stopRequestedAt } = timing;
  logTiming("logDictationTiming", {
    recordingId,
    delivery,
    rawMs,
    ...details,
    ...(stopRequestedAt != null && {
      stopEpochMs: Math.round(performance.timeOrigin + stopRequestedAt),
      stopToDeliveryMs: Math.round(performance.now() - stopRequestedAt),
    }),
  });
}
