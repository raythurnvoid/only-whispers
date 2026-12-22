import { useEffect, useState } from "react";
import logger from "../utils/logger";

/**
 * Reads a model's status again and again while its row is open. `read` must
 * keep its identity. A null status means this computer has no such model.
 */
export function useModelStatus<T>(read: () => Promise<T>, scope: string) {
  const [status, setStatus] = useState<T>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    let logged = false;
    let timer: ReturnType<typeof setTimeout>;
    const readStatus = async () => {
      try {
        const current = await read();
        if (!active) return;
        setStatus(current);
        setFailed(false);
        if (current) timer = setTimeout(readStatus, 1250);
      } catch (cause) {
        if (!active) return;
        // Logged once, since the status is read again every 1.25 s.
        if (!logged) logger.warn("Model status failed", { error: String(cause) }, scope);
        logged = true;
        setFailed(true);
        timer = setTimeout(readStatus, 1250);
      }
    };
    void readStatus();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [read, scope]);

  return { status, setStatus, failed };
}
