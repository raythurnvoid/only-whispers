import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { LocalCleanupStatus } from "../../types/electron";
import logger from "../../utils/logger";
import { Button } from "../ui/button";
import { SettingsPanelRow } from "../ui/SettingsSection";

export default function LocalCleanupSettings({
  onReadyChange,
}: {
  onReadyChange?: (ready: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const [status, setStatus] = useState<LocalCleanupStatus | null>();
  const [pending, setPending] = useState<"download" | "remove" | null>(null);
  // Translation keys. The technical error goes to Logs, not the UI.
  const [error, setError] = useState("");
  const [statusError, setStatusError] = useState("");
  const [signedIn, setSignedIn] = useState(false);

  // Setup waits for the files, not for the first GPU start.
  const ready = status?.state === "ready";
  const canFinish = status === null || ready || !!status?.unsupported;
  useEffect(() => {
    onReadyChange?.(canFinish);
  }, [onReadyChange, canFinish]);

  useEffect(() => {
    void window.electronAPI.chatgptStatus().then((current) => setSignedIn(current.signedIn));
    return window.electronAPI.onChatGPTStatusChanged?.((current) => setSignedIn(current.signedIn));
  }, []);

  useEffect(() => {
    let active = true;
    let failed = false;
    let timer: ReturnType<typeof setTimeout>;
    const readStatus = async () => {
      try {
        const current = await window.electronAPI.getLocalCleanupStatus();
        if (!active) return;
        setStatus(current);
        setStatusError("");
        if (current) timer = setTimeout(readStatus, 1250);
      } catch (cause) {
        if (!active) return;
        // Logged once, since the status is read again every 1.25 s.
        if (!failed) {
          logger.warn("Local cleanup status failed", { error: String(cause) }, "local-cleanup");
        }
        failed = true;
        setStatusError("common.errorSeeLogs");
        timer = setTimeout(readStatus, 1250);
      }
    };
    void readStatus();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);

  if (!status) {
    return statusError ? (
      <SettingsPanelRow>
        <p role="alert" className="break-words text-xs text-destructive">
          {t(statusError)}
        </p>
      </SettingsPanelRow>
    ) : null;
  }

  async function change(action: "download" | "remove") {
    setPending(action);
    setError("");
    try {
      setStatus(
        await (action === "remove"
          ? window.electronAPI.removeLocalCleanup()
          : window.electronAPI.downloadLocalCleanup())
      );
    } catch (cause) {
      logger.warn("Local cleanup action failed", { error: String(cause) }, "local-cleanup");
      setError("common.errorSeeLogs");
    } finally {
      setPending(null);
    }
  }

  const downloading = status.state === "downloading";
  const paused = status.state === "error";
  const percent = Math.floor((status.downloadedBytes / status.totalBytes) * 100);
  const size = new Intl.NumberFormat(i18n.language, {
    style: "unit",
    unit: "gigabyte",
    maximumFractionDigits: 1,
  });

  let message;
  let action;
  if (status.unsupported === "driver") {
    message = t("localCleanup.oldDriver", { driver: status.driver });
  } else if (status.unsupported === "gpu") {
    message = t("localCleanup.noGpu");
  } else if (downloading) {
    message = t("localSpeech.downloading", { percent });
  } else if (paused) {
    message = status.retryMinutes
      ? t("localCleanup.retrying", { percent, count: status.retryMinutes })
      : t("localCleanup.paused", { percent });
    action = t("localCleanup.resume");
  } else if (!ready) {
    message = t("localCleanup.missing");
    action = t("localCleanup.download", { size: size.format(status.totalBytes / 1_000_000_000) });
  } else if (status.pausedForSpeech) {
    message = t("localCleanup.pausedForSpeech");
  } else if (status.runtimeError) {
    message =
      status.problem === "memory"
        ? t("localCleanup.lowMemory")
        : status.problem === "gpu"
          ? t("localCleanup.noGpu")
          : t(signedIn ? "localCleanup.fallback" : "localCleanup.fallbackNoLuna");
    action = t("common.retry");
  } else if (status.device) {
    message = t("localCleanup.ready", { device: status.device });
  } else {
    message = t("localCleanup.starting");
  }

  return (
    <SettingsPanelRow className="space-y-2">
      <div>
        <p className="text-base font-medium text-foreground">{t("localCleanup.title")}</p>
        <p className="mt-0.5 text-sm leading-relaxed text-muted-foreground">
          {t("localCleanup.description")}
        </p>
      </div>
      {(downloading || paused) && (
        <progress
          className="block h-1.5 w-full appearance-none overflow-hidden rounded-xs border border-border [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary"
          aria-label={t("localCleanup.title")}
          max={100}
          value={percent}
        />
      )}
      <p role="status" className="text-sm text-muted-foreground">
        {message}
      </p>
      <div className="flex flex-wrap gap-2 empty:hidden">
        {action && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!!pending}
            onClick={() => void change("download")}
          >
            {action}
          </Button>
        )}
        {!onReadyChange && (ready || downloading || paused) && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pending === "remove"}
            onClick={() => void change("remove")}
          >
            {ready ? t("localCleanup.remove", { size: size.format(3.9) }) : t("common.remove")}
          </Button>
        )}
      </div>
      {(error || statusError) && (
        <p role="alert" className="break-words text-xs text-destructive">
          {t(error || statusError)}
        </p>
      )}
    </SettingsPanelRow>
  );
}
