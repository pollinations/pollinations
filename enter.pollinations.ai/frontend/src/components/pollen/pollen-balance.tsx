import {
    CardIcon,
    CopyButton,
    CopyStateIcon,
    cn,
    InfoTip,
    InlineLink,
    LockIcon,
    MailIcon,
    ReceiptIcon,
    RefreshIcon,
    SproutIcon,
    Surface,
    WalletIcon,
} from "@pollinations/ui";
import { WalletBalanceCard } from "@pollinations/ui/wallet";
import { AUTO_TOP_UP_THRESHOLD_POLLEN } from "@shared/billing/auto-top-up.ts";
import { type PollenPackKey, SERVICE_FEE_NAME } from "@shared/pollen-packs.ts";
import { Link } from "@tanstack/react-router";
import { type FC, type ReactNode, useState } from "react";
import type { BillingOverview } from "../../backend-types.ts";
import { formatUsd } from "./format-usd.ts";
import { PaymentTrustBadge } from "./payment-trust-badge.tsx";
import { TopUpPanel } from "./top-up-panel.tsx";

type PollenBalanceProps = {
    tierBalance: number;
    packBalance: number;
    questPollenRestricted?: boolean;
    paidWeek?: number;
    tierWeek?: number;
    /** Only the two balance cards: no total row, no "how it works" footer. */
    compact?: boolean;
};

const BALANCE_DISPLAY_EPSILON = 0.0001;
export const BALANCE_PRECISION_OPTIONS = [undefined, 4, 6, 8, 10] as const;
export type BalancePrecision = (typeof BALANCE_PRECISION_OPTIONS)[number];
export const TERMS_URL = "https://pollinations.ai/terms";
export const REFUND_POLICY_URL = "https://pollinations.ai/refunds";

export function nextBalancePrecision(
    current: BalancePrecision,
): BalancePrecision {
    const index = BALANCE_PRECISION_OPTIONS.indexOf(current);
    return BALANCE_PRECISION_OPTIONS[
        (index + 1) % BALANCE_PRECISION_OPTIONS.length
    ];
}

function normalizeDisplayBalance(value: number, precision?: number): number {
    const threshold =
        precision === undefined ? BALANCE_DISPLAY_EPSILON : 10 ** -precision;
    return Math.abs(value) < threshold ? 0 : value;
}

const TooltipList: FC<{
    title: string;
    icon: ReactNode;
    items: string[];
    earned?: number;
}> = ({ title, icon, items, earned }) => (
    <span className="block leading-snug">
        <span className="flex items-center gap-1 font-semibold text-ink-900">
            {title}
            {icon}
        </span>
        <ul className="mt-1.5 space-y-1 text-ink-700">
            {items.map((item) => (
                <li key={item} className="flex gap-1.5">
                    <span aria-hidden="true">•</span>
                    <span>{item}</span>
                </li>
            ))}
        </ul>
        {earned !== undefined && earned > 0 && (
            <span className="mt-2 block border-t border-divider pt-1.5 text-intent-success-text font-semibold">
                +{formatUsd(earned)}{" "}
                <span className="font-medium text-theme-text-muted">
                    earned past 7d
                </span>
            </span>
        )}
    </span>
);

