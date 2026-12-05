import {
    Alert,
    Button,
    ConfirmationDialog,
    CopyField,
    Dialog,
    DialogBody,
    DialogHeader,
    RefreshIcon,
    XIcon,
} from "@pollinations/ui";
import type { FC } from "react";
import { useState } from "react";
import { resourceActionError } from "../../lib/resource-action-error.ts";
import type { ApiKey } from "./types.ts";

/** Confirms a secret key's rotation, then shows the new value once. */
export const RotateKeyDialog: FC<{
    apiKey: ApiKey;
    onRotate: (id: string) => Promise<string>;
    onClose: () => void;
}> = ({ apiKey, onRotate, onClose }) => {
    const [secret, setSecret] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [pending, setPending] = useState(false);

    function close() {
        if (pending) return;
        setSecret(null);
        setError(null);
        onClose();
    }

    async function rotate() {
        if (pending) return;
        setPending(true);
        setError(null);
        try {
            setSecret(await onRotate(apiKey.id));
        } catch (rotateError) {
            setError(
                resourceActionError("rotate", "the secret key", rotateError),
            );
        } finally {
            setPending(false);
        }
    }

    if (secret === null) {
        return (
            <ConfirmationDialog
                open
                title="Rotate secret key?"
                description="You get a new value for this key. Its name, model access, budget, permissions and expiry stay the same. The current value stops working, so update every app and script that uses it."
                confirmLabel={pending ? "Rotating…" : "Rotate"}
                confirmIcon={<RefreshIcon />}
                confirmDisabled={pending}
                cancelDisabled={pending}
                onConfirm={rotate}
                onCancel={close}
            >
                {error && <Alert intent="danger">{error}</Alert>}
            </ConfirmationDialog>
        );
    }

    return (
        <Dialog open onOpenChange={(next) => !next && close()}>
            <DialogBody
                actions={
                    <Button
                        type="button"
                        intent="neutral"
                        icon={<XIcon />}
                        onClick={close}
                    >
                        Close
                    </Button>
                }
            >
                <DialogHeader
                    inBody
                    title="Secret key rotated"
                    description="Copy the new value now. You won’t be able to see it again."
                />
                <CopyField
                    value={secret}
                    label="Copy secret key"
                    onCopyError={() =>
                        setError(
                            "Couldn’t copy the key. Select it and copy it manually before closing.",
                        )
                    }
                />
                {error && <Alert intent="danger">{error}</Alert>}
            </DialogBody>
        </Dialog>
    );
};
