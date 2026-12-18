// The docs app key registers /docs as its only sign-in redirect, so the docs
// remember the reader's page before sign-in and return there afterwards.
// Storage can be blocked (it then throws); that only skips the return.
// The docs page runs these functions' source, so they must stay self-contained.

/** Whether the page was saved; storage can be blocked or full. */
export function saveDocsReturn(
    getStorage: () => Storage,
    page: string,
): boolean {
    try {
        getStorage().setItem("ph-docs-return", page);
        return true;
    } catch {
        return false;
    }
}

/** Where to send the reader: now (access denied) or once the key arrives. */
export function takeDocsReturn(
    getStorage: () => Storage,
    search: string,
): { returnNow: string | null; returnAfterSignIn: string | null } {
    const params = new URLSearchParams(search);
    try {
        const storage = getStorage();
        const page =
            params.has("code") || params.has("error")
                ? storage.getItem("ph-docs-return")
                : null;
        storage.removeItem("ph-docs-return");
        // A denial brings no key, so nothing else would take the reader back.
        return params.has("error")
            ? { returnNow: page, returnAfterSignIn: null }
            : { returnNow: null, returnAfterSignIn: page };
    } catch {
        return { returnNow: null, returnAfterSignIn: null };
    }
}
