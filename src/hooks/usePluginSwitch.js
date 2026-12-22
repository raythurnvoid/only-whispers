import { useEffect, useState } from "react";

const SHOWN_MS = 2000;

// The new target after a press of a plugin's Next key, for the pill. It shows for 2 s over every
// other state. over keeps the look while the pill fades out, when nothing else comes after it.
export function usePluginSwitch({ isListening, isWorking }) {
  const [change, setChange] = useState(null);

  useEffect(() => {
    let timer;
    const unsubscribe = window.electronAPI?.onPluginTarget?.((next) => {
      if (!next.pressed) return;
      clearTimeout(timer);
      setChange(next);
      timer = setTimeout(() => setChange({ ...next, over: true }), SHOWN_MS);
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
