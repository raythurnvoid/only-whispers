import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { version } from "../../../package.json";
import type { UpdateCheck } from "../../types/electron";
import { Loader2 } from "../icons";
import { Button } from "../ui/button";
import { SettingsPanel, SettingsPanelRow, SettingsRow } from "../ui/SettingsSection";

export default function UpdatesSection({ visible }: { visible: boolean }) {
  const { t } = useTranslation();
  const [check, setCheck] = useState<UpdateCheck | { status: "checking"; currentVersion: string }>({
    status: "checking",
    currentVersion: version,
  });
  const [attempt, setAttempt] = useState(0);
  const wasVisible = useRef(visible);
  const [downloaded, setDownloaded] = useState<string>();
  const [install, setInstall] = useState<"idle" | "restarting" | "failed">("idle");

  // Progress means a newer download replaced the ready one.
  useEffect(
    () =>
      window.electronAPI?.onUpdateProgress?.((progress) => {
        setCheck(progress);
        setDownloaded(undefined);
        setInstall((value) => (value === "failed" ? "idle" : value));
      }),
    []
  );

  useEffect(() => {
    return window.electronAPI?.onUpdateDownloaded?.(({ version }) => setDownloaded(version));
  }, []);

  useEffect(() => {
    if (visible && !wasVisible.current) setAttempt((value) => value + 1);
    wasVisible.current = visible;
  }, [visible]);

  useEffect(() => {
    let active = true;
    setCheck((previous) =>
      previous.status === "checking" || "updateVersion" in previous
        ? previous
        : { status: "checking", currentVersion: previous.currentVersion }
    );
    async function checkUpdates() {
      try {
        const result = await window.electronAPI.checkForUpdates();
        if (active) setCheck(result);
      } catch {
        if (active) setCheck({ status: "error", currentVersion: version });
      }
    }
    void checkUpdates();
    return () => {
      active = false;
    };
  }, [attempt]);

  const restart = async () => {
    setInstall("restarting");
    try {
      if (await window.electronAPI.installUpdate()) return;
    } catch {
      // The existing install path can reject or report that it could not start.
    }
    setInstall("failed");
  };

  // A deep link still checks when Settings opens, even if the row is hidden.
  if (!visible) return null;
  const readyVersion = downloaded || (check.status === "ready" && check.updateVersion);
  const busy = check.status === "downloading" || check.status === "preparing";
  const percent = check.status === "downloading" ? check.percent : undefined;
  const failed = check.status === "error" || check.status === "downloadError";
  const message =
    install === "failed" && readyVersion
      ? t("controlPanel.update.installError")
      : readyVersion
        ? t("controlPanel.update.readyTitleVersion", { version: readyVersion })
        : t(`controlPanel.update.${check.status}`, busy ? { version: check.updateVersion } : {});

  return (
    <section className="mb-6">
      <h3 className="mb-3 text-xs font-semibold text-foreground tracking-tight">
        {t("controlPanel.update.title")}
      </h3>
      <SettingsPanel>
        <SettingsPanelRow>
          <SettingsRow
            label={t("controlPanel.update.installed", { version: check.currentVersion })}
            description={<span role="status">{message}</span>}
          >
            {readyVersion ? (
              <Button type="button" size="sm" disabled={install === "restarting"} onClick={restart}>
                {t(
                  install === "restarting"
                    ? "controlPanel.update.restarting"
                    : "controlPanel.update.restart"
                )}
              </Button>
            ) : percent !== undefined ? (
              <div className="flex items-center gap-2">
                <progress
                  className="h-1.5 w-32 appearance-none overflow-hidden rounded-xs border border-border [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary"
                  aria-label={message}
                  max={100}
                  value={percent}
                />
                <span className="w-10 text-end text-sm tabular-nums">{percent}%</span>
              </div>
            ) : busy ? (
              <Loader2 size={16} className="animate-spin text-primary" />
            ) : check.status !== "dev" && check.status !== "unsupported" ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={check.status === "checking"}
                onClick={() => setAttempt((value) => value + 1)}
              >
                {t(failed ? "common.retry" : "controlPanel.update.check")}
              </Button>
            ) : null}
          </SettingsRow>
        </SettingsPanelRow>
      </SettingsPanel>
    </section>
  );
}
