import { stripVTControlCharacters } from "node:util";
import chalk from "chalk";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureHelp, formatDollars, printTable } from "./output.js";

const originalLevel = chalk.level;
afterEach(() => {
    chalk.level = originalLevel;
});

describe("configureHelp", () => {
    it.each([0, 3] as const)(
        "styles every depth at color level %i",
        (level) => {
            chalk.level = level;
            const root = new Command("polli");
            const harness = new Command("harness");
            const pi = new Command("pi").option(
                "--model <id>",
                "Default model",
            );
            const models = new Command("models");
            root.addCommand(harness.addCommand(pi)).addCommand(models);
            const commands = [root, harness, pi, models];
            for (const command of commands) {
                command.configureOutput({ getOutHasColors: () => level > 0 });
            }
            const plainHelp = commands.map((command) =>
                command.helpInformation(),
            );

            configureHelp(root);

            for (const [i, command] of commands.entries()) {
                const help = command.helpInformation();
                expect(help).toContain(chalk.hex("#a78bfa").bold("Usage:"));
                expect(help).toContain(chalk.cyan("-h, --help"));
                expect(stripVTControlCharacters(help)).toBe(plainHelp[i]);
                if (level === 0) expect(help).toBe(plainHelp[i]);
            }
            expect(pi.helpInformation()).toContain(chalk.cyan("--model <id>"));
        },
    );
});

describe("formatDollars", () => {
    it.each([
        [2.5, "$2.50"],
        [-0.3, "-$0.30"],
        [0.004, "$0.004"],
        [0, "$0.00"],
        [1e-15, "$0.00"],
        [-1e-15, "$0.00"],
    ])("formats %d as %s", (amount, text) => {
        expect(formatDollars(amount)).toBe(text);
    });
});

it("does not split a Unicode character when truncating a terminal table", () => {
    const columns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
    Object.defineProperty(process.stdout, "columns", {
        configurable: true,
        value: 7,
    });
    const lines: string[] = [];
    const write = vi
        .spyOn(process.stdout, "write")
        .mockImplementation((line) => {
            lines.push(String(line));
            return true;
        });
    try {
        printTable([{ a: "x", name: "ab🧪cd" }]);
        expect(stripVTControlCharacters(lines[1])).toBe("x  ab…\n");
    } finally {
        write.mockRestore();
        if (columns) Object.defineProperty(process.stdout, "columns", columns);
        else Reflect.deleteProperty(process.stdout, "columns");
    }
});
