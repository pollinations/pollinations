import { Dropdown, InfoTip, InlineLink } from "@pollinations/ui";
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
            <div className="flex items-center gap-1">
                <h3 className="font-body text-sm font-semibold leading-5 text-theme-text-strong">
                    Prompt safety
                </h3>
                <Dropdown
                    portalled={false}
                    className="max-w-64 px-3 py-2 text-xs text-theme-text-base"
                    trigger={() => (
                        <button
                            type="button"
                            aria-label="About prompt safety"
                            className="polli-control ml-1 inline-flex h-4 w-4 cursor-help items-center justify-center rounded-full bg-surface-menu text-[10px] font-bold text-theme-text-muted"
                        >
                            i
                        </button>
                    )}
                >
                    Our{" "}
                    <InlineLink
                        href="https://pollinations.ai/terms"
                        showIcon={false}
                    >
                        Terms of Service
                    </InlineLink>{" "}
                    apply to every request. Choose any extra checks to run on
                    incoming text.
                </Dropdown>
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
