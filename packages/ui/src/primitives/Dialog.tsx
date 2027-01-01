import { Dialog as ArkDialog } from "@ark-ui/react/dialog";
import { Portal } from "@ark-ui/react/portal";
import type { ComponentPropsWithoutRef, FC, ReactNode } from "react";
import { useRef } from "react";
import { cn } from "../lib/cn.ts";
import { ScrollArea, type ScrollAreaProps } from "./ScrollArea.tsx";
import { headingClassName } from "./Typography.tsx";

const sizeClasses = {
    sm: "polli:max-w-md",
    md: "polli:max-w-xl",
    lg: "polli:max-w-[800px]",
    xl: "polli:max-w-6xl",
} as const;

export type DialogProps = {
    open: boolean;
    onOpenChange?: (open: boolean) => void;
    trigger?: ReactNode;
    triggerAsChild?: boolean;
    triggerClassName?: string;
    title?: ReactNode;
    ariaLabel?: string;
    labelledBy?: string;
    size?: keyof typeof sizeClasses;
    showBackdrop?: boolean;
    closeOnInteractOutside?: boolean;
    backdropBlur?: boolean;
    positionerClassName?: string;
    contentClassName?: string;
    children: ReactNode;
};

export const Dialog: FC<DialogProps> = ({
    open,
    onOpenChange,
    trigger,
    triggerAsChild = false,
    triggerClassName,
    title,
    ariaLabel,
    labelledBy,
    size = "md",
    showBackdrop = true,
    closeOnInteractOutside = true,
    backdropBlur = true,
    positionerClassName,
    contentClassName,
    children,
}) => {
    const contentRef = useRef<HTMLDivElement>(null);

    return (
        <ArkDialog.Root
            open={open}
            closeOnInteractOutside={closeOnInteractOutside}
            initialFocusEl={() => contentRef.current}
            onOpenChange={(details) => onOpenChange?.(details.open)}
        >
            {trigger && (
                <ArkDialog.Trigger
                    asChild={triggerAsChild}
                    className={triggerClassName}
                >
                    {trigger}
                </ArkDialog.Trigger>
            )}
            <Portal>
                {showBackdrop && (
                    <ArkDialog.Backdrop
                        // Scrim must DARKEN in both modes — ink-950 inverts
                        // (near-white in dark) and would brighten the page.
                        // Fixed black + a soft blur dims and de-focuses.
                        // Ark numbers nested dialogs (--layer-index), so a
                        // dialog opened from another dims and covers it.
                        className={cn(
                            "polli:fixed polli:inset-0 polli:z-[calc(100_+_var(--layer-index,0)_*_20)] polli:bg-[#000]/50",
                            backdropBlur && "polli:backdrop-blur-sm",
                        )}
                    />
                )}
                <ArkDialog.Positioner
                    className={cn(
                        "polli:fixed polli:inset-0 polli:z-[calc(110_+_var(--layer-index,0)_*_20)] polli:flex polli:max-h-dvh polli:items-start polli:justify-center polli:overflow-hidden polli:p-4",
                        "polli-dialog-mobile-positioner",
                        positionerClassName,
                    )}
                >
                    <ArkDialog.Content
                        ref={contentRef}
                        aria-label={ariaLabel}
                        aria-labelledby={labelledBy}
                        className={cn(
                            "polli:my-auto polli:flex polli:h-auto polli:max-h-full polli:w-full polli:flex-col polli:overflow-y-auto polli:rounded-block polli:bg-surface-block polli:outline-none polli:focus:outline-none polli:focus-visible:outline-none",
                            "polli-dialog-mobile-page",
                            sizeClasses[size],
                            contentClassName,
                        )}
                    >
                        {title && <DialogHeader title={title} />}
                        {children}
                    </ArkDialog.Content>
                </ArkDialog.Positioner>
            </Portal>
        </ArkDialog.Root>
    );
};

export const DialogTitle = ArkDialog.Title;
export const DialogDescription = ArkDialog.Description;

export type DialogHeaderProps = Omit<
    ComponentPropsWithoutRef<"div">,
    "title"
> & {
    title?: ReactNode;
    description?: ReactNode;
    inBody?: boolean;
    titleClassName?: string;
    descriptionClassName?: string;
};

