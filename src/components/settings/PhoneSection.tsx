import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PhoneDictationState, PhoneNearState } from "../../types/electron";
import { Button } from "../ui/button";
import { SettingsPanel, SettingsPanelRow, SettingsRow } from "../ui/SettingsSection";
import { Toggle } from "../ui/toggle";

// "Codes match" waits a second: other digits can come just when the user clicks.
const LOOK_MS = 1000;

// The key is the digits, so new digits start again.
function PhoneDigits({ digits }: { digits: string }) {
  const { t } = useTranslation();
  const [isReady, setIsReady] = useState(false);
  const [isConfirmed, setIsConfirmed] = useState(false);
  const buttons = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // The QR code stays above the digits and can fill the window.
    buttons.current?.scrollIntoView({ block: "nearest" });
    const timer = setTimeout(() => setIsReady(true), LOOK_MS);
    return () => clearTimeout(timer);
  }, []);

  const answer = (isEqual: boolean) => {
    setIsConfirmed(isEqual);
    void window.electronAPI.answerPhoneDigits(digits, isEqual);
  };

  return (
    <>
      <p className="text-sm font-medium text-foreground">{t("phone.near.asks")}</p>
      <p className="font-mono text-4xl font-semibold tracking-wider text-foreground">
        {digits.slice(0, 3)} {digits.slice(3)}
      </p>
      <p className="text-sm text-muted-foreground">
        {t(isConfirmed ? "phone.near.waiting" : "phone.near.compare")}
      </p>
      <div ref={buttons} className="flex gap-2">
        <Button variant="outline" size="sm" onClick={() => answer(false)}>
          {t("phone.near.different")}
        </Button>
        <Button size="sm" disabled={!isReady || isConfirmed} onClick={() => answer(true)}>
          {t("phone.near.equal")}
        </Button>
      </div>
    </>
  );
}

export default function PhoneSection() {
  const { t, i18n } = useTranslation();
  const [state, setState] = useState<PhoneDictationState | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState<{ image: string; until: number } | null>(null);
  const [near, setNear] = useState<PhoneNearState>(null);
  const [isNearOff, setIsNearOff] = useState(false);
  const [isOld, setIsOld] = useState(false);
  const [isUnsaved, setIsUnsaved] = useState(false);
  // False when the user has left the page or closed the window.
  const isOpen = useRef(false);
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

  useEffect(
    () =>
      window.electronAPI.onPhoneNearChanged?.((next) => {
        // It must not take the place of a result that the user still has to read.
        if (next?.isOff) setIsNearOff(true);
        else setNear(next);
      }),
    []
  );
  useEffect(() => {
    const leave = () => {
      isOpen.current = false;
      setCode(null);
    };
    const stopListening = window.electronAPI.onControlPanelHidden?.(leave);
    return () => {
      leave();
      stopListening?.();
    };
  }, []);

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
  const showCode = async () => {
    isOpen.current = true;
    setNear(null);
    setIsNearOff(false);
    const next = await window.electronAPI.startPhonePairing();
    // The code can need some seconds.
    if (isOpen.current) setCode(next);
    else void window.electronAPI.stopPhonePairing();
  };

  const cancel = () => {
    setCode(null);
    setNear(null);
  };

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
                onClick={() => (code ? cancel() : void showCode())}
              >
                {t(code ? "common.cancel" : "phone.pair")}
              </Button>
            </SettingsRow>
            {(code || near?.digits) && (
              <div className="mt-3 flex flex-col items-center gap-3 text-center">
                {code && !isOld && (
                  <>
                    <img src={code.image} alt={t("phone.pair")} width={260} height={260} />
                    <p className="max-w-sm text-sm text-muted-foreground">{t("phone.scan")}</p>
                    {phones.length === 0 && (
                      <p className="max-w-sm text-sm text-muted-foreground">
                        {t("phone.notPublic")}
                      </p>
                    )}
                    {isNearOff && (
                      <p role="alert" className="max-w-sm text-sm text-foreground">
                        {t("phone.near.off")}
                      </p>
                    )}
                  </>
                )}
                {/* Below the code: a stranger can start a comparison, and must not hide the code.
                    When the phone is saved, the code goes. The digits stay until its last word, so
                    "They don't match" still works. */}
                {near?.digits && <PhoneDigits key={near.digits} digits={near.digits} />}
                {code && isOld && !near?.digits && (
                  <>
                    <p className="text-sm text-muted-foreground">{t("phone.codeOld")}</p>
                    <Button size="sm" onClick={() => void showCode()}>
                      {t("phone.newCode")}
                    </Button>
                  </>
                )}
              </div>
            )}
            {near?.result && (
              <p role="alert" className="mt-3 text-center text-sm text-foreground">
                {t(`phone.near.${near.result}`)}
              </p>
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
