import { bloom } from "./bloom.js";
import { claudeCode } from "./claude-code.js";
import { codex } from "./codex.js";
import { cursor } from "./cursor.js";
import { dsh } from "./dsh.js";
import { hermes } from "./hermes.js";
import { openclaw } from "./openclaw.js";
import { opencode } from "./opencode.js";
import { pi } from "./pi.js";
import { prime } from "./prime.js";
import { tgpt } from "./tgpt.js";
import type { HarnessAdapter } from "./types.js";
import { vibe } from "./vibe.js";

export const HARNESSES: HarnessAdapter[] = [
    bloom,
    claudeCode,
    codex,
    cursor,
    dsh,
    hermes,
    opencode,
    openclaw,
    pi,
    prime,
    tgpt,
    vibe,
];
