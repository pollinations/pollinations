import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { isExternalHref } from "../lib/link.ts";
import {
    Button,
    type ButtonAppearance,
    type ButtonProps,
    type NoRawBusyProps,
} from "../primitives/Button.tsx";
import { ExternalLinkIcon } from "../primitives/icons/index.tsx";

type ExternalLinkButtonBaseProps = NoRawBusyProps & {
    size?: "sm" | "md" | "lg";
    appearance?: ButtonAppearance;
    intent?: ButtonProps["intent"];
    /** Set false for another Pollinations property that should behave as product navigation. */
    external?: boolean;
    showIcon?: boolean;
    /** Opening the page: same as Button's `loading`. */
    loading?: boolean;
    /** Leading icon, rendered before the label. */
    icon?: ReactNode;
    className?: string;
    children: ReactNode;
};

type ExternalLinkButtonAnchorProps = ExternalLinkButtonBaseProps & {
    href: string;
} & Omit<
        ComponentPropsWithoutRef<"a">,
        "children" | "className" | "href" | "aria-busy" | "aria-disabled"
    >;

type ExternalLinkButtonNativeButtonProps = ExternalLinkButtonBaseProps &
    Omit<
        ComponentPropsWithoutRef<"button">,
        "children" | "className" | "aria-busy" | "aria-disabled"
    >;

export type ExternalLinkButtonProps =
    | ExternalLinkButtonAnchorProps
    | ExternalLinkButtonNativeButtonProps;

/** Primary flow actions such as checkout or authorization. Use InlineLink for navigation. */
export function ExternalLinkButton(props: ExternalLinkButtonProps) {
    const {
        size = "md",
        appearance,
        external = "href" in props ? isExternalHref(props.href) : true,
        showIcon = true,
        icon,
        className,
        children,
    } = props;
    const content = (
        <>
            {icon}
            <span>{children}</span>
            {external && showIcon ? (
                <ExternalLinkIcon
                    className="polli:h-4 polli:w-4 polli:shrink-0 polli:opacity-60"
                    aria-hidden="true"
                />
            ) : null}
        </>
    );

    if ("href" in props) {
        const {
            href,
            target = external ? "_blank" : undefined,
            rel = target === "_blank" ? "noopener noreferrer" : undefined,
            size: _size,
            appearance: _appearance,
            external: _external,
            showIcon: _showIcon,
            icon: _icon,
            className: _className,
            children: _children,
            ...anchorProps
        } = props;

        return (
            <Button
                as="a"
                href={href}
                target={target}
                rel={rel}
                size={size}
                appearance={appearance}
                className={cn("polli:gap-2", className)}
                {...anchorProps}
            >
                {content}
            </Button>
        );
    }

    const {
        type = "button",
        size: _size,
        appearance: _appearance,
        external: _external,
        showIcon: _showIcon,
        icon: _icon,
        className: _className,
        children: _children,
        ...buttonProps
    } = props;

    return (
        <Button
            as="button"
            type={type}
            size={size}
            appearance={appearance}
            className={cn("polli:gap-2", className)}
            {...buttonProps}
        >
            {content}
        </Button>
    );
}
