import { useTranslation } from "react-i18next";
import { useConnectionAutoCheck } from "../../hooks/useConnectionAutoCheck";
import { hasMistralKey } from "../../helpers/transcriptionRoute";
import { useSettingsStore } from "../../stores/settingsStore";
import { ProviderCheckField } from "../ui/ProviderCheckField";
import { SettingsPanelRow } from "../ui/SettingsSection";

export default function MistralKeyRow({ inSetupWindow = false }: { inSetupWindow?: boolean }) {
  const { t } = useTranslation();
  const mistralApiKey = useSettingsStore((s) => s.mistralApiKey);
  const setMistralApiKey = useSettingsStore((s) => s.setMistralApiKey);
  const model = useSettingsStore((s) => s.cloudTranscriptionModel);
  const hasKey = hasMistralKey(mistralApiKey);
  const title = t(
    hasKey || inSetupWindow ? "settingsPage.aiModels.mistralKey" : "appSetup.mistralKey"
  );
  const check = useConnectionAutoCheck({
    config: { scope: "transcription", provider: "mistral", apiKey: mistralApiKey, model },
    ready: hasKey,
  });

  return (
    <SettingsPanelRow>
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-base font-medium text-foreground">{title}</p>
        {!hasKey && (
          <a
            href="https://admin.mistral.ai/organization/api-keys"
            target="_blank"
            rel="noopener noreferrer"
            className="shrink-0 text-sm text-link hover:opacity-80"
          >
            {t("appSetup.getMistralKey")}
          </a>
        )}
      </div>
      {!hasKey && (
        <p className="mt-0.5 text-sm text-muted-foreground">
          {t("settingsPage.aiModels.mistralHelp")}
        </p>
      )}
      <div className="mt-2">
        <ProviderCheckField
          aria-label={title}
          check={check}
          invalidOn="credentialsRejected"
          type="password"
          value={mistralApiKey}
          onChange={(event) => setMistralApiKey(event.target.value.trim())}
          placeholder={t("onboarding.rehaul.provider.apiKeyPlaceholder")}
          autoComplete="off"
          spellCheck={false}
        />
      </div>
    </SettingsPanelRow>
  );
}
