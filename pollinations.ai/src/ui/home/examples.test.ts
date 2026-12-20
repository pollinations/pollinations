import { describe, expect, it } from "vitest";
import { examples, featuredVideo, homePrices, videoSearch } from "./examples";

describe("homepage examples", () => {
    it("quotes one image and a full clip, using the text-to-video rate", () => {
        const prices = homePrices([
            {
                name: featuredVideo.model,
                paid_only: true,
                pricing: {
                    currency: "pollen",
                    completionVideoSeconds: "0.025",
                    completionVideoEditSeconds: "0.08",
                },
            },
            {
                name: "black-forest-labs/flux.1-schnell",
                paid_only: false,
                pricing: { currency: "pollen", completionImageTokens: "0.003" },
            },
        ]);
        expect(prices).toMatchObject([
            { cost: "$0.003", eligibility: "Quest or paid" },
            { cost: "$0.125", eligibility: "Paid only" },
        ]);
    });

    it("does not advertise a missing or invalid rate as free", () => {
        for (const rate of [undefined, "", "unavailable", "-1"]) {
            expect(
                homePrices([
                    {
                        name: featuredVideo.model,
                        paid_only: true,
                        pricing:
                            rate === undefined
                                ? undefined
                                : {
                                      currency: "pollen",
                                      completionVideoSeconds: rate,
                                  },
                    },
                ]),
            ).toEqual([]);
        }
    });

    it("opens the same request in the Playground and each code example", () => {
        const { model, duration, prompt, task } = videoSearch;
        for (const code of [
            examples.cURL,
            examples.JavaScript,
            examples.Python,
        ]) {
            const url = new URL(code.match(/https:\/\/[^"']+/)?.[0] ?? "");
            expect(decodeURIComponent(url.pathname)).toBe(`/${task}/${prompt}`);
            expect(url.searchParams.get("model")).toBe(model);
            expect(url.searchParams.get("duration")).toBe(duration);
        }
        expect(examples.CLI).toContain(`gen ${task} "${prompt}"`);
        expect(examples.CLI).toContain(`--model ${model}`);
        expect(examples.CLI).toContain(`--duration ${duration}`);
    });
});
