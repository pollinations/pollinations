import {
    AccountIcon,
    BotIcon,
    CopyField,
    EyeOffIcon,
    FileIcon,
    InfoTip,
    KeyIcon,
    ShieldCheckIcon,
    TargetIcon,
    WarningIcon,
} from "@pollinations/ui";
import { ModelBrandIcon } from "@pollinations/ui/gen";
import { SAFETY_FEATURES, type SafetyFeature } from "@shared/schemas/safety.ts";
import type { FC, ReactNode } from "react";
import {
    formatSafetyMax,
    formatSafetyPrice,
    SAFETY_GROUPS,
    SAFETY_OPTIONS,
} from "../../lib/safety-options.ts";
import { CatalogCard } from "../catalog-card.tsx";
import { LedgerLabel, LedgerPriceValue } from "./price-badge.tsx";

// Every check runs on Amazon Bedrock Guardrails.
const AWS = { publisher: "AWS" };

type Icon = FC<{ className?: string }>;

const CHECK_ICONS: Record<SafetyFeature, Icon> = {
    privacy: AccountIcon,
    secrets: KeyIcon,
    sexual: EyeOffIcon,
    violence: WarningIcon,
    shield: TargetIcon,
};

const PriceRow: FC<{
    Icon: Icon;
    label: string;
    value: string;
    unit: string;
}> = ({ Icon, label, value, unit }) => (
    <div className="grid col-span-full grid-cols-subgrid items-center py-0.5">
        <LedgerLabel Icon={Icon} label={label} />
        <LedgerPriceValue value={value} />
        <span className="whitespace-nowrap text-xs text-theme-text-muted">
            {unit}
        </span>
    </div>
);

const Legend: FC<{
    Icon: FC<{ className?: string }>;
    children: ReactNode;
}> = ({ Icon, children }) => (
    <p className="flex items-start gap-1.5">
        <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>{children}</span>
    </p>
);

export const SafetyCheckList: FC = () => (
    <div className="flex flex-col gap-3">
        <div className="px-1 text-[13px] leading-snug text-theme-text-muted">
            <Legend Icon={WarningIcon}>
                Checks read input text only. They can miss harmful content or
                flag harmless text. Only the latest 50,000 characters, across up
                to 25 text parts, are checked.
            </Legend>
        </div>
        <div className="@container flex flex-col gap-3 [--catalog-price-width:21rem]">
            {SAFETY_GROUPS.map(({ title, summary, features }) => (
                <CatalogCard
                    key={title}
                    logo={
                        <ModelBrandIcon
                            model={AWS}
                            className="h-8 w-8 opacity-55 text-ink-900"
                        />
                    }
                    title={
                        <span className="font-medium leading-tight text-theme-text-strong">
                            {title}
                        </span>
                    }
                    price={
                        <div className="grid w-full grid-cols-[6.5rem_10ch_minmax(0,1fr)] gap-x-1 min-[480px]:grid-cols-[8rem_10ch_4rem]">
                            <PriceRow
                                Icon={ShieldCheckIcon}
                                label={
                                    features.length > 1
                                        ? "One or both"
                                        : "Check"
                                }
                                value={formatSafetyPrice(features)}
                                unit="/M chars"
                            />
                            <PriceRow
                                Icon={FileIcon}
                                label="Max"
                                value={formatSafetyMax(features)}
                                unit="/request"
                            />
                        </div>
                    }
                    copy={
                        features.length > 1
                            ? {
                                  value: features.join(","),
                                  label: `Copy ID for both: ${features.join(",")}`,
                              }
                            : undefined
                    }
                    status={
                        features.length > 1 && (
                            <span className="text-xs text-theme-text-muted">
                                turns on both
                            </span>
                        )
                    }
                >
                    <p className="text-sm text-theme-text-muted">{summary}</p>
                    <ul className="mt-1 flex flex-col gap-2">
                        {features.map((feature) => {
                            const CheckIcon = CHECK_ICONS[feature];
                            return (
                                <li
                                    key={feature}
                                    className="flex flex-wrap items-center gap-x-2 gap-y-1"
                                >
                                    <CheckIcon className="h-4 w-4 shrink-0 text-theme-text-muted" />
                                    <span className="text-sm font-medium text-theme-text-strong">
                                        {SAFETY_OPTIONS[feature].label}
                                    </span>
                                    <InfoTip
                                        text={
                                            SAFETY_OPTIONS[feature].description
                                        }
                                        label={`${SAFETY_OPTIONS[feature].label} information`}
                                    />
                                    <div className="w-fit">
                                        <CopyField
                                            size="sm"
                                            value={feature}
                                            label={`Copy ID ${feature}`}
                                        />
                                    </div>
                                </li>
                            );
                        })}
                    </ul>
                </CatalogCard>
            ))}
        </div>
        <div className="space-y-2 px-1 text-[13px] leading-snug text-theme-text-muted">
            <Legend Icon={ShieldCheckIcon}>
                <strong>IDs:</strong> put them in <code>safe</code>, separated
                by commas, e.g. <code>safe=privacy,sexual</code>, or in the{" "}
                <code>Pollinations-Safe</code> header. Shortcuts:{" "}
                <code>true</code> = <code>privacy,secrets</code>,{" "}
                <code>nsfw</code> = <code>sexual,violence</code>.
            </Legend>
            <Legend Icon={BotIcon}>
                <strong>Required checks:</strong> a model or agent with a{" "}
                <strong>checks</strong> chip runs its publisher’s checks on
                every text prompt, at these prices. Embedding inputs and
                transcription prompts aren’t checked.
            </Legend>
            <Legend Icon={FileIcon}>
                <strong>/M chars:</strong> per million characters, billed per
                started 1,000. <strong>Max</strong> is the highest safety fee
                for each group on one request; all five checks together cost at
                most {formatSafetyMax(SAFETY_FEATURES)}. The caller pays, on top
                of the model price, even when a check blocks the prompt.
            </Legend>
        </div>
    </div>
);
