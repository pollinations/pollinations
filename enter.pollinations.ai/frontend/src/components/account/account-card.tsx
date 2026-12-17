import { cn, Surface, Text } from "@pollinations/ui";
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
    name: string;
    status?: ReactNode;
    action: ReactNode;
    children: ReactNode;
}) {
    return (
        <Surface className="flex items-center gap-2 px-3 py-3 sm:gap-4 sm:px-4">
            <div
                className={cn(
                    "flex min-w-0 flex-1 flex-col [overflow-wrap:anywhere]",
                    status ? "gap-2.5" : "gap-1.5",
                )}
            >
                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 sm:gap-x-2.5">
                    <div className="flex min-w-0 items-center gap-1.5 sm:gap-2.5">
                        <span
                            className="flex size-6 shrink-0 text-theme-text-strong [&>*]:size-full"
                            aria-hidden="true"
                        >
                            {logo}
                        </span>
                        <span
                            className="h-6 w-px shrink-0 bg-divider"
                            aria-hidden="true"
                        />
                        <Text tone="strong" weight="semibold">
                            {name}
                        </Text>
                    </div>
                    {status}
                </div>
                {children}
            </div>
            {action}
        </Surface>
    );
}
