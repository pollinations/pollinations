import { createInterface } from "node:readline/promises";

/**
 * Ask a yes/no question on the terminal. Throws when stdin is not a terminal
 * so destructive commands fail instead of hanging or assuming consent.
 */
export async function confirm(question: string): Promise<boolean> {
    if (!process.stdin.isTTY) {
        throw new Error(
            "Confirmation needs an interactive terminal. Pass --yes to skip it.",
        );
    }
    const prompt = createInterface({
        input: process.stdin,
        output: process.stderr,
    });
    try {
        const answer = await prompt.question(question);
        return /^y(es)?$/i.test(answer.trim());
    } finally {
        prompt.close();
    }
}
