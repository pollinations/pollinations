import { Button, Text } from "@pollinations/ui";
import { useState } from "react";
import { SignInScreen } from "./sign-in-screen.tsx";

export function DashboardSignInDialog({ onCancel }: { onCancel: () => void }) {
    return (
        <SignInScreen
            title="Sign in to Pollinations"
            description="Continuing creates your account if you don’t have one yet."
            onCancel={onCancel}
        />
    );
}

/** Below desktop the rail's sign-in button sits in a closed drawer. */
export function DashboardSignInBanner() {
    const [open, setOpen] = useState(false);
    return (
        <aside
            aria-label="Sign in to Pollinations.ai"
            className="flex min-h-16 items-center justify-between gap-3 pr-4 pl-16"
        >
            <Text
                tone="muted"
                className="text-balance max-[24rem]:text-sm max-[22rem]:text-xs"
            >
                Start building with Pollinations.
            </Text>
            <Button
                intent="brand"
                size="sm"
                className="polli:shrink-0"
                aria-haspopup="dialog"
                onClick={() => setOpen(true)}
            >
                Sign in
            </Button>
            {open && <DashboardSignInDialog onCancel={() => setOpen(false)} />}
        </aside>
    );
}
