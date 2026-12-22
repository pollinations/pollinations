import {
    CardIcon,
    Chip,
    ShieldCheckIcon,
    SparklesIcon,
    SproutIcon,
    Tooltip,
} from "@pollinations/ui";
import { PaidChip, TierChip, WalletKindIcon } from "@pollinations/ui/wallet";
import {
    FREE_MODEL_LIMITS,
    FREE_MODEL_RPM,
    freeModelAccess,
} from "@shared/registry/free-model-limits.ts";
import type { ModelHealth } from "@shared/registry/model-info.ts";
import type { FC } from "react";
import { getHealthState, type HealthState } from "./model-query.ts";

export type BalanceAccess = "quest" | "paid" | "free";

type ModelStatusChipsProps = {
    showNew: boolean;
    showAlpha: boolean;
    alphaTooltip?: boolean;
    verified?: boolean;
};

type BalanceAccessChipProps = {
    access: BalanceAccess;
    freeModel?: boolean;
    className?: string;
    explanation?: string;
};

// The dot carries the colour; the text joins in only when there is a problem.
const healthStates = {
    healthy: {
        label: "Healthy",
        dot: "bg-intent-success-text",
        text: "text-theme-text-muted",
    },
    degraded: {
        label: "Degraded",
        dot: "bg-intent-warning-text",
        text: "text-intent-warning-text",
    },
    down: {
        label: "Down",
        dot: "bg-intent-danger-text",
        text: "text-intent-danger-text",
    },
    "low-sample": {
        label: "Low sample",
        dot: "bg-theme-text-muted/50",
        text: "text-theme-text-muted",
    },
    unknown: {
        label: "No data",
        dot: "border border-theme-text-muted",
        text: "text-theme-text-muted",
    },
} as const satisfies Record<HealthState, object>;

export function HealthDot({
    state,
    className,
}: {
    state: HealthState;
    className?: string;
}) {
    return (
        <span
            aria-hidden="true"
            className={`inline-flex items-center justify-center ${className ?? ""}`}
        >
            <span
                className={`size-2 rounded-full ${healthStates[state].dot}`}
            />
        </span>
    );
}

export function ModelHealthIcon() {
    return (
        <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            className="h-5 w-5"
            fill="currentColor"
        >
            {[6, 11, 16].map((height, index) => (
                <rect
                    key={height}
                    x={4 + index * 6}
                    y={20 - height}
                    width="4"
                    height={height}
                    rx="2"
                />
            ))}
        </svg>
    );
}

const healthNumber = new Intl.NumberFormat("en", {
    maximumFractionDigits: 1,
});

/** A dot rather than a tag, so it is not mistaken for the balance chip. */
export function ModelHealthStatus({
    health,
    community,
}: {
    health: ModelHealth;
    /** Community models and agents share one health window. */
    community: boolean;
}) {
    const rate = health.success_rate;
    const state = getHealthState(health);
    const { label, text } = healthStates[state];
    const period = community ? "last 7 days" : "last 24 hours";
    const count = `${health.requests} ${community ? "eligible " : ""}${health.requests === 1 ? "request" : "requests"}`;
    let sample = period;
    if (community) sample = `last ${count} · up to 7 days`;
    else if (state === "low-sample") sample = `${count} · ${period}`;
    // The text already names the state; the tooltip adds only the rest.
    const facts =
        rate == null || health.requests === 0
            ? period
            : `${healthNumber.format(rate)}% success · ${sample}`;

    return (
        <Tooltip
            content={facts}
            ariaLabel={`${label} · ${facts}`}
            tapEnabled
            displayContents
        >
            <span
                aria-hidden="true"
                className={`inline-flex shrink-0 items-center gap-1.5 text-xs font-medium ${text}`}
            >
                <HealthDot state={state} />
                {label}
            </span>
        </Tooltip>
    );
}

