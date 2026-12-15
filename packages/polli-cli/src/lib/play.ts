import { spawn, spawnSync } from "node:child_process";
import { platform } from "node:os";
import { resolve } from "node:path";

type Player = {
    cmd: string;
    args: (file: string) => string[];
    env?: (file: string) => NodeJS.ProcessEnv;
};

const PLAYERS: Record<string, Player[]> = {
    darwin: [{ cmd: "afplay", args: (f) => [f] }],
    // Linux: mp3-capable players only. paplay/aplay are wav-only; we skip them.
    linux: [
        {
            cmd: "ffplay",
            args: (f) => ["-nodisp", "-autoexit", "-loglevel", "quiet", f],
        },
        { cmd: "mpv", args: (f) => ["--no-video", "--really-quiet", f] },
        { cmd: "mpg123", args: (f) => ["-q", f] },
    ],
    // Windows: MediaPlayer handles mp3 (SoundPlayer is wav-only). It needs an
    // absolute path: a relative [uri] never loads and playback times out.
    win32: [
        {
            cmd: "powershell",
            // Pass the resolved path via an environment variable rather than
            // interpolating into -Command, because PowerShell also treats
            // Unicode single quotes (U+2018/U+2019/U+201A/U+201B) as string
            // delimiters.
            args: () => [
                "-NoProfile",
                "-Command",
                "Add-Type -AssemblyName PresentationCore;" +
                    "$p=New-Object System.Windows.Media.MediaPlayer;" +
                    "$p.Open([uri]$env:POLLI_AUDIO_PATH);" +
                    "$p.Play();" +
                    "$deadline=(Get-Date).AddSeconds(10);" +
                    "while(-not $p.NaturalDuration.HasTimeSpan){" +
                    "if((Get-Date) -ge $deadline){throw 'Audio playback could not start'};" +
                    "Start-Sleep -Milliseconds 50};" +
                    "Start-Sleep -Seconds $p.NaturalDuration.TimeSpan.TotalSeconds",
            ],
            env: (f) => ({ ...process.env, POLLI_AUDIO_PATH: resolve(f) }),
        },
    ],
};

const isInstalled = (cmd: string): boolean => {
    const probe = platform() === "win32" ? "where" : "which";
    return spawnSync(probe, [cmd], { stdio: "ignore" }).status === 0;
};

const findPlayers = (): Player[] => {
    const candidates = PLAYERS[platform()] ?? [];
    return candidates.filter((p) => isInstalled(p.cmd));
};

type PlaybackResult = "ok" | "failed" | "interrupted";

const runPlayer = (player: Player, filePath: string): Promise<PlaybackResult> =>
    new Promise((resolve) => {
        const child = spawn(player.cmd, player.args(filePath), {
            stdio: "ignore",
            ...(player.env ? { env: player.env(filePath) } : {}),
        });
        child.once("error", () => resolve("failed"));
        child.once("exit", (code, signal) => {
            if (signal) return resolve("interrupted");
            resolve(code === 0 ? "ok" : "failed");
        });
    });

/**
 * Play an audio file using the first installed platform player that works.
 * Returns true on success, false if no player works or playback is interrupted.
 */
export const playAudio = async (filePath: string): Promise<boolean> => {
    for (const player of findPlayers()) {
        const result = await runPlayer(player, filePath);
        if (result === "ok") return true;
        // An interrupt or cancellation ends playback; do not start another player.
        if (result === "interrupted") return false;
    }
    return false;
};
