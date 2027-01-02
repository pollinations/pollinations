import type { ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";
import {
    Dialog,
    DialogBody,
    DialogHeader,
    type DialogProps,
} from "../primitives/Dialog.tsx";
import { CheckIcon, TrashIcon, XIcon } from "../primitives/icons/index.tsx";

type ConfirmIntent = "danger" | "info" | "neutral" | "commit";

const defaultIcons: Record<ConfirmIntent, ReactNode> = {
    danger: <TrashIcon />,
    commit: <CheckIcon />,
    info: <CheckIcon />,
    neutral: <CheckIcon />,
};

export type ConfirmationDialogProps = {
    open: boolean;
    title: ReactNode;
    /** Short explanation rendered as body text. */
    description?: ReactNode;
    /** Extra body content below the description (alerts, inputs). */
    children?: ReactNode;
    confirmLabel: ReactNode;
    /** Confirm button recipe; also picks the default confirm icon. */
    intent?: ConfirmIntent;
    /** Override the confirm icon when the action is not a plain delete/confirm. */
    confirmIcon?: ReactNode;
    confirmDisabled?: boolean;
    /** The confirmed action is running: Confirm shows it, and the dialog can't
     * be dismissed until it ends. */
    loading?: boolean;
    onConfirm: () => void;
    onCancel: () => void;
    size?: DialogProps["size"];
};

/** One floating Cancel + confirm action for every yes/no dialog. */
export function ConfirmationDialog({
    open,
    title,
    description,
    children,
    confirmLabel,
    intent = "danger",
    confirmIcon,
    confirmDisabled = false,
    loading = false,
    onConfirm,
    onCancel,
    size = "md",
}: ConfirmationDialogProps) {
    const actions = (
        <>
            <Button
                type="button"
                intent="neutral"
                icon={<XIcon />}
                onClick={onCancel}
                disabled={loading}
            >
                Cancel
            </Button>
            <Button
                type="button"
                intent={intent}
                icon={confirmIcon ?? defaultIcons[intent]}
                onClick={onConfirm}
                loading={loading}
                disabled={confirmDisabled}
            >
                {confirmLabel}
            </Button>
        </>
    );

    return (
        <Dialog
            open={open}
            onOpenChange={(next) => !next && !loading && onCancel()}
            size={size}
            contentClassName="polli:overflow-hidden"
        >
            <DialogBody actions={actions}>
                <DialogHeader inBody title={title} />
                {description && (
                    <p className="polli:text-sm polli:leading-relaxed">
                        {description}
                    </p>
                )}
                {children}
            </DialogBody>
        </Dialog>
    );
}
