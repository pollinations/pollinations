import { execFile } from "node:child_process";
import { chmod, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * File mode the store asks for on POSIX systems.
 */
export const OWNER_ONLY_MODE = 0o600;

/**
 * SIDs that may keep access to the store besides its owner on Windows:
 * NT AUTHORITY\SYSTEM and BUILTIN\Administrators. Both can already read any
 * file on the machine, so granting them changes nothing and keeps the DACL
 * recognizable to administrators and backup tools.
 */
export const ALLOWED_WINDOWS_SIDS = new Set(["S-1-5-18", "S-1-5-32-544"]);

/**
 * Restrict `target` so that only the current user can read and write it.
 *
 * POSIX: `chmod` to 0600 (0700 for a directory).
 * Windows: `chmod` only toggles FILE_ATTRIBUTE_READONLY, so the DACL is written
 * with `icacls` instead — inheritance is removed and the current user is the
 * only non-administrator principal left. If that cannot be done the call
 * throws: silently keeping readable-by-everyone tokens is worse than refusing.
 */
export async function restrictToOwner(target, { directory = false } = {}) {
    if (process.platform !== "win32") {
        await chmod(target, directory ? 0o700 : OWNER_ONLY_MODE);
        return;
    }

    const owner = await currentUserSid();
    const grants = [`*${owner}:${directory ? "(OI)(CI)" : ""}F`];
    for (const sid of ALLOWED_WINDOWS_SIDS) {
        grants.push(`*${sid}:${directory ? "(OI)(CI)" : ""}F`);
    }

    try {
        await run("icacls", [target, "/inheritance:r", "/grant:r", ...grants]);
    } catch (error) {
        throw new Error(
            `Could not restrict ${target} to its owner: ${error.message}. ` +
                "Point TOKEN_STORE_PATH at a directory where the DACL can be set.",
        );
    }
}

/**
 * Explain how `target` is protected, in a form a test can assert on.
 *
 * @returns {Promise<{platform: string, mode?: number, entries?: {sid: string,
 *     rights: string, inherited: boolean}[], owner?: string}>}
 */
export async function describeAccess(target) {
    if (process.platform !== "win32") {
        return {
            platform: process.platform,
            mode: (await stat(target)).mode & 0o777,
        };
    }
    return {
        platform: process.platform,
        owner: await currentUserSid(),
        entries: await windowsAclEntries(target),
    };
}

/**
 * List everything that still lets someone other than the owner read the file:
 * POSIX group/other bits, or Windows ACEs that are inherited or named a
 * principal outside {@link ALLOWED_WINDOWS_SIDS}.
 *
 * @returns {Promise<string[]>} human-readable violations, empty when the store
 *     is owner-only.
 */
export async function ownerOnlyViolations(target) {
    const access = await describeAccess(target);

    if (access.platform !== "win32") {
        const shared = access.mode & 0o077;
        if (!shared) return [];
        return [
            `${target} is ${access.mode.toString(8)}; group/other bits ${shared.toString(8)} are set`,
        ];
    }

    const violations = [];
    for (const entry of access.entries) {
        if (entry.sid === access.owner) continue;
        if (entry.sid === "UNRESOLVED") {
            violations.push(
                `${target} has an ACE this helper cannot map to a SID`,
            );
            continue;
        }
        if (entry.inherited) {
            violations.push(`${target} inherits an ACE for ${entry.sid}`);
            continue;
        }
        if (!ALLOWED_WINDOWS_SIDS.has(entry.sid)) {
            violations.push(`${target} grants ${entry.rights} to ${entry.sid}`);
        }
    }
    return violations;
}

async function currentUserSid() {
    // Resolve the system binary explicitly: on Git Bash and similar shells a
    // POSIX `whoami` earlier in PATH rejects Windows switches.
    const whoami = process.env.SystemRoot
        ? join(process.env.SystemRoot, "System32", "whoami.exe")
        : "whoami";
    const { stdout } = await run(whoami, ["/user", "/fo", "csv", "/nh"]);
    const sid = /"(S-1-5-[\d-]+)"/.exec(stdout)?.[1];
    if (!sid) {
        throw new Error(
            `Could not read the current user SID from: ${stdout.trim()}`,
        );
    }
    return sid;
}

async function windowsAclEntries(target) {
    const literal = target.replace(/'/g, "''");
    const script = [
        `$acl = Get-Acl -LiteralPath '${literal}'`,
        "foreach ($rule in $acl.Access) {",
        "  $sid = try { $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { 'UNRESOLVED' }",
        '  "$sid|$($rule.FileSystemRights)|$($rule.IsInherited)"',
        "}",
    ].join("\n");

    const { stdout } = await run("powershell", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        script,
    ]);

    return stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
            const [sid, rights, inherited] = line.split("|");
            return { sid, rights, inherited: inherited === "True" };
        });
}
