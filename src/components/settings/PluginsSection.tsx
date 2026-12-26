import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useHotkeyModeInfo } from "../../hooks/useHotkeyModeInfo";
import { useSettingsStore } from "../../stores/settingsStore";
import type { PluginRow } from "../../types/electron";
import { validateHotkeyForSlot } from "../../utils/hotkeyValidation";
import logger from "../../utils/logger";
import { getCachedPlatform } from "../../utils/platform";
import { Button } from "../ui/button";
import { HotkeyListInput } from "../ui/HotkeyListInput";
import { SettingsPanel, SettingsPanelRow, SettingsRow } from "../ui/SettingsSection";
import PluginPage from "./PluginPage";

export default function PluginsSection() {
  const { t } = useTranslation();
  const [plugins, setPlugins] = useState<PluginRow[]>();
  const [busyId, setBusyId] = useState<string>();
  const [error, setError] = useState({ id: "", text: "" });
  const lastRefresh = useRef(0);
  const activationMode = useSettingsStore((s) => s.activationMode);
  const { isUsingNativeShortcut } = useHotkeyModeInfo("settings");

  const refresh = useCallback(async () => {
    const id = ++lastRefresh.current;
    const rows = await window.electronAPI.getPlugins();
    if (id === lastRefresh.current) setPlugins(rows ?? []);
  }, []);

  // The user changes the plugins folder in another window, so look again on the way back.
  useEffect(() => {
    void refresh();
    const onFocus = () => {
      setError({ id: "", text: "" });
      void refresh();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  // Gives false when the change did not work.
  const change = async (
    id: string,
    work: () => Promise<{ success: boolean; message?: string }>
  ) => {
    setBusyId(id);
    setError({ id, text: "" });
    let result;
    try {
      result = await work();
    } catch (cause) {
      logger.warn("A plugin change failed", { id, error: String(cause) }, "plugins");
      result = { success: false, message: t("common.errorSeeLogs") };
    }
    if (!result.success) {
      const text = result.message || t("hooks.hotkeyRegistration.errors.failedToRegister");
      setError({ id, text });
    }
    await refresh();
    setBusyId(undefined);
    return result.success;
  };

  const turn = ({ id, on }: PluginRow) =>
    change(id, async () => {
      await (on ? window.electronAPI.turnOffPlugin(id) : window.electronAPI.turnOnPlugin(id));
      return { success: true };
    });

  const setHotkey = (id: string, hotkeyId: string, key: string) =>
    change(id, () => window.electronAPI.setPluginHotkey(id, hotkeyId, key));

  const problemText = ({ problem }: PluginRow) => {
    if (!problem) return "";
    if (problem.code === "failed") return problem.detail;
    return t(`plugins.problems.${problem.code}`, { detail: problem.detail });
  };

  // Hold needs our key listener. On macOS it does not report a normal key that is pressed alone.
  const isPressOnly = (key: string) =>
    isUsingNativeShortcut ||
    (getCachedPlatform() === "darwin" && !/\+|^(GLOBE|Fn|Right[A-Z]\w+|MouseButton\d)$/.test(key));

  return (
    <section>
      {/* No button at the right: the X of the window is there. */}
      <div className="mb-3">
        <h3 className="text-xs font-semibold text-foreground tracking-tight">
          {t("settingsModal.sections.plugins.label")}
        </h3>
        <p className="mt-0.5 mb-2 text-xs text-muted-foreground/80 leading-relaxed">
          {t("plugins.description")}
        </p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void window.electronAPI.openPluginsFolder()}
        >
          {t("plugins.openFolder")}
        </Button>
      </div>

      <div className="space-y-3">
        {plugins?.map((plugin) => {
          const broken = plugin.problem?.code === "manifest" || plugin.problem?.code === "newer";
          const problem = (error.id === plugin.id && error.text) || problemText(plugin);
          return (
            <SettingsPanel key={plugin.id}>
              <SettingsPanelRow>
                <SettingsRow label={plugin.name} description={plugin.description}>
                  {!broken && (
                    <Button
                      variant={plugin.on ? "outline" : "default"}
                      size="sm"
                      disabled={busyId !== undefined}
                      onClick={(event) => {
                        // The second click of a double click would turn it back.
                        if (event.detail > 1) return;
                        void turn(plugin);
                      }}
                    >
                      {t(plugin.on ? "plugins.turnOff" : "plugins.turnOn")}
                    </Button>
                  )}
                </SettingsRow>
                {problem && (
                  <p role="alert" className="mt-1 break-words text-xs text-destructive">
                    {problem}
                  </p>
                )}
              </SettingsPanelRow>
              {plugin.page && (
                <SettingsPanelRow>
                  <PluginPage id={plugin.id} name={plugin.name} />
                </SettingsPanelRow>
              )}
              {plugin.hotkeys.map((hotkey) => (
                <SettingsPanelRow key={hotkey.id}>
                  <p className="mb-2 text-xs text-muted-foreground/80">{hotkey.title}</p>
                  <HotkeyListInput
                    value={hotkey.key}
                    onChange={(key) => setHotkey(plugin.id, hotkey.id, key)}
                    onClear={() => setHotkey(plugin.id, hotkey.id, "")}
                    // The main process checks the other hotkeys.
                    validate={(key) => validateHotkeyForSlot(key, {}, t)}
                    disabled={busyId !== undefined}
                    maxHotkeys={1}
                  />
                  {hotkey.key &&
                    hotkey.type === "dictation" &&
                    activationMode === "push" &&
                    isPressOnly(hotkey.key) && (
                      <p className="mt-2 text-xs text-muted-foreground">
                        {t("plugins.pressToStop")}
                      </p>
                    )}
                </SettingsPanelRow>
              ))}
            </SettingsPanel>
          );
        })}
      </div>
    </section>
  );
}
