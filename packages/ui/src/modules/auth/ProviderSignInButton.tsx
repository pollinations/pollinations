import type { ReactNode } from "react";
import { cn } from "../../lib/cn.ts";
import { Button, type ButtonProps } from "../../primitives/Button.tsx";

/** Shared geometry for provider sign-in controls; loading shows Polli in
 * Button's icon slot in place of the provider logo. */
export function ProviderSignInButton({
    icon,
    className,
    children,
    type = "button",
    ...props
}: Omit<ButtonProps<"button">, "as"> & { icon: ReactNode }) {
    return (
        <Button
            {...props}
            type={type}
            intent="brand"
            data-theme="accent"
            className={cn(
                "polli:whitespace-nowrap",
                !props.loading && "polli:gap-2",
                className,
            )}
        >
            {!props.loading && icon}
            <span>{children}</span>
        </Button>
    );
}
