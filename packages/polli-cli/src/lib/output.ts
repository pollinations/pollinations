import { stripVTControlCharacters } from "node:util";
import chalk from "chalk";
import type { Command } from "commander";
import stringWidth from "string-width";

/** Apply the same help styles to separately constructed subcommands, too. */
export const configureHelp = (command: Command) => {
    command.configureHelp({
        styleTitle: (s) => chalk.hex("#a78bfa").bold(s),
        styleCommandText: (s) => chalk.bold(s),
        styleSubcommandText: (s) => chalk.bold(s),
        styleOptionText: (s) => chalk.cyan(s),
        styleArgumentText: (s) => chalk.yellow(s),
        styleDescriptionText: (s) => chalk.dim(s),
    });
    command.commands.forEach(configureHelp);
};

export type OutputMode = "human" | "json";

let currentMode: OutputMode = "human";

export const setOutputMode = (mode: OutputMode) => {
    currentMode = mode;
};

export const getOutputMode = (): OutputMode => currentMode;

/**
 * A balance or budget for people to read: "$2.50", "-$0.30". Amounts under
 * a cent keep two significant digits ("$0.004"), so a usable balance never
 * shows as "$0.00".
 */
export const formatDollars = (amount: number) => {
    const abs = Math.abs(amount);
    // Below the 10 decimals shown, every digit would be stripped to "$0.".
    if (abs < 1e-10) return "$0.00";
    const decimals =
        abs >= 0.01 ? 2 : Math.min(10, 1 - Math.floor(Math.log10(abs)));
    const digits = abs.toFixed(decimals);
    const text = decimals > 2 ? digits.replace(/0+$/, "") : digits;
    return `${amount < 0 ? "-" : ""}$${text}`;
};

/** Print structured data — adapts to current output mode */
export const printResult = (data: object) => {
    if (currentMode === "json") {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
        return;
    }

    if (Array.isArray(data)) {
        printTable(data as Record<string, unknown>[]);
        return;
    }

    for (const [key, value] of Object.entries(data)) {
        if (value === null || value === undefined) continue;
        process.stdout.write(`${chalk.bold(key)}: ${value}\n`);
    }
    // Trailing blank line in TTY for visual breathing room before the next prompt.
    if (process.stdout.isTTY) process.stdout.write("\n");
};

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const truncateCell = (cell: string, maxWidth: number) => {
    if (stringWidth(cell) <= maxWidth) return cell;
    // Remove styling only on truncated cells so escape sequences stay intact.
    const plain = stripVTControlCharacters(cell);
    const ellipsis = "…";
    let width = stringWidth(ellipsis);
    let end = 0;
    for (const { segment } of graphemes.segment(plain)) {
        width += stringWidth(segment, { countAnsiEscapeCodes: true });
        if (width > maxWidth) break;
        end += segment.length;
    }
    return `${plain.slice(0, end)}${ellipsis}`;
};

/** Print a list of objects as a table */
export const printTable = (
    rows: Record<string, unknown>[],
    columns?: string[],
) => {
    if (currentMode === "json") {
        process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
        return;
    }

    if (rows.length === 0) {
        printInfo("No results.");
        return;
    }

    // Pad by terminal cells, not UTF-16 units.
    const cols = columns ?? Object.keys(rows[0]);
    const stringRows = rows.map((row) => cols.map((c) => String(row[c] ?? "")));
    const widths = cols.map((c, i) =>
        Math.max(stringWidth(c), ...stringRows.map((r) => stringWidth(r[i]))),
    );

    // When stdout is a TTY, truncate the last column so each row fits on one
    // line. Pipes keep full output (no TTY width = no truncation).
    const termWidth = process.stdout.columns ?? 0;
    const sepWidth = 2 * (cols.length - 1);
    const lastIdx = cols.length - 1;
    const fixedWidth =
        widths.slice(0, lastIdx).reduce((a, b) => a + b, 0) + sepWidth;
    const lastMax = termWidth > 0 ? termWidth - fixedWidth : Infinity;
    if (lastMax < widths[lastIdx] && lastMax > 3) {
        widths[lastIdx] = lastMax;
        for (const row of stringRows)
            row[lastIdx] = truncateCell(row[lastIdx], lastMax);
    }

    const pad = (s: string, w: number, i: number) =>
        i === lastIdx ? s : s + " ".repeat(w - stringWidth(s));
    const brand = chalk.hex("#a78bfa").bold;
    const header = cols
        .map((c, i) =>
            brand(
                pad(
                    i === lastIdx ? truncateCell(c, widths[i]) : c,
                    widths[i],
                    i,
                ),
            ),
        )
        .join("  ");
    process.stdout.write(`${header}\n`);
    for (const vals of stringRows) {
        const line = vals.map((v, i) => pad(v, widths[i], i)).join("  ");
        process.stdout.write(`${line}\n`);
    }
    // Trailing blank line in TTY for visual breathing room before the next prompt.
    if (process.stdout.isTTY) process.stdout.write("\n");
};

/** Info message — only shown in human mode, goes to stderr */
export const printInfo = (msg: string) => {
    if (currentMode !== "human") return;
    process.stderr.write(`${chalk.cyan.italic(msg)}\n`);
};

/** Metadata for file-sink commands (gen image/audio/video): stdout in json
 * mode so it's machine-parseable, stderr in human mode so it doesn't corrupt
 * downstream pipes. Use printResult instead when the data IS the output. */
export const printMeta = (data: Record<string, unknown>) => {
    if (currentMode === "json") {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
        return;
    }
    for (const [key, value] of Object.entries(data)) {
        if (value === null || value === undefined) continue;
        process.stderr.write(`${chalk.bold(key)}: ${value}\n`);
    }
    if (process.stderr.isTTY) process.stderr.write("\n");
};

/** Success message — shown in human mode on stderr */
export const printSuccess = (msg: string) => {
    if (currentMode !== "human") return;
    process.stderr.write(`${chalk.green(msg)}\n`);
};

/** Error message — always shown, always stderr */
export const printError = (msg: string) => {
    process.stderr.write(`${chalk.red.bold("error:")} ${chalk.red(msg)}\n`);
};

/**
 * Thrown to unwind the CLI with a specific exit code. Callers must not call
 * `process.exit()` directly: on Windows with Node >= 23, exiting while undici
 * keep-alive sockets are still open aborts libuv (nodejs/node#56645) and the
 * abort discards the intended exit code (the shell observes 127).
 */
export class ExitSignal extends Error {
    constructor(readonly code: number) {
        super(`exit ${code}`);
    }
}

/** Print a fatal command error and unwind with the CLI's standard exit code. */
export const fail = (message: string, error?: unknown): never => {
    if (error instanceof ExitSignal) throw error;
    const detail =
        error === undefined
            ? ""
            : `: ${error instanceof Error ? error.message : "unknown"}`;
    printError(`${message}${detail}`);
    throw new ExitSignal(1);
};

/** Warning message — always shown, always stderr */
export const printWarn = (msg: string) => {
    process.stderr.write(
        `${chalk.yellow.bold("warn:")} ${chalk.yellow(msg)}\n`,
    );
};
