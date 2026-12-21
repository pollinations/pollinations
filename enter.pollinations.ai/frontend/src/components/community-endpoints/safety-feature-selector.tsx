import { InfoTip, InlineLink } from "@pollinations/ui";
import { AuthAccessItem } from "@pollinations/ui/auth";
import { SAFETY_FEATURES, type SafetyFeature } from "@shared/schemas/safety.ts";

import {
    formatSafetyPrice,
    SAFETY_GROUPS,
    SAFETY_OPTIONS,
} from "../../lib/safety-options.ts";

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
                    text="Selected checks run on every text prompt and callers can't turn them off. Embedding inputs and transcription prompts aren't checked. Checks grouped with one price share one charge."
                />
            </div>
            <p className="text-sm text-theme-text-muted">
                Callers pay for selected checks on top of the model price, from
                paid balance only, even when a check blocks the prompt. You pay
                the safety fee when you call your own model or agent too. Our{" "}
                <InlineLink href="https://pollinations.ai/terms">
                    Terms of Service
                </InlineLink>{" "}
                apply to every request.
            </p>
            {/* Checks on one line share one scan, so the line carries one price. */}
            <div className="space-y-3">
                {SAFETY_GROUPS.map(({ title, features }) => (
                    <div
                        key={title}
                        className="flex items-center justify-between gap-4"
                    >
                        <ul
                            aria-label={title}
                            className="grid gap-x-6 gap-y-2 sm:grid-cols-[13rem_auto]"
                        >
                            {features.map((feature) => (
                                <AuthAccessItem
                                    key={feature}
                                    checked={value.includes(feature)}
                                    disabled={disabled}
                                    onChange={() => toggle(feature)}
                                    info={
                                        <InfoTip
                                            text={
                                                SAFETY_OPTIONS[feature]
                                                    .description
                                            }
                                            label={`${SAFETY_OPTIONS[feature].label} information`}
                                        />
                                    }
                                >
                                    {SAFETY_OPTIONS[feature].label}
                                </AuthAccessItem>
                            ))}
                        </ul>
                        <span className="shrink-0 font-mono text-xs text-theme-text-muted">
                            +{formatSafetyPrice(features)} /M chars
                        </span>
                    </div>
                ))}
            </div>
        </div>
    );
}