export const PollenBalance: FC<PollenBalanceProps> = ({
    tierBalance,
    packBalance,
    questPollenRestricted = false,
    paidWeek = 0,
    tierWeek = 0,
    compact = false,
}) => {
    const [precision, setPrecision] = useState<BalancePrecision>(undefined);
    const displayTierBalance = normalizeDisplayBalance(tierBalance, precision);
    const displayPaidBalance = normalizeDisplayBalance(packBalance, precision);
    const totalPollen = normalizeDisplayBalance(
        (questPollenRestricted ? 0 : displayTierBalance) + displayPaidBalance,
        precision,
    );
    const totalWeek = normalizeDisplayBalance(
        paidWeek + (questPollenRestricted ? 0 : tierWeek),
    );
    const formatBalance = (value: number) => formatUsd(value, precision);

    return (
        <div className="flex flex-col gap-3">
            {/* Twin headline numbers: Paid + Quest as tinted cards */}
            <div className="grid grid-cols-2 gap-3">
                <WalletBalanceCard
                    kind="paid"
                    label="Paid"
                    value={formatBalance(displayPaidBalance)}
                    info={
                        <InfoTip
                            label="About Paid balance"
                            text={
                                <TooltipList
                                    title="Paid balance"
                                    icon={<CardIcon className="h-4 w-4" />}
                                    items={[
                                        "Top-ups you bought",
                                        "Earnings from paid-side spend in your apps",
                                        "Used for paid-only models, or when Quest balance can't cover",
                                    ]}
                                    earned={paidWeek}
                                />
                            }
                        />
                    }
                    footer={
                        paidWeek > 0 ? (
                            <>
                                +{formatUsd(paidWeek)}{" "}
                                <span className="font-medium text-theme-text-muted">
                                    / 7d
                                </span>
                            </>
                        ) : undefined
                    }
                />
                <WalletBalanceCard
                    kind="tier"
                    label="Quest"
                    value={
                        <span
                            className={
                                questPollenRestricted
                                    ? "text-theme-text-muted"
                                    : undefined
                            }
                        >
                            {formatBalance(displayTierBalance)}
                        </span>
                    }
                    info={
                        <InfoTip
                            label="About Quest balance"
                            text={
                                <TooltipList
                                    title="Quest balance"
                                    icon={<SproutIcon className="h-4 w-4" />}
                                    items={[
                                        "Earned from completing Quests",
                                        "Earnings credited from your apps",
                                        questPollenRestricted
                                            ? "Available after your account is verified"
                                            : "Used first for regular models, when it can cover",
                                    ]}
                                    earned={tierWeek}
                                />
                            }
                        />
                    }
                    footer={
                        !questPollenRestricted && tierWeek > 0 ? (
                            <>
                                +{formatUsd(tierWeek)}{" "}
                                <span className="font-medium text-theme-text-muted">
                                    / 7d
                                </span>
                            </>
                        ) : undefined
                    }
                />
            </div>

            {!compact && (
                <>
                    {/* Total + 7d earnings below */}
                    <Surface className="flex flex-col gap-3">
                        <div className="flex items-start justify-between gap-3">
                            <span className="text-sm font-bold uppercase tracking-wide text-theme-text-base pt-1">
                                {questPollenRestricted ? "Available" : "Total"}
                            </span>
                            <div className="flex flex-col items-end leading-tight">
                                <span className="text-2xl sm:text-3xl font-bold tabular-nums leading-none tracking-tight text-theme-text-strong">
                                    {formatBalance(totalPollen)}
                                </span>
                                {totalWeek > 0 && (
                                    <span className="mt-1 text-sm font-bold tabular-nums text-intent-success-text">
                                        +{formatUsd(totalWeek)}{" "}
                                        <span className="font-medium text-theme-text-muted">
                                            / 7d
                                        </span>
                                    </span>
                                )}
                            </div>
                        </div>
                        <button
                            type="button"
                            onClick={() =>
                                setPrecision(nextBalancePrecision(precision))
                            }
                            aria-label={`Balance precision: ${precision === undefined ? "Auto" : `${precision} decimals`}`}
                            className="self-start text-xs text-theme-text-muted hover:text-theme-text-strong"
                        >
                            Precision:{" "}
                            {precision === undefined ? "Auto" : precision}
                        </button>
                        {questPollenRestricted && (
                            <p className="flex items-start gap-1.5 text-xs leading-relaxed text-theme-text-muted">
                                <LockIcon
                                    aria-hidden="true"
                                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                                />
                                <span>
                                    <span className="font-semibold text-theme-text-strong">
                                        {formatBalance(displayTierBalance)}{" "}
                                        Quest balance locked.
                                    </span>{" "}
                                    Verification needed:{" "}
                                    <InlineLink
                                        href="/pollen#buy-pollen"
                                        tone="quiet"
                                        showIcon={false}
                                    >
                                        make your first purchase
                                    </InlineLink>{" "}
                                    or{" "}
                                    <InlineLink
                                        href="mailto:hello@pollinations.ai"
                                        tone="quiet"
                                        showIcon={false}
                                    >
                                        ask support to review your account
                                    </InlineLink>
                                    .
                                </span>
                            </p>
                        )}
                    </Surface>

                    {/* Footer: learn more */}
                    <Footnotes className="mt-2">
                        <p className="flex items-start gap-1.5">
                            <WalletIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span>
                                What you've purchased plus what you've earned.{" "}
                                <InlineLink
                                    as={Link}
                                    to="/news"
                                    hash="how-does-my-pollen-wallet-work"
                                    external={false}
                                >
                                    How it works
                                </InlineLink>
                            </span>
                        </p>
                    </Footnotes>
                </>
            )}
        </div>
    );
};

