import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PhoneDictationState } from "../../types/electron";
import { Button } from "../ui/button";
import { SettingsPanel, SettingsPanelRow, SettingsRow } from "../ui/SettingsSection";
import { Toggle } from "../ui/toggle";

export default function PhoneSection() {
  const { t, i18n } = useTranslation();
  const [state, setState] = useState<PhoneDictationState | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState<{ image: string; until: number } | null>(null);
  const [isOld, setIsOld] = useState(false);
  const [isUnsaved, setIsUnsaved] = useState(false);
  const phones = state?.phones ?? [];
  // The newest phone is the last one.
  const lastPaired = phones.at(-1)?.addedAt;
  const problem = state?.problem;
  const isBlocked = problem === "blocked";
  const isFirewall = isBlocked || problem === "firewall";
  const isOn = !!state?.enabled && !problem;

  useEffect(() => {
    void window.electronAPI.getPhoneDictation().then(setState);
    return window.electronAPI.onPhoneDictationChanged?.(setState);
  }, []);

  useEffect(() => window.electronAPI.onControlPanelHidden?.(() => setCode(null)), []);

  // The code stops working when it is not on the screen.
  const isPairing = isOn && code !== null;
  useEffect(() => {
    if (!isPairing) return;
    return () => {
      setCode(null);
      void window.electronAPI.stopPhonePairing();
    };
    // It works only once, so it also goes when a phone has used it.
  }, [isPairing, lastPaired]);

  useEffect(() => {
    if (!code) return;
    setIsOld(false);
    const timer = setTimeout(() => setIsOld(true), code.until - Date.now());
    return () => clearTimeout(timer);
  }, [code]);

  const change = async (work: Promise<unknown>) => {
    setBusy(true);
    // With a full disk the change works only until the next start.
    await work.then(
      () => setIsUnsaved(false),
      () => setIsUnsaved(true)
    );
    setBusy(false);
  };
  const showCode = async () => setCode(await window.electronAPI.startPhonePairing());

  return (
    <section>
      <div className="mb-3">
        <h3 className="text-xs font-semibold text-foreground tracking-tight">
          {t("settingsModal.sections.phone.label")}
        </h3>
        <p className="mt-0.5 text-xs text-muted-foreground/80 leading-relaxed">
          {t("phone.description")}
        </p>
      </div>

      <SettingsPanel>
        <SettingsPanelRow>
          <SettingsRow label={t("phone.turnOn")} description={t("phone.turnOnDescription")}>
            <Toggle
              checked={!!state?.enabled}
              onChange={(enabled) =>
                void change(window.electronAPI.setPhoneDictationEnabled(enabled))
              }
              disabled={!state || busy}
              ariaLabel={t("phone.turnOn")}
            />
          </SettingsRow>
          {((problem && !isFirewall) || isUnsaved) && (
            <p role="alert" className="mt-1 text-xs text-destructive">
              {t(problem === "ports" ? "phone.portsBusy" : "common.errorSeeLogs")}
            </p>
          )}
        </SettingsPanelRow>
        {isFirewall && (
          <SettingsPanelRow>
            <SettingsRow
              label={t(isBlocked ? "phone.blocked" : "phone.firewall")}
              description={t(isBlocked ? "phone.blockedDescription" : "phone.firewallDescription")}
            >
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  void change(
                    isBlocked
                      ? window.electronAPI.setPhoneDictationEnabled(true)
                      : window.electronAPI.allowPhoneInFirewall()
                  )
                }
              >
                {t(isBlocked ? "common.tryAgain" : "phone.allow")}
              </Button>
            </SettingsRow>
          </SettingsPanelRow>
        )}
        {isOn && (
          <SettingsPanelRow>
            <SettingsRow
              label={t("phone.phones")}
              description={phones.length === 0 && t("phone.none")}
            >
              <Button
                variant="outline"
                size="sm"
                onClick={() => (code ? setCode(null) : void showCode())}
              >
                {t(code ? "common.cancel" : "phone.pair")}
              </Button>
            </SettingsRow>
            {code && (
              <div className="mt-3 flex flex-col items-center gap-3 text-center">
                {isOld ? (
                  <>
                    <p className="text-sm text-muted-foreground">{t("phone.codeOld")}</p>
                    <Button size="sm" onClick={() => void showCode()}>
                      {t("phone.newCode")}
                    </Button>
                  </>
                ) : (
                  <>
                    <img src={code.image} alt={t("phone.pair")} width={260} height={260} />
                    <p className="max-w-sm text-sm text-muted-foreground">{t("phone.scan")}</p>
                  </>
                )}
              </div>
            )}
          </SettingsPanelRow>
        )}
        {phones.map((phone) => (
          <SettingsPanelRow key={phone.id}>
            <SettingsRow
              label={phone.name}
              description={t("phone.added", {
                date: new Date(phone.addedAt).toLocaleDateString(i18n.language),
              })}
            >
              <Button
                variant="outline"
                size="sm"
                onClick={() => void change(window.electronAPI.removePhone(phone.id))}
              >
                {t("common.remove")}
              </Button>
            </SettingsRow>
          </SettingsPanelRow>
        ))}
      </SettingsPanel>
    </section>
  );
}
