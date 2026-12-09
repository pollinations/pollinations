import { InfoTip, InlineLink } from "@pollinations/ui";
import { AuthAccessItem } from "@pollinations/ui/auth";
import { pricePublisherScan } from "@shared/registry/safety-pricing.ts";
import { SAFETY_FEATURES, type SafetyFeature } from "@shared/schemas/safety.ts";

import { SAFETY_OPTIONS } from "../../lib/safety-options.ts";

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

    const unitPrice = pricePublisherScan(value, 1000).price;
    return (
        <div className="space-y-3">
            <div className="space-y-1">
                <p className="font-body text-sm font-semibold leading-5 text-theme-text-strong">
                    Platform rules
                </p>
                <p className="font-body text-sm text-theme-text-muted">
                    Every request must follow our{" "}
                    <InlineLink
                        href="https://pollinations.ai/terms"
                        showIcon={false}
                    >
                        Terms of Service
                    </InlineLink>
                    . This includes the bans on pornography, child sexual abuse
                    material, and nonconsensual deepfakes.
                </p>
            </div>
            <div className="space-y-1">
                <p className="font-body text-sm font-semibold leading-5 text-theme-text-strong">
                    Additional prompt filters
                </p>
                <p className="font-body text-sm text-theme-text-muted">
                    Selected checks run on incoming text for every caller.
                </p>
            </div>
            <ul
                aria-label="Additional prompt filters"
                className="grid gap-x-4 gap-y-3"
                style={{
                    gridTemplateColumns:
                        "repeat(auto-fit, minmax(min(100%, 16rem), 1fr))",
                }}
            >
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
            <p className="font-body text-sm text-theme-text-muted">
                {unitPrice
                    ? `$${unitPrice} per 1,000 characters checked, rounded up. The request payer covers the scan even if it blocks the prompt. Fully cached checks cost $0.`
                    : "No extra scan fee for these settings."}
            </p>
        </div>
    );
}
