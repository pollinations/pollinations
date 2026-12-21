import {
    ButtonGroup,
    CheckIcon,
    Field,
    InlineLink,
    Input,
    TabButton,
    Textarea,
} from "@pollinations/ui";
import {
    COMMUNITY_ENDPOINT_DESCRIPTION_MAX_LENGTH,
    COMMUNITY_ENDPOINT_TITLE_MAX_LENGTH,
} from "@shared/community-endpoints.ts";
import type { ReactElement, ReactNode } from "react";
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
    const isPublic = form.visibility === "public";
    const isUnlisted = form.visibility === "unlisted";
    const visibilityHelp = isPublic
        ? isAgent
            ? "Listed in /models and callable by anyone. Calls use the caller’s balance and key permissions."
            : "Callable by anyone. Listed in /models while recent request success stays above 80% (or before any requests). Set prices below, or leave them at $0 for free generation. Safety fees still apply."
        : isUnlisted
          ? isAgent
              ? "Callable by anyone who knows its id, but not listed in /models. Callers pay for its model, tools and any selected safety checks. IDs are easy to guess, so keep confidential prompts private."
              : "Callable by anyone who knows its id, but not listed in /models. Generation costs $0 and callers pay any safety fees; your upstream provider may charge you for every call. IDs are easy to guess, so keep metered or confidential endpoints private."
          : isAgent
            ? "Only you can use it. Your calls pay for its model, tools and any selected safety checks."
            : canPublish
              ? "Only you can use it. Generation costs $0, but safety fees still apply; your upstream provider may still charge you. Your public prices and fallbacks are saved. It appears in /models only with your key."
              : "Only you can use it. Generation costs $0, but safety fees still apply; your upstream provider may still charge you. It appears in /models only with your key. Public publishing requires approval.";
    const visibilityOptions = (
        <ButtonGroup aria-label="Model visibility">
            <TabButton
                active={form.visibility === "private"}
                onClick={() => onChange("visibility", "private")}
                size="sm"
                className="min-w-24 gap-1.5"
            >
                {form.visibility === "private" && (
                    <CheckIcon className="h-3.5 w-3.5" />
                )}
                Private
            </TabButton>
            <TabButton
                active={isUnlisted}
                onClick={() => onChange("visibility", "unlisted")}
                size="sm"
                className="min-w-24 gap-1.5"
            >
                {isUnlisted && <CheckIcon className="h-3.5 w-3.5" />}
                Unlisted
            </TabButton>
            <TabButton
                active={isPublic}
                disabled={!canPublish}
                onClick={() => onChange("visibility", "public")}
                size="sm"
                className="min-w-24 gap-1.5"
            >
                {isPublic && <CheckIcon className="h-3.5 w-3.5" />}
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

            <ModelFormRow label="Visibility" help={visibilityHelp}>
                {visibilityOptions}
            </ModelFormRow>
        </div>
    );
}
