import { Alert, InlineLink } from "@pollinations/ui";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import type { AccountBalance } from "../../hooks/use-account-balance.ts";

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
        // Folded, it shares the menu button's row (top-3, h-10) instead of
        // sitting under it, so the page starts higher too; only as the
        // page's first item, or it would cover the outage banner above it.
        // Not a card, so on phones it keeps the button's 12px from the right
        // edge too.
        <Alert
            intent="advisory"
            className="max-lg:first:-mt-[3.25rem] max-lg:first:ml-14 max-sm:mr-3"
        >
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
                    <Lead>{`Up to ${requestLimit} requests at once`}</Lead>
                    your first top-up lifts this limit.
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
