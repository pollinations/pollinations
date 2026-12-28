import type {
    ComponentPropsWithoutRef,
    ElementType,
    MouseEvent as ReactMouseEvent,
    ReactNode,
} from "react";
import { cn } from "../lib/cn.ts";

type TabButtonOwnProps = {
    /** `mixed`: a group toggle where only some of its items are selected. */
    active: boolean | "mixed";
    /** Omit when rendering as a link (`as`) and navigation carries the change. */
    onClick?: () => void;
    children: ReactNode;
    /** Leading icon, sized to the label like Button's. */
    icon?: ReactNode;
    size?: "lg" | "md" | "sm" | "xs";
    variant?: "soft" | "ghost";
    /**
     * `amber` and `green` fill the selected pill with the wallet's pale paid
     * and quest credit chip colours, which read at the same strength together.
     * `brand` is site navigation: bold labels, the brand accent for the
     * current page and a lighter preview of it on hover.
     */
    intent?: "neutral" | "amber" | "green" | "brand";
    /** Muted secondary text after the label, e.g. a model's creator. */
    detail?: ReactNode;
    ariaLabel?: string;
    disabled?: boolean;
    className?: string;
};

/**
 * Polymorphic like Button, so a tab that navigates can render a real anchor
 * instead of a click handler — middle-click, right-click and crawlers all
 * depend on that. Defaults to <button>, so existing call sites are unchanged.
 */
export type TabButtonProps<T extends ElementType = "button"> =
    TabButtonOwnProps & { as?: T } & Omit<
            ComponentPropsWithoutRef<T>,
            keyof TabButtonOwnProps | "as"
        >;

/**
 * Shared pill shape (no colors) — used by every TabButton variant.
 *
 * `transition-colors`, not `transition-all`: only background and text colour
 * change between the variants, and `all` additionally animates any layout
 * property that happens to differ — which is the usual cause of a control
 * jittering under the pointer on hover.
 */
const tabButtonBaseClass =
    "polli-control polli:inline-flex polli:items-center polli:justify-center polli:rounded-full polli:font-medium polli:leading-normal polli:transition-colors polli:duration-200";

const tabButtonSizeClass = {
    xs: "polli:px-2.5 polli:py-1 polli:text-xs",
    lg: "polli:px-5 polli:py-2 polli:text-lg",
    md: "polli:px-4 polli:py-1.5 polli:text-base",
    sm: "polli:px-3 polli:py-1.5 polli:text-sm",
} as const;

const variantClasses = {
    // The default tab look: borderless and monochrome. Selected is the `fill` /
    // `on-fill` pair (the orange with dark text, both modes) and does not change
    // on hover. Non-selected is the quiet `bg-subtle`; hover is a pale wash of
    // the fill, so it previews the selection without outshining it.
    soft: {
        base: "",
        active: "polli:bg-theme-fill polli:text-theme-on-fill",
        mixed: "polli:bg-theme-fill/45 polli:text-theme-text-strong polli:hover:bg-theme-fill polli:hover:text-theme-on-fill",
        inactive:
            "polli:bg-theme-bg-subtle polli:text-theme-text-base polli:hover:bg-theme-fill-wash polli:hover:text-theme-text-strong",
    },
    // Transparent until hovered or selected — for multi-select toggles and
    // inline rows where a filled idle pill would read as a hard selection.
    ghost: {
        base: "polli:border polli:border-transparent",
        active: "polli:bg-theme-fill polli:text-theme-on-fill",
        mixed: "polli:bg-theme-fill/45 polli:text-theme-text-strong polli:hover:bg-theme-fill polli:hover:text-theme-on-fill",
        inactive:
            "polli:bg-transparent polli:text-theme-text-base polli:hover:bg-theme-fill-wash polli:hover:text-theme-text-strong",
    },
} as const;

// Wallet chip pairs: selected fills with the pale tint and deep label; hover
// previews that fill. Unselected green keeps its green label so it stays
// recognisable next to amber; unselected amber keeps the neutral label.
const intentClasses = {
    amber: {
        active: "polli:bg-paid-pale polli:text-paid-deep",
        inactive:
            "polli:bg-transparent polli:text-theme-text-base polli:hover:bg-paid-pale/60",
    },
    green: {
        active: "polli:bg-tier-pale polli:text-tier-deep",
        inactive:
            "polli:bg-transparent polli:text-tier-deep polli:hover:bg-tier-pale/60",
    },
    // Site navigation: the current page is the one full fill pill, like a
    // selected tab; hover only previews it, so "where you are" never doubles up.
    brand: {
        active: "polli:bg-theme-fill polli:font-bold polli:text-theme-on-fill",
        inactive:
            "polli:bg-transparent polli:font-bold polli:text-theme-text-strong polli:hover:bg-theme-fill-wash",
    },
} as const;

export function TabButton<T extends ElementType = "button">({
    as,
    active,
    onClick,
    children,
    icon,
    size = "md",
    variant = "soft",
    intent,
    detail,
    ariaLabel,
    disabled = false,
    className,
    ...rest
}: TabButtonProps<T>) {
    const Component: ElementType = as || "button";
    const isButton = Component === "button";
    const colors =
        intent === "neutral"
            ? variantClasses.soft
            : intent
              ? {
                    ...intentClasses[intent],
                    mixed: intentClasses[intent].active,
                }
              : variantClasses[variant];
    const handleClick = disabled
        ? (event: ReactMouseEvent) => {
              event.preventDefault();
              event.stopPropagation();
          }
        : onClick;

    return (
        <Component
            {...rest}
            {...(isButton ? { type: "button", disabled } : {})}
            {...(!isButton && disabled
                ? { "aria-disabled": true, tabIndex: -1 }
                : {})}
            {...(Component === "a" && disabled ? { href: undefined } : {})}
            onClick={handleClick}
            {...(ariaLabel !== undefined ? { "aria-label": ariaLabel } : {})}
            // aria-pressed is for toggles; a link that navigates announces its
            // selected state with aria-current instead.
            {...(isButton
                ? { "aria-pressed": active }
                : { "aria-current": active === true ? "page" : undefined })}
            className={cn(
                tabButtonBaseClass,
                variantClasses[variant].base,
                active === "mixed"
                    ? colors.mixed
                    : active
                      ? colors.active
                      : colors.inactive,
                disabled &&
                    "polli:pointer-events-none polli:cursor-not-allowed polli:opacity-50",
                tabButtonSizeClass[size],
                className,
            )}
        >
            {icon && (
                <span
                    aria-hidden="true"
                    className="polli:mr-1.5 polli:flex polli:size-4 polli:shrink-0 polli:[&>svg]:size-full"
                >
                    {icon}
                </span>
            )}
            {children}
            {detail != null && (
                // Keep the detail at the tab's own text colour: the lighter
                // weight already sets it apart, while fading it pushed the
                // light-mode counts below 4.5:1 contrast.
                <span className="polli:ml-1 polli:font-normal">{detail}</span>
            )}
        </Component>
    );
}
