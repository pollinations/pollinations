import { Alert, InlineLink } from "@pollinations/ui";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import type { AccountBalance } from "../../hooks/use-account-balance.ts";

/** The limit, worded once for both banners that show it. */
export const RequestLimitText: FC<{ requestLimit: number }> = ({
    requestLimit,
}) => (
    <>
        <strong className="font-semibold text-theme-text-strong">
            {`You can run up to ${requestLimit} requests at the same time:`}
        </strong>{" "}
        your first credit top-up removes this limit for good.
    </>
);

/** Shown until the account tops up, which lifts its request limit for good. */
export const RequestLimitBanner: FC<Pick<AccountBalance, "requestLimit">> = ({
    requestLimit,
}) =>
    requestLimit ? (
        // Placed like the out-of-credit banner when it is the page's first item.
        <Alert className="max-lg:first:-mt-[3.25rem] max-lg:first:ml-14 max-sm:mr-3">
            <RequestLimitText requestLimit={requestLimit} />{" "}
            <InlineLink
                as={Link}
                to="/pollen"
                hash="buy-pollen"
                external={false}
            >
                Top up
            </InlineLink>
        </Alert>
    ) : null;
