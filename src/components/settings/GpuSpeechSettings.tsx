import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { GpuSpeechStatus } from "../../types/electron";
import logger from "../../utils/logger";
import { Button } from "../ui/button";
import { SettingsPanelRow, SettingsRow } from "../ui/SettingsSection";
import { Toggle } from "../ui/toggle";

export default function GpuSpeechSettings() {
  const { t, i18n } = useTranslation();
  const [status, setStatus] = useState<GpuSpeechStatus | null>(null);
  const [pending, setPending] = useState(false);
  // Translation keys. The technical error goes to Logs, not the UI.
  const [error, setError] = useState("");
  const [statusError, setStatusError] = useState("");

  useEffect(() => {
    let active = true;
    let failed = false;
    let timer: ReturnType<typeof setTimeout>;
    const readStatus = async () => {
      try {
        const current = await window.electronAPI.getGpuSpeechStatus();
        if (!active) return;
        setStatus(current);
        setStatusError("");
        if (current) timer = setTimeout(readStatus, 1250);
      } catch (cause) {
        if (!active) return;
        // Logged once, since the status is read again every 1.25 s.
        if (!failed) {
          logger.warn("GPU speech status failed", { error: String(cause) }, "gpu-speech");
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

  async function change(
    action: () => Promise<GpuSpeechStatus | null>,
    failure = "common.errorSeeLogs"
  ) {
    setPending(true);
    setError("");
    try {
      setStatus(await action());
    } catch (cause) {
      logger.warn("GPU speech action failed", { error: String(cause) }, "gpu-speech");
      setError(failure);
    } finally {
      setPending(false);
    }
  }

  const toggle = (enabled: boolean) =>
    void change(() => window.electronAPI.setGpuSpeechEnabled(enabled));
  const title = t("localSpeech.gpuTitle");
  const ready = status.state === "ready";
  const downloading = status.state === "downloading";
  const size = new Intl.NumberFormat(i18n.language, {
    style: "unit",
    unit: "megabyte",
    maximumFractionDigits: 0,
  }).format(status.totalBytes / 1_000_000);
  const percent = Math.floor((status.downloadedBytes / status.totalBytes) * 100);
  const download = t("localSpeech.gpuDownload", { size });

  return (
    <SettingsPanelRow className="space-y-2">
      <SettingsRow label={title} description={t("localSpeech.gpuDescription")}>
        <div className="flex items-center gap-2">
          {(ready || status.enabled) && (
            <Toggle
              ariaLabel={title}
              checked={status.enabled}
              disabled={pending}
              onChange={toggle}
            />
          )}
          {!ready && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pending || downloading}
              onClick={() =>
                void change(
                  () => window.electronAPI.downloadGpuSpeech(),
                  "localSpeech.downloadFailed"
                )
              }
            >
              {download}
            </Button>
          )}
        </div>
      </SettingsRow>
      {downloading && (
        <progress
          className="w-full accent-primary"
          aria-label={download}
          max={100}
          value={percent}
        />
      )}
      <p role="status" className="text-sm text-muted-foreground">
        {downloading
          ? t("localSpeech.downloading", { percent })
          : status.enabled && status.starting
            ? t("localSpeech.gpuStarting")
            : status.enabled && status.device
              ? t("localSpeech.gpuReady", { device: status.device })
              : status.enabled && (!ready || status.runtimeError)
                ? t("localSpeech.gpuFallback")
                : null}
      </p>
      {status.enabled && status.runtimeError && ready && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={pending}
          onClick={() => toggle(true)}
        >
          {t("common.retry")}
        </Button>
      )}
      {(error || status.error || statusError) && !downloading && (
        <p role="alert" className="break-words text-xs text-destructive">
          {t(error || (status.error ? "localSpeech.downloadFailed" : statusError))}
        </p>
      )}
    </SettingsPanelRow>
  );
}
