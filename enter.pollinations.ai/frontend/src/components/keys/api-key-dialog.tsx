import { Button, Dialog } from "@pollinations/ui";
import type { FC } from "react";
import { useEffect, useState } from "react";
import { config, isolatedStaging } from "../../config.ts";
import { generateFunName } from "../../lib/fun-name.ts";
import { resourceActionError } from "../../lib/resource-action-error.ts";
import { KeyDialogContent } from "./key-dialog-content.tsx";
import { useKeyPermissions } from "./key-permissions.tsx";
import { DEFAULT_LOCALHOST_REDIRECT } from "./publishable-key-settings.tsx";
import type { CreateApiKey, CreateApiKeyResponse } from "./types.ts";

// Verify the new key against staging without copying it out of the dialog.
function TestStagingKey({ created }: { created: CreateApiKeyResponse }) {
    const [result, setResult] = useState("");
    async function check() {
        setResult("Checking…");
        const info = await fetch(`${config.genBaseUrl}/account/key`, {
            headers: { Authorization: `Bearer ${created.key}` },
            redirect: "error",
        })
            .then(async (r) =>
                r.ok
                    ? ((await r.json()) as { id: string; valid: boolean })
                    : null,
            )
            .catch(() => null);
        setResult(
            info?.valid && info.id === created.id
                ? "Staging key verified"
                : "Key verification failed",
        );
    }
    return result ? (
        <span role="status">{result}</span>
    ) : (
        <Button type="button" onClick={check}>
            Test staging key
        </Button>
    );
}

type ApiKeyDialogProps = {
    onSubmit: (state: CreateApiKey) => Promise<CreateApiKeyResponse>;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /** Simplified mode: hides key type selector, permissions, budget, expiry. Shows only app key settings. */
    simplified?: boolean;
};

export const ApiKeyDialog: FC<ApiKeyDialogProps> = ({
    onSubmit,
    open: isOpen,
    onOpenChange: setIsOpen,
    simplified = false,
}) => {
    const [name, setName] = useState(generateFunName());
    const [description, setDescription] = useState(
        `Created on ${new Date().toLocaleDateString("en-US", { day: "2-digit", month: "2-digit", year: "2-digit" })}`,
    );
    const keyType: "secret" | "publishable" = simplified
        ? "publishable"
        : "secret";
    const [redirectUris, setRedirectUris] = useState<string[]>(
        simplified ? [DEFAULT_LOCALHOST_REDIRECT] : [],
    );
    const [earningsEnabled, setEarningsEnabled] = useState(true);
    const keyPermissions = useKeyPermissions(
        simplified
            ? {
                  pollenBudget: 0,
                  expiryDays: null,
                  allowedModels: [],
                  accountPermissions: [],
              }
            : {},
    );
    const {
        setAllowedModels,
        setAccountPermissions,
        setPollenBudget,
        setExpiryDays,
        setQuestPollenOnly,
    } = keyPermissions;
    const [createdKey, setCreatedKey] = useState<CreateApiKeyResponse | null>(
        null,
    );
    const [isSubmitting, setIsSubmitting] = useState(false);

    const [error, setError] = useState<string | null>(null);

    async function handleSubmit(e: React.FormEvent) {
        e.preventDefault();
        setIsSubmitting(true);
        setError(null);
        try {
            const isPublishable = keyType === "publishable";
            const newKey = await onSubmit({
                name,
                description,
                keyType,
                ...keyPermissions.permissions,
                ...(isPublishable &&
                    redirectUris.filter((v) => v.trim()).length > 0 && {
                        redirectUris: redirectUris
                            .map((v) => v.trim())
                            .filter(Boolean),
                    }),
                ...(isPublishable && { earningsEnabled }),
            });
            setCreatedKey(newKey);
        } catch (err) {
            setError(
                resourceActionError(
                    "create",
                    simplified ? "the app key" : "the secret key",
                    err,
                ),
            );
        } finally {
            setIsSubmitting(false);
        }
    }

    function closeAfterCopy() {
        setTimeout(() => setIsOpen(false), 500);
    }

    useEffect(() => {
        if (!isOpen) {
            if (!simplified) {
                setAllowedModels(null);
                setAccountPermissions([]);
                setPollenBudget(null);
                setExpiryDays(null);
                setQuestPollenOnly(false);
            }
            return;
        }

        setCreatedKey(null);
        setError(null);
        setName(generateFunName());
        setRedirectUris(simplified ? [DEFAULT_LOCALHOST_REDIRECT] : []);
        setEarningsEnabled(true);
        const dateStr = new Date().toLocaleDateString("en-US", {
            day: "2-digit",
            month: "2-digit",
            year: "2-digit",
        });
        setDescription(simplified ? "" : `Created on ${dateStr}`);
    }, [
        isOpen,
        simplified,
        setAllowedModels,
        setAccountPermissions,
        setPollenBudget,
        setExpiryDays,
        setQuestPollenOnly,
    ]);

    return (
        <Dialog
            open={isOpen}
            onOpenChange={setIsOpen}
            size="lg"
            // Keep the expanding form stable; center the completed result.
            contentClassName={createdKey ? undefined : "resource-dialog"}
        >
            <KeyDialogContent
                mode="create"
                app={simplified}
                name={name}
                onNameChange={setName}
                permissions={keyPermissions}
                redirectUris={redirectUris}
                onRedirectUrisChange={setRedirectUris}
                earningsEnabled={earningsEnabled}
                onEarningsEnabledChange={setEarningsEnabled}
                createdKey={createdKey?.key}
                footnote={
                    isolatedStaging &&
                    createdKey &&
                    !simplified && <TestStagingKey created={createdKey} />
                }
                error={error}
                isSubmitting={isSubmitting}
                showFields={isOpen}
                onSubmit={handleSubmit}
                onClose={() => setIsOpen(false)}
                onCopied={closeAfterCopy}
                onCopyError={() =>
                    setError(
                        "Couldn’t copy the key. Select it and copy it manually before closing.",
                    )
                }
            />
        </Dialog>
    );
};
