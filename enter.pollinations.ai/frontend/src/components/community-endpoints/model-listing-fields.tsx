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
    COMMUNITY_ENDPOINT_VISIBILITIES,
} from "@shared/community-endpoints.ts";
import type { ReactElement, ReactNode } from "react";
import { ModelFormRow } from "./model-form-row.tsx";
import { type ModelListingFormState, VISIBILITY_LABELS } from "./types.ts";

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
    const visibilityHelp = {
        app: isAgent
            ? "You and anyone with a key issued through any of your apps can find and call this agent. Callers pay for models, tools and safety checks."
            : "You and anyone with a key issued through any of your apps can find and call this model. Generation costs $0. Callers pay safety fees and your provider may charge you for every call.",
        public: isAgent
            ? "Listed in /models and callable by anyone. Calls use the caller’s balance and key permissions."
            : "Callable by anyone. Listed in /models while recent request success stays above 80% (or before any requests). Set prices below, or leave them at $0 for free generation. Safety fees still apply.",
        private: isAgent
            ? "Only you can use it. Your calls pay for its model, tools and any selected safety checks."
            : "Only you can use it. Generation costs $0, but safety fees still apply and your provider may charge you. Your public prices and fallbacks are saved.",
    }[form.visibility];
    const visibilityOptions = (
        <ButtonGroup aria-label="Model visibility">
            {COMMUNITY_ENDPOINT_VISIBILITIES.map((visibility) => (
                <TabButton
                    key={visibility}
                    active={form.visibility === visibility}
                    disabled={visibility === "public" && !canPublish}
                    onClick={() => onChange("visibility", visibility)}
                    size="sm"
                    className="gap-1.5 sm:min-w-24"
                >
                    {form.visibility === visibility && (
                        <CheckIcon className="h-3.5 w-3.5" />
                    )}
                    {VISIBILITY_LABELS[visibility]}
                </TabButton>
            ))}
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
                help={
                    canPublish
                        ? visibilityHelp
                        : `${visibilityHelp} Public publishing requires approval.`
                }
            >
                {visibilityOptions}
            </ModelFormRow>
        </div>
    );
}
