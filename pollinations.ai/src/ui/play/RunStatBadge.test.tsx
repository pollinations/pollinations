import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { RunStatBadge } from "./RunStatBadge";

it("keeps measured time when an agent has no paid run history", () => {
    const props = {
        agentName: "Floret",
        paidOnly: false,
        pricingHref: "/models",
        time: "1s",
    };
    const missing = renderToStaticMarkup(<RunStatBadge {...props} />);
    expect(missing).toContain("Price history unavailable");
    expect(missing).toContain("1s");
    expect(missing).not.toContain("Median cost");
    const measured = renderToStaticMarkup(
        <RunStatBadge {...props} cost="$0.0013" />,
    );
    expect(measured).toContain("Typical Floret run");
    expect(measured).toContain("last 7 days");
    expect(measured).not.toContain("Price history unavailable");
});
