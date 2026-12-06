import type {
    PropsWithChildren,
    MouseEvent as ReactMouseEvent,
    ReactNode,
} from "react";
import { cn } from "../lib/cn.ts";
import { CheckIcon } from "./icons/index.tsx";

/** Semantic action roles. Label recipes live on Chip. */
type ButtonIntent =
    | "danger"
    | "info"
    | "neutral"
    | "brand"
    | "commit"
    | "surface";
export type ButtonAppearance = "pill" | "raised";

const pillSizes = {
    icon: "polli:h-12 polli:w-12 polli:p-0",
    xs: "polli:h-5 polli:px-1.5 polli:py-0 polli:text-[11px] polli:leading-none",
    sm: "polli:min-h-7 polli:px-2 polli:pt-0.5 polli:pb-1",
    md: "polli:min-h-9 polli:px-4 polli:pt-1.5 polli:pb-2",
    lg: "polli:min-h-12 polli:px-6 polli:py-3 polli:text-base",
} as const;

const raisedSizes = {
    icon: "polli:h-12 polli:w-12 polli:p-0",
    xs: "polli:px-2 polli:py-1 polli:text-xs",
    sm: "polli:px-4 polli:py-2 polli:text-sm",
    md: "polli:px-7 polli:py-3.5 polli:text-base",
    lg: "polli:px-8 polli:py-4 polli:text-lg",
} as const;

const appearanceClasses: Record<ButtonAppearance, string> = {
    pill: "polli:rounded-full",
    raised:
        "polli:rounded-xl polli:border-r-[3px] polli:border-b-[3px] polli:border-solid " +
        "polli:border-theme-text-strong/20 polli:hover:border-theme-text-strong/45",
};

// Cascade-driven base — reads [data-theme] vars. The filled button is the
// fill / on-fill pair: the same honey with dark text as a selected tab, in both
// modes (grey inside neutral chrome). Quiet buttons use `neutral`.
const themeClasses =
    "polli:bg-theme-fill polli:text-theme-on-fill " +
    "polli:hover:bg-theme-fill-hover polli:transition-colors";

// Primary actions (`brand`, `commit`) are the nectar style: an ink outline that
// fills with honey on hover and focus, and Polli waggles while busy. The look
// lives in styles/index.css (.polli-nectar). `done` holds the honey fill, shows
// a check and puffs pollen once an action has succeeded.
const nectarIntents: ButtonIntent[] = ["brand", "commit"];
const intentClasses: Record<ButtonIntent, string> = {
    // `relative` holds the rising fill; as a utility a caller can override it.
    brand: "polli-nectar polli:relative",
    commit: "polli-nectar polli:relative",
    danger:
        "polli:border polli:border-intent-danger-text polli:bg-intent-danger-bg-light polli:text-intent-danger-text " +
        "polli:hover:bg-intent-danger-bg-hover polli:focus-visible:bg-intent-danger-bg-hover polli:transition-colors " +
        "polli:[.dark_&]:bg-transparent polli:[.dark_&]:hover:bg-intent-danger-bg-hover polli:[.dark_&]:focus-visible:bg-intent-danger-bg-hover",
    info:
        "polli:bg-intent-info-bg-light polli:text-intent-info-text " +
        "polli:hover:bg-intent-info-bg-hover polli:transition-colors",
    // A quiet white pill on the desk, like the colour toggle; hover is the
    // same pale wash of the fill as an unselected tab or menu row.
    surface:
        "polli:bg-surface-opaque polli:text-theme-text-strong " +
        "polli:hover:bg-theme-fill-wash polli:transition-colors",
    // Secondary actions never take the accent: one step stronger grey on hover.
    neutral:
        "polli:bg-theme-bg-subtle polli:text-theme-text-base " +
        "polli:hover:bg-theme-text-muted/25 polli:hover:text-theme-text-strong polli:transition-colors",
};

const pollenGrains = [0, 1, 2, 3, 4, 5, 6, 7];

type BaseButtonProps = {
    icon?: ReactNode;
    /** Optional semantic recipe; omit for the ambient theme button. */
    intent?: ButtonIntent;
    /** `raised` is the stronger website CTA treatment. */
    appearance?: ButtonAppearance;
    size?: keyof typeof pillSizes;
    className?: string;
    /** Unavailable: dimmed and skipped by the keyboard. */
    disabled?: boolean;
    /** Working on the action: full strength, still focusable, Polli waggles,
     * clicks are ignored. Not the same as unavailable, so it never dims. */
    loading?: boolean;
    /** The action just succeeded; shown briefly before the flow moves on. */
    done?: boolean;
};

