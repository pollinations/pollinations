import { InfoTip, InlineLink } from "@pollinations/ui";
import { AuthAccessItem } from "@pollinations/ui/auth";
import { SAFETY_FEATURES, type SafetyFeature } from "@shared/schemas/safety.ts";

import { formatSafetyPrice, SAFETY_OPTIONS } from "../../lib/safety-options.ts";

export function SafetyFeatureSelector({
    value,
    disabled = false,
    onChange,
}: {
    value: SafetyFeature[];
    disabled?: boolean;
    onChange: (value: SafetyFeature[]) => void;
}) {
    function toggle(feature: SafetyFeature): void {
        const selected = new Set(value);
        if (selected.has(feature)) selected.delete(feature);
        else selected.add(feature);
        onChange(SAFETY_FEATURES.filter((item) => selected.has(item)));
    }

    return (
        <div className="space-y-3">
            <div className="flex items-center gap-1">
                <h3 className="font-body text-sm font-semibold leading-5 text-theme-text-strong">
                    Safety
                </h3>
                <InfoTip
                    label="About safety checks"
                    tapEnabled
                    text="Selected checks run on every text prompt, and callers can't turn them off. Callers pay the fee on top of the model price, even when a check blocks the prompt. You pay it on your own calls too. Embedding inputs and transcription prompts aren't checked."
                />
            </div>
            <ul className="grid gap-x-6 sm:grid-cols-2">
                {SAFETY_FEATURES.map((feature) => (
                    <AuthAccessItem
                        key={feature}
                        checked={value.includes(feature)}
                        disabled={disabled}
                        onChange={() => toggle(feature)}
                        info={
                            <InfoTip
                                text={SAFETY_OPTIONS[feature].description}
                                label={`${SAFETY_OPTIONS[feature].label} information`}
                            />
                        }
                    >
                        {SAFETY_OPTIONS[feature].label}
                    </AuthAccessItem>
                ))}
            </ul>
            <p className="text-sm text-theme-text-muted" aria-live="polite">
                {value.length > 0 ? (
                    <>
                        Adds{" "}
                        <strong className="font-semibold text-theme-text-strong">
                            {formatSafetyPrice(value)}
                        </strong>{" "}
                        /M chars
                    </>
                ) : (
                    "No safety fee"
                )}
                {" · "}
                {/* A new tab keeps the unsaved form. */}
                <InlineLink href="/models?category=safety" external>
                    See prices
                </InlineLink>
            </p>
        </div>
    );
}
