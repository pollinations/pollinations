import { Alert, InlineLink, LayersIcon } from "@pollinations/ui";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import type { AccountBalance } from "../../hooks/use-account-balance.ts";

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
        // Placed like the out-of-credit banner when it is the page's first item.
        <Alert className="max-lg:first:-mt-[3.25rem] max-lg:first:ml-14 max-sm:mr-3">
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
