#!/usr/bin/env node
import * as util from "node:util";

// parseEnv arrived in Node.js 20.12, the oldest version the CLI runs on. Older
// ones fail while loading the CLI's static imports, so check before that.
if (!util.parseEnv) {
    console.error(
        `polli needs Node.js 20.12 or newer, but this is ${process.version}. Update Node.js, then run: npm install -g @pollinations/cli@latest`,
    );
    process.exit(1);
}
await import("../dist/index.js");
