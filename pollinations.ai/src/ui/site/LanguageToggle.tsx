import { Button } from "@pollinations/ui";
import { useI18n } from "../../i18n";

/**
 * Two-state language switch, in the same quiet surface style as the other
 * header controls. It shows the language you would switch to, so the next
 * click is obvious.
 */
export function LanguageToggle() {
    const { locale, setLocale, t } = useI18n();
    const next = locale === "en" ? "zh-CN" : "en";
    return (
        <Button
            type="button"
            intent="surface"
            size="sm"
            className="h-9 shrink-0 px-3"
            aria-label={t("language.switch")}
            title={t("language.switch")}
            onClick={() => setLocale(next)}
        >
            {next === "zh-CN" ? "中文" : "EN"}
        </Button>
    );
}
