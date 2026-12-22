import coreModules from "@cloudflare/computer/shell/core";

// @cloudflare/computer 0.11.4 bundles just-bash. When `read`, `mapfile`, or
// command substitution puts raw UTF-8 bytes into a variable, decode them before
// a later command encodes the variable as text again. These anchors refer to
// the shipped bundle. The byte tests in index.test.ts cover the affected paths.
const PATCHES: [string, string][] = [
    // read: decode the collected line before splitting it into variables.
    [
        "b5===`\n`&&v2.endsWith(`\n`)&&(v2=v2.slice(0,-1));",
        "b5===`\n`&&v2.endsWith(`\n`)&&(v2=v2.slice(0,-1));v2=textFromBytes(v2);",
    ],
    // mapfile: decode each line before it becomes an array element.
    [
        '"string_length");f3.push(y)};',
        '"string_length");f3.push(textFromBytes(y))};',
    ],
    // Command substitution has a fast path and two general exit paths.
    [
        'e3.state.bashPid=s4,c4.stdout.replace(/\\n+$/,"")',
        'e3.state.bashPid=s4,textFromBytes(c4.stdout).replace(/\\n+$/,"")',
    ],
    [
        'let m3=h5.stdout.replace(/\\n+$/,"");',
        'let m3=textFromBytes(h5.stdout).replace(/\\n+$/,"");',
    ],
    [
        'let p3=h5.stdout.replace(/\\n+$/,"");',
        'let p3=textFromBytes(h5.stdout).replace(/\\n+$/,"");',
    ],
];

const DECODE_UTF8 = `
// Decodes a byte string as UTF-8; text or invalid UTF-8 stays unchanged.
function textFromBytes(value) {
  if (!/[\\x80-\\xff]/.test(value) || /[^\\x00-\\xff]/.test(value)) return value;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(value, (char) => char.charCodeAt(0)),
    );
  } catch {
    return value;
  }
}
`;

function patchShell(source: string): string {
    let patched = source;
    for (const [from, to] of PATCHES) {
        if (patched.split(from).length !== 2) {
            throw new Error(`computer shell patch no longer applies: ${from}`);
        }
        patched = patched.replace(from, () => to);
    }
    return patched + DECODE_UTF8;
}

// Passed after the core modules, so it replaces the bundled shell.js.
export const shellBytesFix = {
    "shell.js": { js: patchShell(coreModules["shell.js"].js) },
};