type BuyPollenPanelProps = {
    initialBilling: BillingOverview | null;
    /** Standalone /top-up: Stripe returns there, carrying the app link. */
    returnToTopUp?: { redirect?: string };
    /** Reload the wallet and billing after Top-up changed them. */
    onWalletChange?: () => void;
    initialPack?: PollenPackKey;
};

export const BuyPollenPanel: FC<BuyPollenPanelProps> = ({
    initialBilling,
    returnToTopUp,
    onWalletChange,
    initialPack,
}) => (
    <>
        {/* The packs and their choices in an inner card, the small print
            under it, as in every other section. */}
        <Surface variant="card">
            <TopUpPanel
                initialBilling={initialBilling}
                returnToTopUp={returnToTopUp}
                onWalletChange={onWalletChange}
                initialPack={initialPack}
            />
        </Surface>
        <Footnotes>
            {/* When auto top-up charges, stated before anyone turns it on.
                "Paid": quest credit doesn't trigger it. */}
            <p className="flex items-start gap-1.5">
                <RefreshIcon
                    aria-hidden="true"
                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                />
                <span>
                    Auto top-up buys its pack when your paid balance reaches{" "}
                    {formatUsd(AUTO_TOP_UP_THRESHOLD_POLLEN)}
                </span>
            </p>
            <p className="flex items-start gap-1.5">
                <ReceiptIcon
                    aria-hidden="true"
                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                />
                <span>
                    Prices include the {SERVICE_FEE_NAME.toLowerCase()}, plus
                    tax at payment
                </span>
            </p>
            <PaymentTrustBadge
                className="mt-0 pt-0"
                country={initialBilling?.ipCountry}
            />
        </Footnotes>
    </>
);

/**
 * The dashboard's footnote block: 8px between lines, 4px inset. The section's
 * own gap sets the space above it, as on every other page.
 */
export const Footnotes: FC<{ className?: string; children: ReactNode }> = ({
    className,
    children,
}) => (
    <div
        className={cn(
            "space-y-2 px-1 text-[13px] leading-snug text-theme-text-muted",
            className,
        )}
    >
        {children}
    </div>
);

/**
 * Who to ask and the terms of buying, in Billing on the Credits page. The
 * standalone top-up page says it in its footer instead.
 */
export const PaymentHelp: FC = () => (
    <p className="flex items-start gap-1.5">
        <MailIcon aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>
            Payment help:{" "}
            {/* The address, Terms and Refund wrap as one piece: on a phone
                the line breaks after "Payment help:", never inside. */}
            <span className="whitespace-nowrap">
                {/* Styled like Terms and Refund; a copy icon where theirs
                    has the arrow. */}
                <CopyButton
                    value="billing@pollinations.ai"
                    aria-label="Copy billing@pollinations.ai"
                    className="polli-link"
                    data-tone="accent"
                >
                    {(copied) => (
                        <>
                            billing@pollinations.ai
                            <CopyStateIcon
                                copied={copied}
                                aria-hidden="true"
                                className="polli-link-external-icon"
                            />
                        </>
                    )}
                </CopyButton>
                <LinkSeparator />
                <InlineLink href={TERMS_URL}>Terms</InlineLink>
                <LinkSeparator />
                <InlineLink href={REFUND_POLICY_URL}>Refund</InlineLink>
            </span>
        </span>
    </p>
);

/** A dot between links, with room around it. */
const LinkSeparator: FC = () => (
    <span aria-hidden="true" className="mx-2 text-theme-text-muted">
        ·
    </span>
);
