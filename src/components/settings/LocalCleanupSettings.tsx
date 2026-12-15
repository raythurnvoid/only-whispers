import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { LocalCleanupStatus } from "../../types/electron";
import { useSettingsStore } from "../../stores/settingsStore";
import logger from "../../utils/logger";
import { Button } from "../ui/button";
import { SettingsPanelRow, SettingsRow } from "../ui/SettingsSection";
import { Toggle } from "../ui/toggle";

// Optional local cleanup on the graphics card (src/helpers/localCleanup.js).
// Like GpuSpeechSettings, plus Remove and "Never use Luna".
export default function LocalCleanupSettings({ disabled }: { disabled: boolean }) {
  const { t, i18n } = useTranslation();
  const localCleanupOnly = useSettingsStore((s) => s.localCleanupOnly);
  const setLocalCleanupOnly = useSettingsStore((s) => s.setLocalCleanupOnly);
  const [status, setStatus] = useState<LocalCleanupStatus | null>(null);
  const [pending, setPending] = useState(false);
  // Translation keys. The technical error goes to Logs, not the UI.
  const [error, setError] = useState("");
  const [statusError, setStatusError] = useState("");
  // Luna cleans up only while cleanup is on and the user is signed in to ChatGPT.
  const [signedIn, setSignedIn] = useState(false);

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

  async function change(
    action: () => Promise<LocalCleanupStatus | null>,
    failure = "common.errorSeeLogs"
  ) {
    setPending(true);
    setError("");
    try {
      setStatus(await action());
    } catch (cause) {
      logger.warn("Local cleanup action failed", { error: String(cause) }, "local-cleanup");
      setError(failure);
    } finally {
      setPending(false);
    }
  }

  const toggle = (enabled: boolean) =>
    void change(() => window.electronAPI.setLocalCleanupEnabled(enabled));
  const title = t("localCleanup.title");
  const neverLuna = t("localCleanup.neverLuna");
  const ready = status.state === "ready";
  const downloading = status.state === "downloading";
  const size = new Intl.NumberFormat(i18n.language, {
    style: "unit",
    unit: "gigabyte",
    maximumFractionDigits: 1,
  }).format(status.totalBytes / 1_000_000_000);
  const percent = Math.floor((status.downloadedBytes / status.totalBytes) * 100);
  const download = t("localCleanup.download", { size });
  // Before a download: this PC can't run it, so there is no Download button.
  const unsupported = ready
    ? ""
    : status.unsupported === "driver"
      ? t("localCleanup.oldDriver", { driver: status.driver })
      : status.unsupported === "gpu"
        ? t("localCleanup.noGpu")
        : "";
  const problem =
    status.problem === "gpu"
      ? t("localCleanup.noGpu")
      : status.problem === "memory"
        ? t("localCleanup.lowMemory")
        : t(
            signedIn && !localCleanupOnly && !disabled
              ? "localCleanup.fallback"
              : "localCleanup.fallbackNoLuna"
          );

  return (
    <>
      <SettingsPanelRow className="space-y-2">
        <SettingsRow label={title} description={t("localCleanup.description")}>
          <div className="flex items-center gap-2">
            {(ready || status.enabled) && (
              <Toggle
                ariaLabel={title}
                checked={status.enabled}
                // Turning it off frees the GPU memory even while cleanup is off.
                disabled={pending || (disabled && !status.enabled)}
                onChange={toggle}
              />
            )}
            {!ready && !unsupported && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending || downloading || disabled}
                onClick={() =>
                  void change(
                    () => window.electronAPI.downloadLocalCleanup(),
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
          {unsupported
            ? unsupported
            : downloading
              ? t("localSpeech.downloading", { percent })
              : status.enabled && status.starting
                ? t("localCleanup.starting")
                : status.enabled && status.device
                  ? t("localCleanup.ready", { device: status.device })
                  : status.enabled && ready && status.runtimeError
                    ? problem
                    : null}
        </p>
        {(ready || status.state === "error" || status.partial) && (
          <div className="flex gap-2">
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
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pending}
              onClick={() => void change(() => window.electronAPI.removeLocalCleanup())}
            >
              {t("localCleanup.remove")}
            </Button>
          </div>
        )}
        {(error || status.error || statusError) && !downloading && (
          <p role="alert" className="break-words text-xs text-destructive">
            {t(error || (status.error ? "localSpeech.downloadFailed" : statusError))}
          </p>
        )}
      </SettingsPanelRow>
      {(ready || localCleanupOnly) && (
        <SettingsPanelRow>
          <SettingsRow label={neverLuna} description={t("localCleanup.neverLunaDescription")}>
            <Toggle
              ariaLabel={neverLuna}
              checked={localCleanupOnly}
              onChange={setLocalCleanupOnly}
              disabled={disabled}
            />
          </SettingsRow>
        </SettingsPanelRow>
      )}
    </>
  );
}
