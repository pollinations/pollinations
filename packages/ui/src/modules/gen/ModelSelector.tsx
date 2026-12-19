import type { ModelCategory, ModelInfo } from "@pollinations/sdk";
import { useModelOptions } from "../../hooks/use-model-options.ts";
import { Button } from "../../primitives/Button.tsx";
import { ChevronIcon } from "../../primitives/ChevronIcon.tsx";
import { Dropdown } from "../../primitives/Dropdown.tsx";
import { ScrollArea } from "../../primitives/ScrollArea.tsx";
import { TabButton } from "../../primitives/TabButton.tsx";
import { ModelAccessIcon } from "./ModelAccessIcon.tsx";

export type ModelSelectorCategory = ModelCategory;

type ModelSelectorProps = {
    models: readonly ModelInfo[];
    category: ModelSelectorCategory;
    value: string;
    isLoading?: boolean;
    onChange: (modelId: string) => void;
};

const CATEGORY_LABELS: Record<ModelSelectorCategory, string> = {
    image: "Image",
    video: "Video",
    text: "Text",
    decision: "Decision",
    audio: "Audio",
    "3d": "3D",
    embedding: "Embeddings",
    realtime: "Realtime",
};

/** Human-readable label for a model category, e.g. "embedding" -> "Embeddings". */
export function categoryLabel(category: ModelSelectorCategory): string {
    return CATEGORY_LABELS[category];
}

export function ModelSelector({
    models,
    category,
    value,
    isLoading = false,
    onChange,
}: ModelSelectorProps) {
    const { options, current } = useModelOptions({ models, category, value });
    const modelLabel = current ? current.label : "Select";
    const accessibleLabel = current
        ? `${CATEGORY_LABELS[category]} model: ${modelLabel}`
        : `Select ${CATEGORY_LABELS[category].toLowerCase()} model`;

    return (
        <Dropdown
            align="start"
            className="polli:w-[min(24rem,calc(100vw-2rem))] polli:p-2"
            trigger={(open) => (
                <Button
                    type="button"
                    aria-label={accessibleLabel}
                    className="polli:min-w-64 polli:max-w-full polli:self-start polli:justify-between polli:gap-2"
                >
                    <span className="polli:flex polli:min-w-0 polli:items-center polli:gap-2">
                        <span className="polli:truncate">{modelLabel}</span>
                        {current && (
                            <ModelAccessIcon paidOnly={current.paidOnly} />
                        )}
                    </span>
                    <ChevronIcon expanded={open} />
                </Button>
            )}
        >
            {(close) =>
                isLoading ? (
                    <p className="polli:m-0 polli:px-2 polli:py-2 polli:text-sm polli:text-theme-text-soft">
                        Loading models...
                    </p>
                ) : (
                    <ScrollArea className="polli:max-h-80 polli:pr-2">
                        <div className="polli:flex polli:flex-col polli:gap-1">
                            {options.map((option) => {
                                const { id } = option;
                                const isActive = value === id;
                                return (
                                    <TabButton
                                        key={id}
                                        active={isActive}
                                        size="sm"
                                        variant="ghost"
                                        className="polli:w-full polli:justify-start polli:text-left"
                                        onClick={() => {
                                            onChange(id);
                                            close();
                                        }}
                                    >
                                        <span className="polli:flex polli:min-w-0 polli:flex-col polli:gap-0.5">
                                            <span className="polli:flex polli:min-w-0 polli:items-center polli:gap-2">
                                                <span className="polli:truncate">
                                                    {option.label}
                                                </span>
                                                <ModelAccessIcon
                                                    paidOnly={option.paidOnly}
                                                />
                                            </span>
                                            {option.description && (
                                                <span className="polli:truncate polli:text-xs polli:font-normal polli:text-theme-text-muted">
                                                    {option.description}
                                                </span>
                                            )}
                                        </span>
                                    </TabButton>
                                );
                            })}
                        </div>
                    </ScrollArea>
                )
            }
        </Dropdown>
    );
}
