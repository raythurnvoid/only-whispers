import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { GpuSpeechStatus } from "../../types/electron";
import logger from "../../utils/logger";
import { Button } from "../ui/button";
import { SettingsPanelRow, SettingsRow } from "../ui/SettingsSection";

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

  const cuda = status.cuda;
  const labels = {
    nano: "Cohere Nano 2.0 · Clean Q8",
    kiita: "Kiita Nano 1.7 r2 · Strict Q5",
    parakeet: "Parakeet",
  };
  const parakeet = !cuda || cuda.selected === "parakeet";
  const title = "Parakeet · " + t("localSpeech.gpuTitle");
  const ready = status.state === "ready";
  const downloading = status.state === "downloading";
  const size = new Intl.NumberFormat(i18n.language, {
    style: "unit",
    unit: "megabyte",
    maximumFractionDigits: 0,
  }).format(status.totalBytes / 1_000_000);
  const percent = Math.floor((status.downloadedBytes / status.totalBytes) * 100);
  const download = t("localSpeech.gpuDownload", { size });

  const busy = pending || downloading || !!cuda?.pending;
  return (
    <>
      {cuda && (
        <SettingsPanelRow className="space-y-3">
          <SettingsRow
            label={t("localSpeech.title")}
            description={t("localSpeech.cuda") + " " + t("localSpeech.raw")}
          >
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-pressed={parakeet}
              disabled={busy || parakeet}
              onClick={() => void change(() => window.electronAPI.chooseLocalSpeech("parakeet"))}
            >
              {parakeet ? "✓ Parakeet" : "Parakeet"}
            </Button>
          </SettingsRow>
          {(["nano", "kiita"] as const).map((key) => {
            const label = labels[key];
            const selected = cuda.selected === key;
            const bytes = cuda.models[key];
            const size = new Intl.NumberFormat(i18n.language, {
              style: "unit",
              unit: "megabyte",
              maximumFractionDigits: 0,
            }).format(bytes / 1e6);
            const action =
              selected && cuda.ready
                ? `✓ ${t("common.active")}`
                : cuda.failedChoice === key || (selected && !cuda.ready)
                  ? t("common.retry")
                  : bytes
                    ? t("localCleanup.download", { size })
                    : t("localSpeech.use");
            return (
              <SettingsRow
                key={key}
                label={label}
                description={t(key === "nano" ? "localSpeech.nano" : "localSpeech.kiita")}
              >
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label={`${action} · ${label}`}
                  aria-pressed={selected}
                  disabled={busy || !!cuda.unsupported || (selected && cuda.ready)}
                  onClick={() =>
                    void change(
                      () => window.electronAPI.chooseLocalSpeech(key),
                      "localSpeech.cudaError"
                    )
                  }
                >
                  {action}
                </Button>
              </SettingsRow>
            );
          })}
          {cuda.progress != null && (
            <progress
              className="w-full accent-primary"
              aria-label={t("localSpeech.download")}
              max={100}
              value={cuda.progress}
            />
          )}
          <p role="status" className="text-sm text-muted-foreground">
            {cuda.problem &&
              cuda.failedChoice &&
              !cuda.pending &&
              !cuda.unsupported &&
              labels[cuda.failedChoice] + " · "}
            {cuda.unsupported === "gpu"
              ? t("localCleanup.noGpu")
              : cuda.unsupported === "driver"
                ? t("localCleanup.oldDriver", { driver: cuda.driver })
                : cuda.progress != null
                  ? t("localSpeech.downloading", { percent: cuda.progress })
                  : cuda.pending
                    ? t("localSpeech.gpuStarting")
                    : cuda.problem === "memory"
                      ? t("localCleanup.lowMemory")
                      : cuda.problem === "download"
                        ? t("localSpeech.downloadFailed")
                        : cuda.problem
                          ? t("localSpeech.cudaError")
                          : cuda.starting
                            ? t("localSpeech.gpuStarting")
                            : null}
          </p>
        </SettingsPanelRow>
      )}
      {parakeet && (
        <SettingsPanelRow className="space-y-2">
          <SettingsRow label={title} description={t("localSpeech.gpuDescription")}>
            {ready || status.installed ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void change(() => window.electronAPI.removeGpuSpeech())}
              >
                {t("common.remove")}
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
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
              : status.starting
                ? t("localSpeech.gpuStarting")
                : status.device
                  ? t("localSpeech.gpuReady", { device: status.device })
                  : status.runtimeError
                    ? t("localSpeech.gpuFallback")
                    : null}
          </p>
          {(status.runtimeError || status.error) && ready && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void change(() => window.electronAPI.downloadGpuSpeech())}
            >
              {t("common.retry")}
            </Button>
          )}
          {((error && error !== "localSpeech.cudaError") || status.error || statusError) &&
            !downloading && (
              <p role="alert" className="break-words text-xs text-destructive">
                {t(error || (status.error ? "localSpeech.downloadFailed" : statusError))}
              </p>
            )}
        </SettingsPanelRow>
      )}
    </>
  );
}