export const ModelStatusChips: FC<ModelStatusChipsProps> = ({
    showNew,
    showAlpha,
    alphaTooltip = true,
    verified = false,
}) => {
    if (!showNew && !showAlpha && !verified) return null;

    const alphaTooltipLabel = "Alpha model. Experimental and may be unstable.";

    return (
        <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
            {verified && (
                <Tooltip
                    triggerAs="span"
                    content="Published and run by Pollinations"
                    ariaLabel="Verified: published and run by Pollinations"
                    tapEnabled
                    displayContents
                >
                    <Chip size="sm" data-theme="accent">
                        <ShieldCheckIcon
                            aria-hidden="true"
                            className="size-3"
                        />
                        Verified
                    </Chip>
                </Tooltip>
            )}
            {showNew && (
                <Chip intent="info" size="sm">
                    New
                </Chip>
            )}
            {showAlpha &&
                (alphaTooltip ? (
                    <Tooltip
                        triggerAs="span"
                        content={
                            <span>
                                <strong className="font-semibold text-theme-text-strong">
                                    Alpha model
                                </strong>
                                . Experimental and may be unstable.
                            </span>
                        }
                        ariaLabel={alphaTooltipLabel}
                        tapEnabled
                        displayContents
                    >
                        <Chip intent="alpha" size="sm">
                            Alpha
                        </Chip>
                    </Tooltip>
                ) : (
                    <Chip intent="alpha" size="sm">
                        Alpha
                    </Chip>
                ))}
        </span>
    );
};

export const ModelRateValue: FC<{
    value: string | number;
    unit: string;
}> = ({ value, unit }) => (
    <span className="pointer-events-auto inline-flex items-baseline gap-1 whitespace-nowrap">
        <span className="text-sm font-semibold leading-none tabular-nums text-theme-text-strong">
            {value}
        </span>
        <span className="text-xs font-normal text-theme-text-muted">
            {unit}
        </span>
    </span>
);

export const PerUserRateLimit: FC<{ value: number; shared?: boolean }> = ({
    value,
    shared,
}) => {
    const modelLimit = `This model allows ${value} requests per minute per account.`;
    const tooltipLabel = shared
        ? value < FREE_MODEL_RPM
            ? `${modelLimit} ${FREE_MODEL_LIMITS}`
            : FREE_MODEL_LIMITS
        : modelLimit;
    return (
        <Tooltip
            triggerAs="span"
            content={tooltipLabel}
            ariaLabel={tooltipLabel}
            className="pointer-events-auto shrink-0"
            tapEnabled
            displayContents
        >
            <ModelRateValue value={value} unit="RPM" />
        </Tooltip>
    );
};

const backupNotice =
    "Realtime backups always use paid balance. Other paid-only backups use paid balance when the shared daily Quest budget cannot cover them.";

const freeIcons = { quest: SproutIcon, paid: CardIcon, free: SparklesIcon };

export const BalanceAccessChip: FC<BalanceAccessChipProps> = ({
    access,
    className,
    freeModel,
    explanation = freeModel ? freeModelAccess(access === "paid") : undefined,
}) => {
    const tooltipLabel =
        access === "free"
            ? "Free to use."
            : access === "paid"
              ? "Uses paid balance only."
              : `Uses Quest balance first, then paid balance if needed. ${backupNotice}`;
    const tooltipContent =
        access === "free" ? (
            <span>
                <strong className="font-semibold text-theme-text-strong">
                    Free
                </strong>{" "}
                to use.
            </span>
        ) : access === "paid" ? (
            <span className="inline-flex flex-wrap items-center gap-1">
                <WalletKindIcon kind="paid" />
                <strong className="font-semibold text-theme-text-strong">
                    Paid balance
                </strong>{" "}
                only.
            </span>
        ) : (
            <span className="inline-flex flex-wrap items-center gap-1">
                Uses <WalletKindIcon kind="tier" />
                <strong className="font-semibold text-theme-text-strong">
                    Quest balance
                </strong>{" "}
                first, then <WalletKindIcon kind="paid" />
                <strong className="font-semibold text-theme-text-strong">
                    paid balance
                </strong>{" "}
                if needed. {backupNotice}
            </span>
        );

    const FreeIcon = freeIcons[access];
    const chip =
        freeModel || access === "free" ? (
            <Chip intent="free" size="sm" className={className}>
                <FreeIcon className="h-3.5 w-3.5 shrink-0" />
                Free
            </Chip>
        ) : access === "paid" ? (
            <PaidChip size="sm" className={className}>
                <WalletKindIcon kind="paid" />
                Paid
            </PaidChip>
        ) : (
            <TierChip size="sm" className={className}>
                <WalletKindIcon kind="tier" />
                Quest
            </TierChip>
        );

    return (
        <Tooltip
            triggerAs="span"
            content={explanation ?? tooltipContent}
            ariaLabel={explanation ?? tooltipLabel}
            maxWidth={340}
            className="pointer-events-auto shrink-0"
            tapEnabled
            displayContents
        >
            {chip}
        </Tooltip>
    );
};
