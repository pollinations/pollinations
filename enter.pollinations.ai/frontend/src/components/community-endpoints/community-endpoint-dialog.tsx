import {
    Alert,
    BeakerIcon,
    Button,
    ButtonGroup,
    CheckIcon,
    ChevronIcon,
    DialogBody,
    DialogHeader,
    Dropdown,
    DropdownItem,
    EditableCombobox,
    Field,
    InlineLink,
    Input,
    ScrollArea,
    TabButton,
    Tooltip,
    XIcon,
} from "@pollinations/ui";
import { AuthInfoCard } from "@pollinations/ui/auth";
import { MAX_FALLBACK_TARGETS } from "@shared/community-endpoints.ts";
import { FREE_MODEL_LIMITS } from "@shared/registry/free-model-limits.ts";
import type { ModelInputModality } from "@shared/registry/registry.ts";
import type { FormEvent, ReactNode } from "react";
import { useEffect, useState } from "react";
import { accountClient } from "../../api.ts";
import { genDocsUrl } from "../../config.ts";
import { resourceActionError } from "../../lib/resource-action-error.ts";
import { ResourceDialog } from "../layout/resource-dialog.tsx";
import { OpenWebUiLink } from "../models/open-webui-link.tsx";
import { ModelCapabilityFields } from "./model-capability-fields.tsx";
import { ModelFormRow } from "./model-form-row.tsx";
import { ModelListingFields } from "./model-listing-fields.tsx";
import {
    basePriceKeysForModality,
    formWithVisiblePrices,
    hasValidVisibleFormPrices,
    PriceGroups,
    returnedPriceFields,
    savedEndpointPriceKeys,
    visiblePriceFieldKeys,
} from "./price-table.tsx";
import { SafetyFeatureSelector } from "./safety-feature-selector.tsx";
import {
    type ActionState,
    type CommunityEndpointTestResponse,
    canCheckPrompts,
    type EditableEndpoint,
    type EndpointFormState,
    type EndpointPayload,
    emptyForm,
    endpointToForm,
    type FallbackModelOption,
    idleAction,
    isValidPerUserRpm,
    nextFormState,
    openWebUiTestableModelId,
    providerModelHelper,
    readError,
    toEndpointPayload,
    VISIBILITY_LABELS,
} from "./types.ts";

export function getCommunityEndpointSubmitDisabledReason({
    form,
    isEdit,
    isEndpointAgent,
    hasToken,
    originChanged,
    needsTest,
    testState,
    testRequirementMet,
    hasValidVisiblePrices,
    hasValidPerUserRpm,
}: {
    form: EndpointFormState;
    isEdit: boolean;
    isEndpointAgent: boolean;
    hasToken: boolean;
    originChanged: boolean;
    needsTest: boolean;
    testState: ActionState;
    testRequirementMet: boolean;
    hasValidVisiblePrices: boolean;
    hasValidPerUserRpm: boolean;
}): string | null {
    if (form.name.trim() === "") {
        return isEndpointAgent ? "Enter an agent ID" : "Enter a model ID";
    }
    if (form.title.trim() === "") {
        return "Enter a title";
    }
    if (form.url.trim() === "") {
        return form.modality === "video"
            ? "Enter a video endpoint URL"
            : "Enter an endpoint URL";
    }
    if (!isEndpointAgent && !isEdit && !hasToken) {
        return "Enter an API bearer token";
    }
    if (originChanged && !hasToken) {
        return "Enter the API bearer token for the new endpoint";
    }
    if (needsTest && !testRequirementMet) {
        if (!hasToken) {
            return isEdit
                ? "Re-enter your API bearer token and test the endpoint before publishing"
                : "Enter your API bearer token and test the endpoint before publishing";
        }
        if (testState.status === "loading") {
            return "Waiting for endpoint test to complete";
        }
        if (testState.status === "error") {
            return "Endpoint test failed. Fix errors and test again before publishing";
        }
        return "Test the endpoint before publishing";
    }
    if (!hasValidVisiblePrices) {
        return "Enter valid pricing values (or leave blank for free)";
    }
    if (!hasValidPerUserRpm) {
        return "Enter a valid per-user RPM limit";
    }
    return "Complete all required fields to save";
}

