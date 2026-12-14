import {
    AppIcon,
    Button,
    CopyButton,
    CopyField,
    CopyStateIcon,
    DialogBody,
    DialogHeader,
    FieldStack,
    InlineLink,
    KeyChip,
    KeyIcon,
    XIcon,
} from "@pollinations/ui";
import {
    AuthInfoCard,
    AuthModalFootnote,
    ErrorBanner,
} from "@pollinations/ui/auth";
import type { FormEventHandler, ReactNode } from "react";
import { genDocsUrl } from "../../config.ts";
import { OWNER_KEY_PERMISSIONS } from "./account-permissions-input.tsx";
import { AppEarningsRow } from "./app-earnings-row.tsx";
import { KeyNameField } from "./key-name-field.tsx";
import {
    KeyPermissionsInputs,
    type useKeyPermissions,
} from "./key-permissions.tsx";
import { PublishableKeySettings } from "./publishable-key-settings.tsx";

type KeyDialogContentProps = {
    header?: ReactNode;
    mode: "create" | "edit";
    app: boolean;
    accessContext?: "app" | "device";
    /** A key a user gave an app at sign-in, or one such a key created. */
    signInKey?: boolean;
    name: string;
    onNameChange: (name: string) => void;
    permissions: ReturnType<typeof useKeyPermissions>;
    redirectUris: string[];
    onRedirectUrisChange: (uris: string[]) => void;
    earningsEnabled: boolean;
    onEarningsEnabledChange: (enabled: boolean) => void;
    existingKey?: { prefix: string; value?: string };
    createdKey?: string;
    error: string | null;
    isSubmitting: boolean;
    showFields?: boolean;
    onSubmit: FormEventHandler<HTMLFormElement>;
    onClose: () => void;
    onCopied?: () => void;
    onCopyError?: () => void;
    footnote?: ReactNode;
};

/** The same key editor for Create and Edit; only saved values and actions vary. */
export function KeyDialogContent({
    header,
    mode,
    app,
    accessContext,
    signInKey = false,
    name,
    onNameChange,
    permissions,
    redirectUris,
    onRedirectUrisChange,
    earningsEnabled,
    onEarningsEnabledChange,
    existingKey,
    createdKey,
    error,
    isSubmitting,
    showFields = true,
    onSubmit,
    onClose,
    onCopied,
    onCopyError,
    footnote,
}: KeyDialogContentProps) {
    const titles = {
        create: app ? "Create app key" : "Create secret key",
        edit: accessContext
            ? `Edit ${accessContext} access`
            : app
              ? "Edit app"
              : "Edit secret key",
    };
    const title =
        createdKey !== undefined
            ? app
                ? "App key created"
                : "Secret key created"
            : titles[mode];
    const description =
        createdKey !== undefined
            ? app
                ? "Add this app key to your app. You can copy it again from the App tab at any time."
                : "Copy your secret key now. You won’t be able to see it again."
            : app
              ? "Set the name, earnings and redirect URLs."
              : accessContext
                ? `Choose what this ${accessContext} can access and how much it can spend.`
                : "Choose what this key can access and how much it can spend.";

    const KeyTypeIcon = app ? AppIcon : KeyIcon;
    const nameField = (
        <KeyNameField
            app={app}
            accessContext={accessContext}
            publishable={app}
            value={name}
            onChange={onNameChange}
            disabled={isSubmitting}
        />
    );
    const submitAction =
        createdKey !== undefined ? (
            <CopyButton
                value={createdKey}
                variant="button"
                onCopied={onCopied}
                onCopyError={onCopyError}
            >
                {(copied) => (
                    <span className="inline-flex items-center gap-2">
                        <span
                            aria-hidden="true"
                            className="flex size-4 shrink-0 [&>svg]:size-full"
                        >
                            <CopyStateIcon copied={copied} />
                        </span>
                        Copy and close
                    </span>
                )}
            </CopyButton>
        ) : (
            <Button
                icon={<KeyTypeIcon />}
                type="submit"
                intent="commit"
                disabled={mode === "create" && !name.trim()}
                loading={isSubmitting}
            >
                {isSubmitting
                    ? mode === "create"
                        ? "Creating…"
                        : "Saving…"
                    : mode === "create"
                      ? "Create"
                      : "Save"}
            </Button>
        );

    const actions = (
        <>
            <Button
                icon={<XIcon />}
                type="button"
                intent="neutral"
                onClick={onClose}
                disabled={isSubmitting}
            >
                {createdKey !== undefined ? "Close" : "Cancel"}
            </Button>
            {submitAction}
        </>
    );

    return (
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={onSubmit}>
            <DialogBody
                actions={actions}
                footnote={
                    footnote && (
                        <AuthModalFootnote>{footnote}</AuthModalFootnote>
                    )
                }
            >
                {header && (
                    <div className="-mx-(--polli-dialog-gutter) -mt-4">
                        {header}
                    </div>
                )}
                <DialogHeader
                    inBody
                    title={title}
                    description={
                        createdKey !== undefined ? (
                            description
                        ) : (
                            <>
                                {description}{" "}
                                <InlineLink
                                    href={genDocsUrl(
                                        app
                                            ? "/tag/pollinations-pay"
                                            : "/tag/authentication",
                                    )}
                                >
                                    Read the guide
                                </InlineLink>
                            </>
                        )
                    }
                >
                    {existingKey && (
                        <div className="mt-3">
                            <KeyChip
                                prefix={existingKey.prefix}
                                value={existingKey.value}
                                label="Copy app key"
                            />
                        </div>
                    )}
                </DialogHeader>
                {error && <ErrorBanner>{error}</ErrorBanner>}
                {createdKey !== undefined ? (
                    <AuthInfoCard>
                        <FieldStack
                            label={
                                <span className="inline-flex items-center gap-1.5">
                                    <KeyTypeIcon
                                        aria-hidden="true"
                                        className="h-4 w-4"
                                    />
                                    {app ? "App key" : "Secret key"}
                                </span>
                            }
                            helper={
                                !app
                                    ? "Keep this key in your backend. Don’t share it or include it in public code."
                                    : undefined
                            }
                        >
                            <CopyField
                                value={createdKey}
                                label={app ? "Copy app key" : "Copy secret key"}
                            />
                        </FieldStack>
                    </AuthInfoCard>
                ) : showFields ? (
                    <div className="space-y-3">
                        {app && (
                            <AuthInfoCard title="Settings">
                                <ul className="grid gap-2 text-sm">
                                    {nameField}
                                    <AppEarningsRow
                                        checked={earningsEnabled}
                                        onChange={onEarningsEnabledChange}
                                        disabled={isSubmitting}
                                    />
                                </ul>
                            </AuthInfoCard>
                        )}
                        {app ? (
                            <PublishableKeySettings
                                redirectUris={redirectUris}
                                onRedirectUrisChange={onRedirectUrisChange}
                                disabled={isSubmitting}
                            />
                        ) : (
                            <KeyPermissionsInputs
                                nameField={nameField}
                                value={permissions}
                                accessContext={accessContext}
                                visiblePermissions={
                                    signInKey
                                        ? undefined
                                        : OWNER_KEY_PERMISSIONS
                                }
                                disabled={isSubmitting}
                            />
                        )}
                    </div>
                ) : null}
            </DialogBody>
        </form>
    );
}
