import { statSync } from "node:fs";
import { expect } from "vitest";

/** Asserts the owner-only mode the CLI writes for secrets. Windows stores no
 * permission bits (chmod only toggles read-only), so there is nothing to check. */
export function expectOwnerOnly(path: string, mode = 0o600) {
    if (process.platform === "win32") return;
    expect(statSync(path).mode & 0o777).toBe(mode);
}