type CommunityEndpointDialogProps = {
    /** Present in edit mode (prefills the form); omit to create. */
    endpoint?: EditableEndpoint;
    // Allowlisted owners can choose Public. Everyone else sees the same
    // lifecycle control with Public disabled.
    canPublish: boolean;
    /** Public community models offered as fallback targets. */
    fallbackOptions: FallbackModelOption[];
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onSubmit: (payload: EndpointPayload, bearerToken: string) => Promise<void>;
    /** Create-mode trigger rendered by the parent (e.g. the Section action). */
    trigger?: ReactNode;
};

export function CommunityEndpointDialog({
    endpoint,
    canPublish,
    fallbackOptions,
    open,
    onOpenChange,
    onSubmit,
    trigger,
}: CommunityEndpointDialogProps) {
    const isEdit = !!endpoint;
    const isEndpointAgent = endpoint?.type === "endpoint_agent";
    // Only in edit mode: a model being created has no id to open yet.
    const testableModelId = endpoint
        ? openWebUiTestableModelId(endpoint)
        : null;
    const [form, setForm] = useState<EndpointFormState>(emptyForm);
    const [modelOptions, setModelOptions] = useState<string[]>([]);
    const [modelListState, setModelListState] =
        useState<ActionState>(idleAction);
    const [providerModelMenuOpen, setProviderModelMenuOpen] = useState(false);
    const [testState, setTestState] = useState<ActionState>(idleAction);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // null until the server answers, so the dropdown can fall back to the
    // catalog while it loads instead of briefly looking empty.
    const [fallbackCandidates, setFallbackCandidates] = useState<
        string[] | null
    >(null);
    const savedPriceKeys = savedEndpointPriceKeys(endpoint);

    // Reset the form on open and clear local state on close so unsaved values
    // never survive a dismissed dialog.
    useEffect(() => {
        setForm(open && endpoint ? endpointToForm(endpoint) : emptyForm);
        setModelOptions([]);
        setModelListState(idleAction);
        setProviderModelMenuOpen(false);
        setTestState(idleAction);
        setError(null);
        setIsSubmitting(false);
        setFallbackCandidates(null);
    }, [open, endpoint]);

    // Ask which models this one may fall back to. Only a saved model has an id
    // to ask about; a failure leaves the catalog list in place rather than
    // blocking the dialog on a feature the server re-validates on save anyway.
    const endpointId = endpoint?.id;
    useEffect(() => {
        if (!open || !endpointId || isEndpointAgent) return;
        let active = true;
        void (async () => {
            try {
                const response = await accountClient["my-models"][":id"][
                    "fallback-candidates"
                ].$get({ param: { id: endpointId } });
                if (!response.ok) return;
                const { data } = await response.json();
                if (active) setFallbackCandidates(data);
            } catch {
                // Leave the catalog list in place.
            }
        })();
        return () => {
            active = false;
        };
    }, [open, endpointId, isEndpointAgent]);

    const hasToken = form.bearerToken.trim().length > 0;
    // A saved token stays with the origin it was saved for.
    const originChanged =
        endpoint !== undefined &&
        !isEndpointAgent &&
        URL.parse(form.url)?.origin !==
            URL.parse(endpointToForm(endpoint).url)?.origin;
    const tokenForRequest = { bearerToken: form.bearerToken.trim() };
    const canFetchModels =
        form.modality !== "text" || form.api === "chat_completions";

    function updateForm(key: keyof EndpointFormState, value: string): void {
        setForm((current) => nextFormState(current, key, value, isEdit));
        if (
            key === "modality" ||
            key === "name" ||
            key === "upstreamModel" ||
            key === "url" ||
            key === "api" ||
            key === "bearerToken"
        ) {
            setTestState(idleAction);
        }
        if (
            key === "modality" ||
            key === "url" ||
            key === "api" ||
            key === "bearerToken"
        ) {
            setModelOptions([]);
            setModelListState(idleAction);
            setProviderModelMenuOpen(false);
        }
    }

    async function handleFetchModels(): Promise<void> {
        setModelListState({ status: "loading", message: "Fetching models…" });
        try {
            const response = await accountClient["my-models"].models.$post({
                json: {
                    baseUrl: form.url,
                    ...tokenForRequest,
                },
            });
            if (!response.ok) throw new Error(await readError(response));
            const body = (await response.json()) as { data: string[] };
            setModelOptions(body.data);
            setProviderModelMenuOpen(body.data.length > 0);
            setModelListState({
                status: "success",
                message: `${body.data.length} models loaded`,
            });
        } catch (thrown) {
            setModelOptions([]);
            setProviderModelMenuOpen(false);
            setModelListState({
                status: "error",
                message:
                    thrown instanceof Error
                        ? thrown.message
                        : "Model list fetch failed",
            });
        }
    }

    async function handleTest(): Promise<void> {
        setTestState({ status: "loading", message: "Testing endpoint…" });
        try {
            const response = await accountClient["my-models"].test.$post({
                json:
                    form.modality === "text"
                        ? {
                              modality: "text",
                              api: form.api,
                              url: form.url,
                              bearerToken: form.bearerToken.trim(),
                              model:
                                  form.upstreamModel.trim() || form.name.trim(),
                          }
                        : {
                              modality: form.modality,
                              baseUrl: form.url,
                              bearerToken: form.bearerToken.trim(),
                              ...(form.modality !== "video" && {
                                  model:
                                      form.upstreamModel.trim() ||
                                      form.name.trim(),
                              }),
                          },
            });
            if (!response.ok) throw new Error(await readError(response));
            const body =
                (await response.json()) as CommunityEndpointTestResponse;
            const detectedImagePricing =
                form.modality === "image"
                    ? (body.imagePricing ?? "request")
                    : form.imagePricing;
            const returnedFields = returnedPriceFields(
                {
                    status: "success",
                    usage: body.usage,
                    billableUsage: body.billableUsage,
                },
                form.modality,
                detectedImagePricing,
            );
            if (returnedFields.length === 0) {
                throw new Error(
                    form.modality === "image"
                        ? "Endpoint responded, but did not return image data"
                        : form.modality === "video"
                          ? "Endpoint responded, but did not return playable video"
                          : form.modality === "transcription"
                            ? "Endpoint responded, but did not return transcription text or usage"
                            : form.modality === "speech"
                              ? "Endpoint responded, but did not return binary audio"
                              : "Endpoint responded, but did not return billable usage",
                );
            }
            setForm((current) => ({
                ...current,
                imagePricing: detectedImagePricing,
                ...(current.modality === "text" && {
                    streaming: body.streaming !== false,
                }),
                inputModalities:
                    current.modality === "image" &&
                    body.inputModalities?.includes("image")
                        ? (["text", "image"] as ModelInputModality[])
                        : current.inputModalities,
                // Changing pricing mode changes the units of these fields, so
                // stale values must not carry across modes.
                ...(detectedImagePricing !== current.imagePricing
                    ? {
                          promptTextPrice: "",
                          promptImagePrice: "",
                          completionImagePrice: "",
                      }
                    : {}),
            }));
            setTestState({
                status: "success",
                message: body.message || "Endpoint responded",
                usage: body.usage,
                billableUsage: body.billableUsage,
            });
        } catch (thrown) {
            setTestState({
                status: "error",
                message:
                    thrown instanceof Error
                        ? thrown.message
                        : "Endpoint test failed",
            });
        }
    }

    async function handleSubmit(event: FormEvent): Promise<void> {
        event.preventDefault();
        setIsSubmitting(true);
        setError(null);
        try {
            const payload = toEndpointPayload(
                formWithVisiblePrices(form, visiblePriceKeys),
            );
            await onSubmit(payload, form.bearerToken.trim());
            onOpenChange(false);
        } catch (thrown) {
            setError(
                resourceActionError(
                    "save",
                    isEndpointAgent ? "the agent" : "the model",
                    thrown,
                ),
            );
        } finally {
            setIsSubmitting(false);
        }
    }

    // Pricing is only meaningful when the model is (or is being made) public —
    // keyed off the LIVE form value so flipping Visibility to Public in place
    // reveals the test + pricing section immediately. Private and unlisted
    // models are free at runtime but retain their saved public pricing.
    const isShared = form.visibility === "public" && !isEndpointAgent;
    const returnedFields = isShared
        ? returnedPriceFields(testState, form.modality, form.imagePricing)
        : [];
    // Reveal the modality's base price plus whatever the test observed or the
    // model already had saved. Blank and zero prices mean free.
    const basePriceKeys = basePriceKeysForModality(form.modality);
    const visiblePriceKeys = new Set(
        isShared
            ? visiblePriceFieldKeys(savedPriceKeys, returnedFields, [
                  ...basePriceKeys,
              ])
            : [],
    );
    const hasValidVisiblePrices = hasValidVisibleFormPrices(
        form,
        visiblePriceKeys,
    );
    const hasValidPerUserRpm = isValidPerUserRpm(form.perUserRpm);
    const cancelsPendingChange =
        Boolean(endpoint?.pending) && form.visibility !== "public";
    // First-time publishing of an external endpoint re-observes its billed
    // buckets, so it needs a successful test. A model already public or queued
    // for publication has server-validated pricing, so re-editing it does not
    // force another test. Private models defer pricing entirely. External
    // endpoints always need a token to be callable at all.
    const isPublicOrPending =
        isEdit &&
        (endpoint?.visibility === "public" ||
            endpoint?.pending?.visibility === "public");
    const needsTest = isShared && !isPublicOrPending;
    const testRequirementMet =
        testState.status === "success" && returnedFields.length > 0;
    const saveRequirementMet =
        isEndpointAgent ||
        (needsTest
            ? testRequirementMet && (isEdit || hasToken)
            : (isEdit && !originChanged) || hasToken);
    // A saved model's eligible targets are computed server-side with the same
    // rule the update endpoint validates against, so every id offered can be
    // saved. Creating a model has no id to ask about yet, so it falls back to
    // the catalog filtered by modality alone and relies on the save error.
    const visibleFallbackOptions = [
        ...new Set([
            ...(fallbackCandidates ??
                fallbackOptions
                    .filter(
                        (option) =>
                            option.modality === form.modality &&
                            option.modelId !== endpoint?.modelId,
                    )
                    .map((option) => option.modelId)),
            // A target that has since become ineligible stays listed so editing
            // something else does not silently drop it.
            ...form.fallbacks,
        ]),
    ].sort();
    // One row per chosen target plus an empty row to add the next, so the
    // order on screen is the order they are tried.
    const fallbackRows =
        form.fallbacks.length < MAX_FALLBACK_TARGETS
            ? [...form.fallbacks, ""]
            : form.fallbacks;

    // Setting a row to "None" removes it and closes the gap.
    function setFallbackAt(index: number, modelId: string): void {
        setForm((current) => {
            const next = [...current.fallbacks];
            if (modelId === "") next.splice(index, 1);
            else next[index] = modelId;
            return { ...current, fallbacks: next };
        });
    }
    const canSubmit =
        !isSubmitting &&
        form.name.trim() !== "" &&
        form.title.trim() !== "" &&
        form.url.trim() !== "" &&
        hasValidVisiblePrices &&
        hasValidPerUserRpm &&
        saveRequirementMet;

    const submitDisabledReason =
        isSubmitting || canSubmit
            ? null
            : getCommunityEndpointSubmitDisabledReason({
                  form,
                  isEdit,
                  isEndpointAgent,
                  hasToken,
                  originChanged,
                  needsTest,
                  testState,
                  testRequirementMet,
                  hasValidVisiblePrices,
                  hasValidPerUserRpm,
              });

    const submitButton = (
        <Button
            icon={<BeakerIcon />}
            type="submit"
            intent="commit"
            loading={isSubmitting}
            disabled={!canSubmit}
        >
            {isSubmitting
                ? isEdit
                    ? "Saving…"
                    : "Creating…"
                : isEdit
                  ? "Save"
                  : "Create"}
        </Button>
    );

    const actions = (
        <>
            <Button
                icon={<XIcon />}
                type="button"
                intent="neutral"
                className="disabled:opacity-50"
                onClick={() => onOpenChange(false)}
                disabled={isSubmitting}
            >
                Cancel
            </Button>
            {submitDisabledReason ? (
                <Tooltip
                    triggerAs="span"
                    tapEnabled
                    ariaLabel={submitDisabledReason}
                    content={submitDisabledReason}
                    align="center"
                    className="inline-flex cursor-not-allowed"
                >
                    {submitButton}
                </Tooltip>
            ) : (
                submitButton
            )}
        </>
    );

    return (
        <ResourceDialog
            open={open}
            onOpenChange={onOpenChange}
            size="lg"
            trigger={trigger}
            triggerAsChild
        >
            <form
                onSubmit={handleSubmit}
                className="flex min-h-0 flex-1 flex-col"
                autoComplete="off"
                data-form-type="other"
            >
                <DialogBody actions={actions}>
                    <DialogHeader
                        inBody
                        title={
                            isEndpointAgent
                                ? "Edit endpoint agent"
                                : isEdit
                                  ? "Edit model"
                                  : "Create model"
                        }
                        description={
                            <>
                                {isEndpointAgent
                                    ? "Update its listing and connection."
                                    : "Register an OpenAI-compatible endpoint as a community/{username}/{model-id} model."}{" "}
                                Saved changes take a minute or two to become
                                callable.
                                {!isEdit && (
                                    <>
                                        {" "}
                                        <InlineLink
                                            href={genDocsUrl(
                                                "/tag/publish-a-model",
                                            )}
                                        >
                                            Read the guide
                                        </InlineLink>
                                    </>
                                )}
                            </>
                        }
                    />
                    {error && <Alert intent="danger">{error}</Alert>}

                    {endpoint?.pending && (
                        <Alert intent="info" title="Changes queued">
                            This form shows the queued values. They take effect{" "}
                            {new Date(
                                endpoint.pending.effectiveAt,
                            ).toLocaleString()}
                            .
                        </Alert>
                    )}

                    {cancelsPendingChange && (
                        <Alert
                            intent="danger"
                            title="Queued changes will be cancelled"
                        >
                            Saving this model as{" "}
                            {VISIBILITY_LABELS[form.visibility]} removes its
                            queued changes. Publishing it again starts a new
                            3-hour wait.
                        </Alert>
                    )}

                    <AuthInfoCard>
                        <div className="space-y-3">
                            <ModelListingFields
                                form={form}
                                canPublish={canPublish}
                                isAgent={isEndpointAgent}
                                onChange={(key, value) =>
                                    updateForm(key, value)
                                }
                            />
                        </div>
                    </AuthInfoCard>
                    {!isEndpointAgent && (
                        <AuthInfoCard>
                            <ModelCapabilityFields
                                form={form}
                                modality={form.modality}
                                disabled={isEdit}
                                onModalityChange={(modality) =>
                                    updateForm("modality", modality)
                                }
                                onChange={(key, value) =>
                                    updateForm(key, value)
                                }
                                onInputModalitiesChange={(inputModalities) =>
                                    setForm((current) => ({
                                        ...current,
                                        inputModalities,
                                    }))
                                }
                                onCapabilitiesChange={(capabilities) =>
                                    setForm((current) => ({
                                        ...current,
                                        capabilities,
                                    }))
                                }
                            />
                        </AuthInfoCard>
                    )}
                    {form.visibility !== "private" && (
                        <Alert intent="advisory" title="Public provider duties">
                            Requests are sent to your endpoint. You are
                            responsible for securing caller data and disclosing
                            how you retain, share, train on, or otherwise use
                            it.
                        </Alert>
                    )}

                    <AuthInfoCard>
                        <div className="space-y-3">
                            {form.modality === "text" && (
                                <ModelFormRow
                                    label="Upstream API"
                                    help="Responses endpoints also work through Pollinations Chat Completions."
                                >
                                    <ButtonGroup aria-label="Upstream API">
                                        {(
                                            [
                                                [
                                                    "chat_completions",
                                                    "Chat Completions",
                                                ],
                                                ["responses", "Responses"],
                                            ] as const
                                        ).map(([api, label]) => (
                                            <TabButton
                                                key={api}
                                                active={form.api === api}
                                                onClick={() =>
                                                    updateForm("api", api)
                                                }
                                                size="sm"
                                                className="gap-1.5"
                                            >
                                                {form.api === api && (
                                                    <CheckIcon className="h-3.5 w-3.5" />
                                                )}
                                                {label}
                                            </TabButton>
                                        ))}
                                    </ButtonGroup>
                                </ModelFormRow>
                            )}

                            <div className="space-y-3">
                                <ModelFormRow
                                    label={
                                        form.modality === "video"
                                            ? "Video endpoint URL"
                                            : "Endpoint URL"
                                    }
                                    help={
                                        form.modality === "text"
                                            ? "The exact URL called for the selected API."
                                            : form.modality === "video"
                                              ? "The exact URL Pollinations calls to generate a video."
                                              : "OpenAI-compatible /v1 base URL, or full image/edit/transcription/speech URL."
                                    }
                                >
                                    <Field.Input asChild>
                                        <Input
                                            className="w-full min-w-0"
                                            name="community-endpoint-url"
                                            type="url"
                                            inputMode="url"
                                            value={form.url}
                                            placeholder={
                                                form.modality === "text"
                                                    ? `https://api.example.com/v1/${form.api === "responses" ? "responses" : "chat/completions"}`
                                                    : form.modality === "video"
                                                      ? "https://api.example.com/generate-video"
                                                      : "https://api.example.com/v1"
                                            }
                                            autoComplete="off"
                                            autoCapitalize="none"
                                            spellCheck={false}
                                            required
                                            onChange={(e) =>
                                                updateForm(
                                                    "url",
                                                    e.target.value,
                                                )
                                            }
                                        />
                                    </Field.Input>
                                </ModelFormRow>
                                {isEndpointAgent && (
                                    <ModelFormRow
                                        label="Agent model ID"
                                        help="Model ID sent to the endpoint with each request."
                                    >
                                        <Field.Input asChild>
                                            <Input
                                                className="w-full min-w-0"
                                                name="community-upstream-id"
                                                value={form.upstreamModel}
                                                autoComplete="off"
                                                autoCapitalize="none"
                                                spellCheck={false}
                                                required
                                                onChange={(event) =>
                                                    updateForm(
                                                        "upstreamModel",
                                                        event.target.value,
                                                    )
                                                }
                                            />
                                        </Field.Input>
                                    </ModelFormRow>
                                )}
                                {!isEndpointAgent && (
                                    <ModelFormRow
                                        label="API bearer token"
                                        help={
                                            isEdit
                                                ? "Leave blank to keep the saved token. Enter a token to fetch models, test, replace it, or move to another host."
                                                : "Stored encrypted and sent as Authorization: Bearer to your endpoint."
                                        }
                                    >
                                        <Field.Input asChild>
                                            <Input
                                                className="w-full min-w-0"
                                                name="community-api-bearer-token"
                                                type="password"
                                                value={form.bearerToken}
                                                placeholder={
                                                    isEdit
                                                        ? "Re-enter token"
                                                        : undefined
                                                }
                                                autoComplete="new-password"
                                                autoCapitalize="none"
                                                data-lpignore="true"
                                                data-1p-ignore="true"
                                                data-bwignore="true"
                                                required={
                                                    !isEdit || originChanged
                                                }
                                                onChange={(e) =>
                                                    updateForm(
                                                        "bearerToken",
                                                        e.target.value,
                                                    )
                                                }
                                            />
                                        </Field.Input>
                                    </ModelFormRow>
                                )}

                                {!isEndpointAgent &&
                                    form.modality !== "video" && (
                                        <ModelFormRow
                                            label="Provider model ID"
                                            help={
                                                canFetchModels
                                                    ? providerModelHelper(
                                                          [],
                                                          idleAction,
                                                      )
                                                    : "Model ID sent to the Responses endpoint. Model discovery is not required."
                                            }
                                            action={
                                                canFetchModels && (
                                                    <Button
                                                        type="button"
                                                        size="sm"
                                                        intent="info"
                                                        className="shrink-0 text-sm"
                                                        loading={
                                                            modelListState.status ===
                                                            "loading"
                                                        }
                                                        disabled={
                                                            !hasToken ||
                                                            form.url.trim() ===
                                                                ""
                                                        }
                                                        onClick={() =>
                                                            void handleFetchModels()
                                                        }
                                                    >
                                                        {modelListState.status ===
                                                        "loading"
                                                            ? "Fetching…"
                                                            : "Fetch models"}
                                                    </Button>
                                                )
                                            }
                                        >
                                            <EditableCombobox
                                                name="community-upstream-id"
                                                value={form.upstreamModel}
                                                options={modelOptions}
                                                placeholder={
                                                    form.modality === "image"
                                                        ? "gpt-image-2"
                                                        : form.modality ===
                                                            "transcription"
                                                          ? "whisper-1"
                                                          : form.modality ===
                                                              "speech"
                                                            ? "kokoro"
                                                            : form.modality ===
                                                                "embedding"
                                                              ? "text-embedding-3-small"
                                                              : "gpt-4o-mini"
                                                }
                                                align="end"
                                                open={providerModelMenuOpen}
                                                onOpenChange={
                                                    setProviderModelMenuOpen
                                                }
                                                emptyMessage="No fetched models match."
                                                autoComplete="off"
                                                autoCapitalize="none"
                                                spellCheck={false}
                                                data-lpignore="true"
                                                data-1p-ignore="true"
                                                data-bwignore="true"
                                                onChange={(value) =>
                                                    updateForm(
                                                        "upstreamModel",
                                                        value,
                                                    )
                                                }
                                            />
                                            {canFetchModels &&
                                                modelListState.status !==
                                                    "idle" && (
                                                    <output
                                                        className={
                                                            modelListState.status ===
                                                            "error"
                                                                ? "mt-2 block text-sm text-intent-danger-text"
                                                                : "mt-2 block text-sm text-theme-text-muted"
                                                        }
                                                    >
                                                        {providerModelHelper(
                                                            modelOptions,
                                                            modelListState,
                                                        )}
                                                    </output>
                                                )}
                                        </ModelFormRow>
                                    )}
                            </div>

                            {!isEndpointAgent && (
                                <div className="flex flex-wrap items-center gap-3">
                                    <Button
                                        type="button"
                                        intent="info"
                                        onClick={() => void handleTest()}
                                        loading={testState.status === "loading"}
                                        disabled={
                                            !hasToken || form.url.trim() === ""
                                        }
                                    >
                                        {testState.status === "loading"
                                            ? "Testing…"
                                            : "Test"}
                                    </Button>
                                    {testState.status === "error" &&
                                        testState.message && (
                                            <p className="text-sm text-intent-danger-text">
                                                {testState.message}
                                            </p>
                                        )}
                                    {testState.status === "success" &&
                                        testState.message && (
                                            <p className="text-sm text-theme-text-muted">
                                                {testState.message}
                                            </p>
                                        )}
                                </div>
                            )}
                        </div>
                    </AuthInfoCard>
                    {isShared && (
                        <AuthInfoCard>
                            <div className="space-y-3">
                                {form.modality === "speech" && (
                                    <ModelFormRow
                                        label="Billing unit"
                                        help="What the price counts in the caller's text. Non-Latin text has more UTF-8 bytes than characters (3 for a Chinese or Arabic character), so the same rate costs callers more per byte. On a public model a new unit takes effect after the same delay as a price change."
                                    >
                                        <ButtonGroup aria-label="Billing unit">
                                            {(
                                                [
                                                    ["character", "Characters"],
                                                    ["byte", "UTF-8 bytes"],
                                                ] as const
                                            ).map(([unit, label]) => (
                                                <TabButton
                                                    key={unit}
                                                    active={
                                                        form.speechPricing ===
                                                        unit
                                                    }
                                                    onClick={() =>
                                                        updateForm(
                                                            "speechPricing",
                                                            unit,
                                                        )
                                                    }
                                                    size="sm"
                                                    className="gap-1.5"
                                                >
                                                    {form.speechPricing ===
                                                        unit && (
                                                        <CheckIcon className="h-3.5 w-3.5" />
                                                    )}
                                                    {label}
                                                </TabButton>
                                            ))}
                                        </ButtonGroup>
                                    </ModelFormRow>
                                )}
                                <PriceGroups
                                    form={form}
                                    modality={form.modality}
                                    imagePricing={form.imagePricing}
                                    testState={testState}
                                    visiblePriceKeys={visiblePriceKeys}
                                    onChange={updateForm}
                                />
                            </div>
                        </AuthInfoCard>
                    )}
                    <AuthInfoCard>
                        <div className="space-y-3">
                            {isShared && (
                                <ModelFormRow
                                    label="Accepted balance"
                                    help={
                                        form.paidOnly
                                            ? "Only the paid balance qualifies. At zero price, callers need a positive paid balance. Generation deducts no credit, but safety fees and shared limits still apply."
                                            : "Callers can use their Quest or paid balance. At zero price, either balance must be positive."
                                    }
                                >
                                    <ButtonGroup aria-label="Accepted balance">
                                        <TabButton
                                            active={!form.paidOnly}
                                            onClick={() =>
                                                setForm((current) => ({
                                                    ...current,
                                                    paidOnly: false,
                                                }))
                                            }
                                            size="sm"
                                            className="min-w-24 gap-1.5"
                                        >
                                            {!form.paidOnly && (
                                                <CheckIcon className="h-3.5 w-3.5" />
                                            )}
                                            Any
                                        </TabButton>
                                        <TabButton
                                            active={form.paidOnly}
                                            onClick={() =>
                                                setForm((current) => ({
                                                    ...current,
                                                    paidOnly: true,
                                                }))
                                            }
                                            size="sm"
                                            className="min-w-24 gap-1.5"
                                        >
                                            {form.paidOnly && (
                                                <CheckIcon className="h-3.5 w-3.5" />
                                            )}
                                            Paid only
                                        </TabButton>
                                    </ButtonGroup>
                                </ModelFormRow>
                            )}
                            <ModelFormRow
                                label="Per-user RPM"
                                help={
                                    <ul className="list-disc space-y-1 pl-4">
                                        <li>
                                            Requests per minute each account can
                                            make to this model. Leave empty for
                                            no limit.
                                        </li>
                                        {!isEndpointAgent && (
                                            <li>
                                                <strong>Free models:</strong>{" "}
                                                {FREE_MODEL_LIMITS} You can set
                                                a lower limit, not a higher one.
                                            </li>
                                        )}
                                    </ul>
                                }
                            >
                                <Input
                                    name="community-per-user-rpm"
                                    aria-label="Per-user RPM value"
                                    type="number"
                                    step="any"
                                    placeholder="Optional"
                                    disabled={isSubmitting}
                                    value={form.perUserRpm}
                                    onChange={(event) =>
                                        updateForm(
                                            "perUserRpm",
                                            event.target.value,
                                        )
                                    }
                                    className="w-[116px]"
                                    hideNumberSteppers
                                />
                            </ModelFormRow>
                        </div>
                    </AuthInfoCard>
                    {!isEndpointAgent && canCheckPrompts(form.modality) && (
                        <AuthInfoCard>
                            <SafetyFeatureSelector
                                hasFallbacks={form.fallbacks.length > 0}
                                value={form.requiredSafetyFeatures}
                                disabled={isSubmitting}
                                onChange={(requiredSafetyFeatures) =>
                                    setForm((current) => ({
                                        ...current,
                                        requiredSafetyFeatures,
                                    }))
                                }
                            />
                        </AuthInfoCard>
                    )}
                    {isShared && (
                        <AuthInfoCard>
                            <ModelFormRow
                                label="Fallback models"
                                help={`Optional. Tried in order when this model's upstream fails, up to ${MAX_FALLBACK_TARGETS}. Each must be a Pollinations model or another public community model of the same modality, priced at or below this one.`}
                            >
                                <div className="flex flex-col gap-2">
                                    {fallbackRows.map((selected, index) => (
                                        <Dropdown
                                            key={selected || "new-fallback"}
                                            portalled={false}
                                            align="start"
                                            className="w-[var(--reference-width)] min-w-0 p-1"
                                            trigger={(open) => (
                                                <Button
                                                    type="button"
                                                    intent="neutral"
                                                    aria-label={`Fallback model ${index + 1}: ${selected || "None"}`}
                                                    className="w-full min-w-0 self-stretch justify-between gap-2"
                                                >
                                                    <span className="min-w-0 truncate font-mono text-sm">
                                                        {selected ||
                                                            (index === 0
                                                                ? "None"
                                                                : "None (remove)")}
                                                    </span>
                                                    <ChevronIcon
                                                        expanded={open}
                                                        className="h-4 w-4 shrink-0"
                                                    />
                                                </Button>
                                            )}
                                        >
                                            {(close) => (
                                                <ScrollArea className="max-h-64">
                                                    <DropdownItem
                                                        onClick={() => {
                                                            setFallbackAt(
                                                                index,
                                                                "",
                                                            );
                                                            close();
                                                        }}
                                                    >
                                                        {index === 0
                                                            ? "None"
                                                            : "None (remove)"}
                                                    </DropdownItem>
                                                    {visibleFallbackOptions
                                                        .filter(
                                                            (modelId) =>
                                                                modelId ===
                                                                    selected ||
                                                                !form.fallbacks.includes(
                                                                    modelId,
                                                                ),
                                                        )
                                                        .map((modelId) => (
                                                            <DropdownItem
                                                                key={modelId}
                                                                className={
                                                                    modelId ===
                                                                    selected
                                                                        ? "bg-theme-fill text-theme-on-fill"
                                                                        : undefined
                                                                }
                                                                onClick={() => {
                                                                    setFallbackAt(
                                                                        index,
                                                                        modelId,
                                                                    );
                                                                    close();
                                                                }}
                                                            >
                                                                <span className="truncate font-mono">
                                                                    {modelId}
                                                                </span>
                                                            </DropdownItem>
                                                        ))}
                                                </ScrollArea>
                                            )}
                                        </Dropdown>
                                    ))}
                                </div>
                            </ModelFormRow>
                        </AuthInfoCard>
                    )}
                    {endpoint && testableModelId && (
                        <div className="mr-auto">
                            <OpenWebUiLink
                                modelId={testableModelId}
                                title={endpoint.title}
                            />
                        </div>
                    )}
                </DialogBody>
            </form>
        </ResourceDialog>
    );
}
