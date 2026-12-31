import { Alert, InlineLink } from "@pollinations/ui";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import type { AccountBalance } from "../../hooks/use-account-balance.ts";
import {
    CREDIT_BANNER_PLACEMENT,
    RequestLimitText,
} from "./request-limit-banner.tsx";

/** Neither balance has credit to spend. Locked Quest balance cannot be spent. */
export const isOutOfCredit = ({
    tierBalance,
    packBalance,
    questPollenRestricted,
}: AccountBalance) =>
    packBalance <= 0 && (questPollenRestricted || tierBalance <= 0);

/** Point to ways to fund generation when neither balance has credit available. */
export const OutOfPollenBanner: FC<AccountBalance> = (balance) => {
    const { questPollenRestricted, requestLimit } = balance;
    if (!isOutOfCredit(balance)) return null;
    return (
        <Alert intent="advisory" className={CREDIT_BANNER_PLACEMENT}>
            {/* One line per point, each with its own bold lead. */}
            <p>
                <Lead>
                    {questPollenRestricted
                        ? "Your Quest balance is locked"
                        : "You’re out of credit"}
                </Lead>
                To make a generation request,{" "}
                <InlineLink
                    as={Link}
                    to="/pollen"
                    hash="buy-pollen"
                    external={false}
                >
                    top up your paid balance
                </InlineLink>{" "}
                or{" "}
                {questPollenRestricted ? (
                    <InlineLink
                        href="mailto:hello@pollinations.ai"
                        showIcon={false}
                    >
                        ask support to review your account
                    </InlineLink>
                ) : (
                    <InlineLink as={Link} to="/quests" external={false}>
                        complete a Quest
                    </InlineLink>
                )}
                .
            </p>
            {/* The same top-up lifts the request limit, so it shares the banner. */}
            {requestLimit ? (
                <p className="mt-1">
                    <RequestLimitText requestLimit={requestLimit} />
                </p>
            ) : null}
        </Alert>
    );
};

/** A point's bold lead, styled like the Alert's own title. */
const Lead: FC<{ children: string }> = ({ children }) => (
    <>
        <strong className="font-semibold text-theme-text-strong">
            {children}
        </strong>
        :{" "}
    </>
);
