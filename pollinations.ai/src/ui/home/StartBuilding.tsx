import { Callout, ExternalLinkButton } from "@pollinations/ui";

export function StartBuilding() {
    return (
        <Callout
            className="bg-surface-opaque"
            title="Start with one piece."
            body="Your first API key earns a small Quest reward. Make a call, then publish when you’re ready."
        >
            <ExternalLinkButton
                href="https://enter.pollinations.ai/keys"
                intent="brand"
                size="lg"
            >
                Get an API key
            </ExternalLinkButton>
            <ExternalLinkButton
                href="https://discord.gg/k9F7SyTgqn"
                intent="neutral"
                size="lg"
            >
                Join the Discord
            </ExternalLinkButton>
        </Callout>
    );
}
