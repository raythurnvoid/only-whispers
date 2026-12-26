import { useEffect, useRef, useState } from "react";

const SHOWN_MS = 2000;

// The new target after a press of a plugin's Next key, for the pill. It shows for 2 s over every
// other state. over keeps the look while the pill fades out, when nothing else comes after it.
export function usePluginSwitch({ isListening, isWorking }) {
  const [change, setChange] = useState(null);
  const isBusyRef = useRef(false);
  useEffect(() => {
    isBusyRef.current = isListening || isWorking;
  });

  useEffect(() => {
    let timer;
    const unsubscribe = window.electronAPI?.onPluginTarget?.((next) => {
      // Without a press, such as for a chat that was just added, it only keeps a shown target true.
      // A recording keeps its target, so then nothing changes.
      if (!next.pressed && isBusyRef.current) return;
      if (!next.pressed) {
        const hasText = next.target || next.onlyUserPicks;
        setChange((shown) => (shown?.id === next.id ? hasText && { ...shown, ...next } : shown));
        return;
      }
      clearTimeout(timer);
      setChange(next);
      timer = setTimeout(() => setChange((shown) => shown && { ...shown, over: true }), SHOWN_MS);
    });
    return () => {
      clearTimeout(timer);
      unsubscribe?.();
    };
  }, []);

  // A new recording owns the pill.
  useEffect(() => {
    if (isListening) setChange(null);
  }, [isListening]);
  useEffect(() => {
    if (change?.over && (isListening || isWorking)) setChange(null);
  }, [change, isListening, isWorking]);

  return change;
}