const buttonClasses = ({
    intent,
    appearance = "pill",
    size,
    className,
    disabled,
    loading,
    done,
}: BaseButtonProps) => {
    const colorClasses = intent ? intentClasses[intent] : themeClasses;
    const sizeClasses = appearance === "raised" ? raisedSizes : pillSizes;
    return cn(
        "polli-control polli:inline-flex polli:items-center polli:justify-center polli:self-center polli:font-body polli:text-sm polli:font-medium polli:leading-normal polli:box-border polli:border polli:border-transparent",
        // A loading or done button is not unavailable: it keeps its strength.
        loading || done
            ? done
                ? "polli:cursor-default"
                : "polli:cursor-progress"
            : disabled
              ? "polli:opacity-50 polli:cursor-not-allowed"
              : "polli:hover:filter polli:hover:brightness-105 polli:cursor-pointer",
        colorClasses,
        appearanceClasses[appearance],
        sizeClasses[size || "md"],
        className,
    );
};

/** Busy and disabled state come from `loading` / `disabled`. Declared as
 * `never` because TypeScript does not check unknown hyphenated JSX
 * attributes, so omitting them alone would not reject them. Wrappers that
 * pass their props through to Button intersect this too. */
export type NoRawBusyProps = {
    "aria-busy"?: never;
    "aria-disabled"?: never;
};

export type ButtonProps<T extends React.ElementType = "button"> =
    PropsWithChildren<BaseButtonProps> & {
        as?: T;
    } & NoRawBusyProps &
        Omit<
            React.ComponentPropsWithoutRef<T>,
            keyof BaseButtonProps | "as" | "aria-busy" | "aria-disabled"
        >;

export function Button<T extends React.ElementType = "button">({
    as,
    children,
    icon,
    intent,
    appearance,
    size,
    className,
    disabled,
    loading,
    done,
    ...buttonProps
}: ButtonProps<T>) {
    const Component: React.ElementType = as || "button";
    const isButton = Component === "button";
    const isAnchor = Component === "a";
    const buttonType = (
        buttonProps as {
            type?: "button" | "submit" | "reset";
        }
    ).type;
    const onClick = (
        buttonProps as {
            onClick?: (event: ReactMouseEvent) => void;
        }
    ).onClick;
    const nectar = intent !== undefined && nectarIntents.includes(intent);
    // Loading and done keep focus (no native `disabled`), so keyboard and
    // screen-reader users stay on the button; clicks are dropped instead.
    const working = Boolean(loading || done);
    const unavailable = Boolean(disabled) && !working;
    const handleClick =
        disabled || working
            ? (event: ReactMouseEvent) => {
                  event.preventDefault();
                  event.stopPropagation();
              }
            : onClick;

    return (
        <Component
            {...buttonProps}
            data-intent={intent}
            data-done={done || undefined}
            aria-busy={loading || undefined}
            aria-disabled={working || (!isButton && unavailable) || undefined}
            {...(isButton
                ? { type: buttonType ?? "button", disabled: unavailable }
                : {})}
            {...(!isButton && unavailable ? { tabIndex: -1 } : {})}
            {...(isAnchor && unavailable ? { href: undefined } : {})}
            // A working link drops its href so no click (middle-click
            // included) can follow it, but stays a focusable link.
            {...(isAnchor && working
                ? { href: undefined, role: "link", tabIndex: 0 }
                : {})}
            onClick={handleClick}
            className={buttonClasses({
                intent,
                appearance,
                size,
                className,
                disabled,
                loading,
                done,
            })}
        >
            {nectar && <span aria-hidden="true" className="polli-nectar-fx" />}
            {(icon || loading || (nectar && done)) && (
                <span
                    aria-hidden="true"
                    className="polli:relative polli:mr-2 polli:flex polli:size-4 polli:shrink-0 polli:[&>svg]:size-full"
                >
                    {/* One loading sign everywhere: Polli waggles in the
                        icon slot of any loading button, icon or not. */}
                    {done && nectar ? (
                        <CheckIcon />
                    ) : loading ? (
                        <span className="polli-bee" />
                    ) : (
                        icon
                    )}
                </span>
            )}
            {children}
            {nectar && done && (
                <span aria-hidden="true" className="polli-burst">
                    {pollenGrains.map((grain) => (
                        <i key={grain} />
                    ))}
                </span>
            )}
        </Component>
    );
}
