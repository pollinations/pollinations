import { mkdirSync, statSync } from "node:fs";
import { dirname, sep } from "node:path";
import { fail } from "./output.js";

/**
 * Fail with a CLI error if `path` is empty or an existing directory, then make
 * sure its parent exists. The output-side twin of `requireFile`.
 *
 * Call this before a paid request runs: generation is billed before the
 * response is saved, so a destination that cannot hold a file has to be
 * rejected here rather than at `writeFileSync`. Creating the parent directory
 * alone was not enough — an existing directory at the output path itself
 * slipped through and failed only after the request had been paid for.
 */
export const prepareOutputPath = (path: string): void => {
    if (!path.trim()) fail("Cannot write to an empty output path");
    // A trailing separator names a directory even when it does not exist
    // yet, so statSync alone would let it through to the final write.
    if (path.endsWith(sep) || (sep === "\\" && path.endsWith("/")))
        fail(`Cannot write to ${path}: it is a directory, not a file`);
    try {
        const stats = statSync(path, { throwIfNoEntry: false });
        if (stats?.isDirectory())
            fail(`Cannot write to ${path}: it is a directory, not a file`);
        mkdirSync(dirname(path), { recursive: true });
    } catch (error) {
        fail(`Cannot prepare output path ${path}`, error);
    }
};