export const DialogHeader: FC<DialogHeaderProps> = ({
    title,
    description,
    children,
    inBody = false,
    className,
    titleClassName,
    descriptionClassName,
    ...props
}) => {
    return (
        <div
            className={cn(
                inBody
                    ? "polli:shrink-0 polli:pt-2 polli:pb-4"
                    : "polli:shrink-0 polli:px-(--polli-dialog-gutter) polli:pt-6 polli:pb-4",
                className,
            )}
            {...props}
        >
            {title && (
                <DialogTitle
                    className={cn(headingClassName("section"), titleClassName)}
                >
                    {title}
                </DialogTitle>
            )}
            {description && (
                <DialogDescription
                    className={cn(
                        "polli:mt-1 polli:font-body polli:text-sm polli:font-normal polli:leading-5 polli:text-theme-text-base",
                        descriptionClassName,
                    )}
                >
                    {description}
                </DialogDescription>
            )}
            {children}
        </div>
    );
};

export type DialogFooterProps = ComponentPropsWithoutRef<"div">;

export type DialogBodyProps = ScrollAreaProps & {
    actions?: ReactNode;
    footnote?: ReactNode;
    bodyClassName?: string;
};

/**
 * Publishes the pinned footer's height, which varies with its content and
 * width, so styles can keep keyboard focus clear of it.
 */
function publishFooterHeight(footer: HTMLDivElement | null) {
    const scroller = footer?.parentElement;
    if (!footer || !scroller) return;
    const observer = new ResizeObserver(() => {
        scroller.style.setProperty(
            "--polli-dialog-footer-height",
            `${footer.offsetHeight}px`,
        );
    });
    observer.observe(footer);
    return () => {
        observer.disconnect();
        scroller.style.removeProperty("--polli-dialog-footer-height");
    };
}

/**
 * Scroll area whose actions follow the content and stay pinned to the bottom
 * once the content scrolls, so a short screen never opens a gap above them.
 */
export function DialogBody({
    children,
    actions,
    footnote,
    bodyClassName,
    className,
    ...props
}: DialogBodyProps) {
    return (
        <ScrollArea
            {...props}
            className={cn(
                "polli-dialog-scroller polli:flex polli:min-h-0 polli:flex-1 polli:flex-col polli:overscroll-contain",
                className,
            )}
        >
            <div
                className={cn(
                    "polli:space-y-3 polli:px-(--polli-dialog-gutter) polli:py-4",
                    bodyClassName,
                )}
            >
                {children}
            </div>
            {(actions || footnote) && (
                // The size container lets the footer follow the dialog's width.
                // It sits on the footer alone so pickers and tooltips in the
                // body keep their positioning.
                <div
                    ref={publishFooterHeight}
                    className="polli-dialog-floating-controls polli:@container polli:pointer-events-none polli:sticky polli:bottom-0 polli:z-10"
                >
                    {actions && (
                        <DialogFooter className="polli:pointer-events-auto">
                            {actions}
                        </DialogFooter>
                    )}
                    {footnote && (
                        <div className="polli:pointer-events-auto">
                            {footnote}
                        </div>
                    )}
                </div>
            )}
        </ScrollArea>
    );
}

export const DialogFooter: FC<DialogFooterProps> = ({
    children,
    className,
    ...props
}) => {
    return (
        <div
            className={cn(
                "polli:flex polli:shrink-0 polli:flex-wrap polli:items-center polli:justify-end polli:gap-3 polli:bg-transparent polli:px-(--polli-dialog-gutter) polli:pt-4 polli:pb-6",
                // Actions are the screen's main controls: touch-sized, sharing
                // the row in a narrow dialog (below 36rem, phones included), and
                // spanning it when there is only one.
                "polli:[&>.polli-control]:min-h-12 polli:[&>.polli-control]:text-base polli:@max-xl:[&>.polli-control]:flex-auto polli:[&>.polli-control:only-child]:flex-auto",
                // A tooltip around an action (a disabled action and its reason)
                // takes the action's place in the row, and the action fills it.
                "polli:[&>*_.polli-control]:min-h-12 polli:[&>*_.polli-control]:w-full polli:[&>*_.polli-control]:text-base polli:[&>:has(.polli-control)>*]:flex-auto polli:@max-xl:[&>:has(.polli-control)]:flex-auto polli:[&>:has(.polli-control):only-child]:flex-auto",
                className,
            )}
            {...props}
        >
            {children}
        </div>
    );
};
