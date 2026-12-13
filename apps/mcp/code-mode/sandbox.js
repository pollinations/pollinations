export const MAX_RESULT_CHARS = 32_768;

// Cut to at most `limit` UTF-16 units without splitting a surrogate pair: the
// limit is a budget for what crosses back to this Worker, and half of an astral
// character is not text (JSON.stringify would render it as a lone \uD83D).
export function cutAtCharacterBoundary(text, limit) {
    if (text.length <= limit) return text;
    const head = text.slice(0, limit);
    const last = head.charCodeAt(head.length - 1);
    return last >= 0xd800 && last <= 0xdbff ? head.slice(0, -1) : head;
}

// Fixed trusted runner executed by DynamicWorkerExecutor. Untrusted user code
// is placed in a separate ES module ("./user.js") and imported inside try/catch,
// so unbalanced braces or top-level throws cannot escape the sandbox caps.
export const BOUNDED_RUNNER = `async () => {
    console.log = console.warn = console.error = () => {};
    globalThis.pollinations = pollinations;
    // Same cut as the host, inlined: this function only exists in the sandbox.
    const cut = (value, limit) => {
        if (value.length <= limit) return value;
        const head = value.slice(0, limit);
        const last = head.charCodeAt(head.length - 1);
        return last >= 0xd800 && last <= 0xdbff ? head.slice(0, -1) : head;
    };
    try {
        const { default: run } = await import("./user.js");
        const text = JSON.stringify(await run());
        if (text === undefined) throw new Error("Return a JSON value from the code function");
        if (text.length > ${MAX_RESULT_CHARS}) throw new Error("Return at most ${MAX_RESULT_CHARS} characters of JSON");
        return text;
    } catch (error) {
        throw new Error(cut(String(error?.message ?? error), ${MAX_RESULT_CHARS}));
    }
}`;

// Isolate normalized user code in its own ES module. The assignment accepts a
// trailing `;` or comment, which codemode 0.5.6 keeps and `(async () => 1;)()`
// would reject, while unbalanced braces or top-level return statements fail
// compilation inside "./user.js" without breaking out of BOUNDED_RUNNER.
export function userModule(normalizedCode) {
    return `const __run =\n${normalizedCode}\n;\nexport default __run;\n`;
}
