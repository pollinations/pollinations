import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { hasSshInclude, sshConfig } from "./ssh.js";

const INCLUDE = "Include ~/.pollinations/ssh/config";

describe("hasSshInclude", () => {
    it("finds the Include line in an LF config", () => {
        expect(hasSshInclude(`${INCLUDE}\nHost example\n`)).toBe(true);
    });

    it("finds the Include line in a CRLF config", () => {
        expect(hasSshInclude(`${INCLUDE}\r\nHost example\r\n`)).toBe(true);
    });

    it("does not mistake a different include for ours", () => {
        expect(hasSshInclude("Include ~/.ssh/other\n")).toBe(false);
        expect(hasSshInclude("")).toBe(false);
    });
});

describe("sshConfig", () => {
    it.skipIf(process.platform === "win32")(
        "passes a host name with shell syntax to the proxy unchanged",
        () => {
            const host = '$(echo a)`echo b`;echo c|"\\x.polli';
            const command = sshConfig("printf '%s\\n'")
                .match(/ProxyCommand (.*)/)?.[1]
                .replace("%h", host);
            expect(
                execFileSync("sh", ["-c", `exec ${command}`], {
                    encoding: "utf8",
                }),
            ).toBe(`sandbox\nproxy\n--\n${host}\n`);
        },
    );
});
