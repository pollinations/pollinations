import { Surface, Text } from "@pollinations/ui";
import type { ReactNode } from "react";

export const accountActionClass =
    "w-24 shrink-0 whitespace-nowrap px-2 sm:w-28";

export function AccountCard({
    logo,
    name,
    status,
    action,
    children,
}: {
    logo: ReactNode;
    name?: string;
    status?: ReactNode;
    action: ReactNode;
    children: ReactNode;
}) {
    return (
        <Surface className="flex items-center gap-2 px-2 py-3 sm:gap-4 sm:px-4">
            <span
                aria-hidden="true"
                className="flex size-6 shrink-0 text-theme-text-strong [&>*]:size-full"
            >
                {logo}
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-1.5 border-l border-divider px-2 [overflow-wrap:anywhere] sm:px-4">
                {name && (
                    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 sm:gap-x-3">
                        <Text tone="strong" weight="semibold">
                            {name}
                        </Text>
                        {status}
                    </div>
                )}
                {children}
            </div>
            {action}
        </Surface>
    );
}
