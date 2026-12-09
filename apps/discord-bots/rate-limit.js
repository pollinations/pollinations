// Per-user hourly caps for the Discord bots. Each bot answer spends the shared
// org key on a model run plus image generations, so one Discord user must not
// be able to drain it — polli's own control (bot.js ANSWERS_PER_HOUR), shared
// here so every bot on the sandbox applies the same rule.

// Allows each id at most `limit` calls in any rolling hour.
export function hourlyLimit(limit, now = () => Date.now()) {
    const calls = new Map();
    return (id) => {
        const hourAgo = now() - 3_600_000;
        const recent = (calls.get(id) ?? []).filter((at) => at > hourAgo);
        if (recent.length >= limit) return false;
        calls.set(id, [...recent, now()]);
        return true;
    };
}
