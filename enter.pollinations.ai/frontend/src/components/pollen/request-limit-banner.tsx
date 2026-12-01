import { Alert, InlineLink } from "@pollinations/ui";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import type { AccountBalance } from "../../hooks/use-account-balance.ts";

/** Shown until the account tops up, which lifts its request limit for good. */
export const RequestLimitBanner: FC<Pick<AccountBalance, "requestLimit">> = ({
    requestLimit,
}) =>
    requestLimit ? (
        // Placed like the out-of-credit banner when it is the page's first item.
        <Alert className="max-lg:first:-mt-[3.25rem] max-lg:first:ml-14 max-sm:mr-3">
            <strong className="font-semibold">
                Running more than {requestLimit} requests at once?
            </strong>{" "}
            Top up once to lift the limit.{" "}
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
