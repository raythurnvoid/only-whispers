import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { LocalCleanupStatus } from "../../types/electron";
import logger from "../../utils/logger";
import { Button } from "../ui/button";

// Setup's local cleanup download (src/helpers/localCleanup.js). Ready once it is
// downloaded, or right away on a PC that can't run it.
export default function LocalCleanupModel({
  onReadyChange,
}: {
  onReadyChange?: (ready: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  // undefined: loading; null: not on this PC (Windows x64 only).
  const [status, setStatus] = useState<LocalCleanupStatus | null>();
  const [pending, setPending] = useState(false);
  // A translation key. The technical error goes to Logs, not the UI.
  const [error, setError] = useState("");
  const downloaded = status?.state === "ready";
  const downloading = pending || status?.state === "downloading";
  const ready = status === null || downloaded || (!!status?.unsupported && !downloading);

  useEffect(() => {
    onReadyChange?.(ready);
  }, [onReadyChange, ready]);

  useEffect(() => {
    let active = true;
    let failed = false;
    let timer: ReturnType<typeof setTimeout>;
    const readStatus = async () => {
      try {
        const current = await window.electronAPI.getLocalCleanupStatus();
        if (!active) return;
        setStatus(current);
        if (current) timer = setTimeout(readStatus, 1250);
      } catch (cause) {
        if (!active) return;
        // Logged once, since the status is read again every 1.25 s.
        if (!failed) {
          logger.warn("Local cleanup status failed", { error: String(cause) }, "local-cleanup");
        }
        failed = true;
        setError("common.errorSeeLogs");
        timer = setTimeout(readStatus, 1250);
      }
    };
    void readStatus();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);

  if (status === undefined && error) {
    return (
      <p role="alert" className="break-words px-4 py-4 text-xs text-destructive">
        {t(error)}
      </p>
    );
  }
  // Not offered without an NVIDIA GPU. An old driver still shows, since the user can update it.
  if (!status || (status.unsupported === "gpu" && !downloaded)) return null;

  const download = async () => {
    setPending(true);
    setError("");
    try {
      setStatus(await window.electronAPI.downloadLocalCleanup());
    } catch (cause) {
      logger.warn("Local cleanup download failed", { error: String(cause) }, "local-cleanup");
      setError("localSpeech.downloadFailed");
    } finally {
      setPending(false);
    }
  };

  const size = new Intl.NumberFormat(i18n.language, {
    style: "unit",
    unit: "gigabyte",
    maximumFractionDigits: 1,
  }).format(status.totalBytes / 1_000_000_000);
  const percent = Math.floor((status.downloadedBytes / status.totalBytes) * 100);
  const failure = error || (status.error && "localSpeech.downloadFailed");

  return (
    <section className="space-y-2 px-4 py-4">
      <h4 className="font-medium text-foreground">{t("localCleanup.title")}</h4>
      <p className="text-sm text-muted-foreground">{t("localCleanup.description")}</p>
      {status.unsupported && !downloaded ? (
        <p role="status" className="text-sm">
          {t("localCleanup.oldDriver", { driver: status.driver })}
        </p>
      ) : (
        <>
          <p className="text-sm">
            {status.model} <span className="text-muted-foreground">· {size}</span>
          </p>
          {downloading && (
            <progress
              className="w-full accent-primary"
              aria-label={t("localCleanup.download", { size })}
              max={100}
              value={percent}
            />
          )}
          <p role="status" className="text-sm text-muted-foreground">
            {downloading
              ? t("localSpeech.downloading", { percent })
              : downloaded
                ? t("localCleanup.downloaded")
                : ""}
          </p>
          {!downloading && failure && (
            <p role="alert" className="break-words text-xs text-destructive">
              {t(failure)}
            </p>
          )}
          {!downloaded && !downloading && (
            <Button variant="outline" size="sm" type="button" onClick={() => void download()}>
              {failure ? t("common.retry") : t("localCleanup.download", { size })}
            </Button>
          )}
        </>
      )}
    </section>
  );
}
