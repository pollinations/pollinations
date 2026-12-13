import { describe, expect, it } from "vitest";
import {
    hasSshInclude,
    parseConnectFrames,
    posixShellQuote,
    renderSshConfig,
} from "./ssh.js";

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

describe("posixShellQuote", () => {
    it("single-quotes paths and escapes embedded single quotes", () => {
        expect(posixShellQuote("/usr/bin/node")).toBe("'/usr/bin/node'");
        expect(posixShellQuote("/home/user's $HOME/`id`/polli.js")).toBe(
            "'/home/user'\\''s $HOME/`id`/polli.js'",
        );
    });
});

describe("renderSshConfig", () => {
    it("single-quotes ProxyCommand paths and %h on POSIX and rejects metacharacters in Host", () => {
        const cfg = renderSshConfig({
            execPath: "/opt/node $v22/bin/node",
            scriptPath: "/home/dev's/polli.js",
            sshDir: "/home/dev/.pollinations/ssh",
            sshKey: "/home/dev/.pollinations/ssh/id_ed25519",
            controlPath: "/home/dev/.ssh/polli-%C",
            platform: "linux",
        });

        expect(cfg).toContain(
            'Host *.polli !*.*.polli "!*\'*" !*;* !*|* !*&* !*$* !*`* !*<* !*>* !*(* !*)* !*\\*',
        );
        expect(cfg).toContain(
            "ProxyCommand '/opt/node $v22/bin/node' '/home/dev'\\''s/polli.js' sandbox proxy '%h'",
        );
        expect(cfg).toContain('ControlPath "/home/dev/.ssh/polli-%C"');
    });

    it("uses Windows-compatible Host negations and double-quoted ProxyCommand on win32", () => {
        const cfg = renderSshConfig({
            execPath: "C:\\Program Files\\nodejs\\node.exe",
            scriptPath: "C:\\Users\\dev\\polli.js",
            sshDir: "C:\\Users\\dev\\.pollinations\\ssh",
            sshKey: "C:\\Users\\dev\\.pollinations\\ssh\\id_ed25519",
            platform: "win32",
        });

        expect(cfg).toContain("!*^* !*%*");
        expect(cfg).toContain(
            'ProxyCommand "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\dev\\polli.js" sandbox proxy "%h"',
        );
        expect(cfg).not.toContain("ControlMaster");
    });
});

describe("parseConnectFrames", () => {
    function makeFrame(payload: unknown, flags = 0): Buffer {
        const data = Buffer.from(JSON.stringify(payload));
        const frame = Buffer.alloc(5 + data.length);
        frame[0] = flags;
        frame.writeUInt32BE(data.length, 1);
        data.copy(frame, 5);
        return frame;
    }

    it("parses valid Connect RPC frames and decodes stdout/stderr + exitCode", () => {
        const f1 = makeFrame({
            event: {
                data: { stdout: Buffer.from("ok\n").toString("base64") },
            },
        });
        const f2 = makeFrame({ event: { end: {} } });
        const result = parseConnectFrames(Buffer.concat([f1, f2]));
        expect(result).toEqual({ output: "ok\n", exitCode: 0 });
    });

    it("throws on truncated Connect frame payload", () => {
        const truncated = Buffer.alloc(10);
        truncated.writeUInt32BE(50, 1);
        expect(() => parseConnectFrames(truncated)).toThrow(
            /truncated Connect frame/i,
        );
    });

    it("throws on truncated trailing Connect frame header", () => {
        const trailing = Buffer.from([0x00, 0x00, 0x01]);
        expect(() => parseConnectFrames(trailing)).toThrow(
            /truncated Connect frame header/i,
        );
    });
});
