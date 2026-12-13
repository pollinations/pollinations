import { spawn, spawnSync } from "node:child_process";
import { platform } from "node:os";
import { resolve } from "node:path";

type Player = { cmd: string; args: (file: string) => string[] };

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
            args: (f) => [
                "-NoProfile",
                "-Command",
                `Add-Type -AssemblyName PresentationCore;` +
                    `$p=New-Object System.Windows.Media.MediaPlayer;` +
                    `$p.Open([uri]'${resolve(f).replace(/'/g, "''")}');` +
                    `$p.Play();` +
                    `$deadline=(Get-Date).AddSeconds(10);` +
                    `while(-not $p.NaturalDuration.HasTimeSpan){` +
                    `if((Get-Date) -ge $deadline){throw 'Audio playback could not start'};` +
                    `Start-Sleep -Milliseconds 50};` +
                    `Start-Sleep -Seconds $p.NaturalDuration.TimeSpan.TotalSeconds`,
            ],
        },
    ],
};

const isInstalled = (cmd: string): boolean => {
    const probe = platform() === "win32" ? "where" : "which";
    return spawnSync(probe, [cmd], { stdio: "ignore" }).status === 0;
};

type Playback = "played" | "failed" | "interrupted";

const playWith = (player: Player, filePath: string): Promise<Playback> =>
    new Promise((resolve) => {
        const child = spawn(player.cmd, player.args(filePath), {
            stdio: "ignore",
        });
        child.once("error", () => resolve("failed"));
        child.once("exit", (code, signal) =>
            resolve(signal ? "interrupted" : code === 0 ? "played" : "failed"),
        );
    });

/**
 * Play an audio file using the best available platform player. Try the next
 * installed player if launch or playback fails.
 */
export const playAudio = async (filePath: string): Promise<boolean> => {
    for (const player of PLAYERS[platform()] ?? []) {
        if (!isInstalled(player.cmd)) continue;
        const outcome = await playWith(player, filePath);
        if (outcome !== "failed") return outcome === "played";
    }
    return false;
};
