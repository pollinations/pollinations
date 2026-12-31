import { Alert, InlineLink, LayersIcon } from "@pollinations/ui";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import type { AccountBalance } from "../../hooks/use-account-balance.ts";

/**
 * Folded, a credit banner shares the menu button's row (top-3, h-10) instead of
 * sitting under it, so the page starts higher too. Only at the top of the page,
 * or it would cover the outage banner above it: right after the shell's hidden
 * h1, or first on Help, which has its own h1 and no space above.
 * Not a card, so on phones it keeps the button's 12px from the right edge too.
 */
export const CREDIT_BANNER_PLACEMENT =
    "max-lg:[h1+&]:-mt-[3.25rem] max-lg:[h1+&]:ml-14 max-lg:first:mt-3 max-lg:first:ml-14 max-sm:mr-3";

/** The limit, worded once for both banners that show it. */
export const RequestLimitText: FC<{ requestLimit: number }> = ({
    requestLimit,
}) => (
    <>
        <strong className="font-semibold text-theme-text-strong">
            {`You can run up to ${requestLimit} paid requests at the same time.`}
        </strong>{" "}
        Buying a credit pack ($2 or more) removes this limit for good.
    </>
);

/** Shown until the account tops up, which lifts its request limit for good. */
export const RequestLimitBanner: FC<Pick<AccountBalance, "requestLimit">> = ({
    requestLimit,
}) =>
    requestLimit ? (
        <Alert className={CREDIT_BANNER_PLACEMENT}>
            {/* Laid out like the advisory banner's icon, in the text colour:
                a heads-up about running several at once, not a warning. */}
            <div className="flex items-start gap-2">
                <LayersIcon
                    className="mt-0.5 h-4 w-4 shrink-0"
                    aria-hidden="true"
                />
                <p>
                    <RequestLimitText requestLimit={requestLimit} />{" "}
                    <InlineLink
                        as={Link}
                        to="/pollen"
                        hash="buy-pollen"
                        external={false}
                    >
                        Top up
                    </InlineLink>
                </p>
            </div>
        </Alert>
    ) : null;
