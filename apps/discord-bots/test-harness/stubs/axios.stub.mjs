// axios stub for the bot-cap wiring tests: counts provider calls so the test
// can prove the 11th mention from one user spends nothing on the shared org
// key once the cap is in place.

globalThis.__stubProviderCalls = globalThis.__stubProviderCalls ?? {
    text: 0,
    image: 0,
    publish: 0,
};

export default {
    async post(url) {
        if (String(url).includes("/v1/chat/completions")) {
            globalThis.__stubProviderCalls.text += 1;
            return {
                status: 200,
                data: { choices: [{ message: { content: "stub reply" } }] },
            };
        }
        throw new Error(`Unexpected axios.post URL: ${url}`);
    },
    async get(_url) {
        globalThis.__stubProviderCalls.image += 1;
        return {
            status: 200,
            data: new ArrayBuffer(4),
        };
    },
};
