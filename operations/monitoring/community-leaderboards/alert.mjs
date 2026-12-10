// Tells the maintainers' channel that today's leaderboards failed, with a
// link to the run. The workflow runs it only when an earlier step failed.
console.log(`::add-mask::${process.env.DISCORD_WEBHOOK_URL}`);
const res = await fetch(process.env.DISCORD_WEBHOOK_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
        content: `Community leaderboards failed to post today: ${process.env.RUN_URL}`,
    }),
});
if (!res.ok) throw new Error(`Discord answered ${res.status}`);
