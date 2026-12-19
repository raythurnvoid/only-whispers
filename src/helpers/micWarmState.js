// The start log marks recent mic use so cold and warm starts can be compared.
export const MIC_WARM_TTL_MS = 5000;

export const isMicWarm = (lastWarmedAt, now, ttlMs = MIC_WARM_TTL_MS) => {
  if (typeof lastWarmedAt !== "number" || lastWarmedAt <= 0) return false;
  const elapsed = now - lastWarmedAt;
  return elapsed >= 0 && elapsed < ttlMs;
};
