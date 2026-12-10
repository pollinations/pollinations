import {
    ButtonGroup,
    CheckIcon,
    DiscordIcon,
    Field,
    InlineLink,
    Input,
    LockIcon,
    TabButton,
    Textarea,
} from "@pollinations/ui";
import {
    COMMUNITY_ENDPOINT_DESCRIPTION_MAX_LENGTH,
    COMMUNITY_ENDPOINT_TITLE_MAX_LENGTH,
} from "@shared/community-endpoints.ts";
import { type ReactElement, type ReactNode, useEffect, useState } from "react";
import { authClient } from "../../auth.ts";
import { ModelFormRow } from "./model-form-row.tsx";
import type { ModelListingFormState } from "./types.ts";

function ListingInputRow({
    label,
    help,
    action,
    optional = false,
    multiline = false,
    children,
}: {
    label: string;
    help?: ReactNode;
    action?: ReactNode;
    optional?: boolean;
    multiline?: boolean;
    children: ReactElement;
}) {
    const input = multiline ? (
        <Field.Textarea asChild>{children}</Field.Textarea>
    ) : (
        <Field.Input asChild>{children}</Field.Input>
    );
    return (
        <ModelFormRow
            label={label}
            help={help}
            optional={optional}
            action={action}
        >
            {input}
        </ModelFormRow>
    );
}

export function ModelListingFields({
    form,
    canPublish,
    isAgent,
    hideIdentity = false,
    required = true,
    onChange,
}: {
    form: ModelListingFormState;
    canPublish: boolean;
    isAgent: boolean;
    hideIdentity?: boolean;
    required?: boolean;
    onChange: (
        key: "name" | "title" | "description" | "visibility",
        value: string,
    ) => void;
}) {
    // Publishing needs a connected Discord (the API refuses it without one):
    // Community Watch reaches publishers there about their models.
    const [discord, setDiscord] = useState<boolean>();
    useEffect(() => {
        if (!canPublish) return;
        void authClient.listAccounts().then(({ data }) => {
            if (data) setDiscord(data.some((a) => a.providerId === "discord"));
        });
    }, [canPublish]);
    const needsDiscord = canPublish && discord === false;
    const isPublic = form.visibility === "public";
    const visibilityHelp = isPublic
        ? isAgent
            ? "Listed in /models and callable by anyone. Calls use the caller’s balance and key permissions."
            : "Callable by anyone. Listed in /models while recent request success stays above 80% (or before any requests). Set prices below, or leave them at 0 for free."
        : canPublish
          ? "Only you can use it, at no Pollinations cost; your upstream provider may still charge you. Your public prices and fallbacks are saved. It appears in /models only with your key."
          : "Only you can use it, at no Pollinations cost; your upstream provider may still charge you. It appears in /models only with your key. Public publishing requires approval.";
    const visibilityOptions = (
        <ButtonGroup aria-label="Model visibility">
            <TabButton
                active={!isPublic}
                onClick={() => onChange("visibility", "private")}
                size="sm"
                className="min-w-24 gap-1.5"
            >
                {!isPublic && <CheckIcon className="h-3.5 w-3.5" />}
                Private
            </TabButton>
            <TabButton
                active={isPublic}
                disabled={!canPublish || needsDiscord}
                onClick={() => onChange("visibility", "public")}
                size="sm"
                className="min-w-24 gap-1.5"
            >
                {isPublic && <CheckIcon className="h-3.5 w-3.5" />}
                {needsDiscord && <LockIcon className="h-3.5 w-3.5" />}
                Public
            </TabButton>
        </ButtonGroup>
    );
    return (
        <div className="space-y-3">
            {!hideIdentity && (
                <>
                    <div className="space-y-3">
                        <ListingInputRow
                            label={isAgent ? "ID" : "Model ID"}
                            help={
                                isAgent
                                    ? "Public ID: community/{username}/{id}."
                                    : "Public ID: community/{username}/{model-id}."
                            }
                            action={
                                !isAgent && (
                                    <InlineLink
                                        href="https://github.com/pollinations/pollinations/blob/main/BRING_YOUR_OWN_MODEL.md#model-names"
                                        size="sm"
                                    >
                                        Naming tips
                                    </InlineLink>
                                )
                            }
                        >
                            <Input
                                name="community-model-name"
                                value={form.name}
                                placeholder={isAgent ? "my-agent" : "my-model"}
                                autoComplete="off"
                                autoCapitalize="none"
                                spellCheck={false}
                                required={required}
                                className="w-full min-w-0"
                                onChange={(event) =>
                                    onChange("name", event.target.value)
                                }
                            />
                        </ListingInputRow>
                        <ListingInputRow
                            label="Title"
                            help="Display name shown in the Models list."
                        >
                            <Input
                                name="community-model-title"
                                value={form.title}
                                placeholder={isAgent ? "My Agent" : "My Model"}
                                autoComplete="off"
                                maxLength={COMMUNITY_ENDPOINT_TITLE_MAX_LENGTH}
                                required={required}
                                className="w-full min-w-0"
                                onChange={(event) =>
                                    onChange("title", event.target.value)
                                }
                            />
                        </ListingInputRow>
                    </div>

                    <ListingInputRow
                        label="Description"
                        help={
                            isAgent
                                ? "Optional. What the agent is good at."
                                : "Optional. What the model is good at."
                        }
                        optional
                        multiline
                    >
                        <Textarea
                            name="community-model-description"
                            value={form.description}
                            placeholder={
                                isAgent
                                    ? "Research assistant with web tools"
                                    : "Fast coding model, long context"
                            }
                            autoComplete="off"
                            maxLength={
                                COMMUNITY_ENDPOINT_DESCRIPTION_MAX_LENGTH
                            }
                            className="w-full min-w-0"
                            onChange={(event) =>
                                onChange("description", event.target.value)
                            }
                        />
                    </ListingInputRow>
                </>
            )}

            <ModelFormRow
                label="Visibility"
                help={visibilityHelp}
                note={
                    needsDiscord && (
                        <p className="flex items-start gap-1.5 font-body text-xs text-theme-text-muted">
                            <DiscordIcon className="mt-px h-3.5 w-3.5 shrink-0" />
                            <span>
                                Public needs a connected Discord, so we can
                                reach you if your {isAgent ? "agent" : "model"}{" "}
                                stops working.{" "}
                                <InlineLink href="/account">
                                    Connect Discord
                                </InlineLink>
                            </span>
                        </p>
                    )
                }
            >
                {visibilityOptions}
            </ModelFormRow>
        </div>
    );
}
