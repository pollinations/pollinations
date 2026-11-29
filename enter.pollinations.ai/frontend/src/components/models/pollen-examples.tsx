/**
 * Dynamic balance examples component for FAQ
 * Shows 2 examples each from video, image, and text models
 */

import { ChatIcon, ImageIcon, InlineLink, VideoIcon } from "@pollinations/ui";
import { type FC, type ReactNode, useEffect, useMemo, useState } from "react";
import { calculatePerPollen } from "./calculations.ts";
import {
    type ApiModelInfo,
    fetchModelCatalog,
    getModelPricesFromCatalog,
} from "./model-catalog.ts";
import type { ModelPrice } from "./types.ts";
import { useModelStats } from "./use-model-stats.ts";

type ExampleModel = {
    name: string;
    label: string;
    perPollen: string;
    unit: string;
};

const getUnit = (model: ModelPrice): string => {
    if (model.type === "video") return "clip";
    if (model.type === "image") return "image";
    return "chat";
};

function estimateLabel({ perPollen, unit }: ExampleModel): string {
    if (perPollen === "∞") return "Free";
    const singular = perPollen === "1" || perPollen === "<1";
    return `${perPollen} ${unit}${singular ? "" : "s"}`;
}

const getExamples = (
    allModels: ModelPrice[],
): {
    video: ExampleModel[];
    image: ExampleModel[];
    text: ExampleModel[];
} => {
    const pickTwo = (
        models: ModelPrice[],
        type: "video" | "image" | "text",
    ): ExampleModel[] => {
        const filtered = models
            .filter((m) => m.type === type)
            .map((m) => ({
                name: m.name,
                label: m.displayName || m.name,
                perPollen: calculatePerPollen(m),
                unit: getUnit(m),
            }))
            .filter((m) => m.perPollen !== "—")
            .sort((a, b) => {
                const aNum = parseFloat(a.perPollen.replace(/[KM]/g, "")) || 0;
                const bNum = parseFloat(b.perPollen.replace(/[KM]/g, "")) || 0;
                const aMult = a.perPollen.includes("M")
                    ? 1000000
                    : a.perPollen.includes("K")
                      ? 1000
                      : 1;
                const bMult = b.perPollen.includes("M")
                    ? 1000000
                    : b.perPollen.includes("K")
                      ? 1000
                      : 1;
                return bNum * bMult - aNum * aMult;
            });

        if (filtered.length <= 2) return filtered;
        return [filtered[0], filtered[filtered.length - 1]];
    };

    return {
        video: pickTwo(allModels, "video"),
        image: pickTwo(allModels, "image"),
        text: pickTwo(allModels, "text"),
    };
};

const CategorySection: FC<{
    icon: ReactNode;
    title: string;
    models: ExampleModel[];
}> = ({ icon, title, models }) => {
    if (models.length === 0) return null;

    return (
        <div className="min-w-0 rounded-xl border border-divider bg-surface-opaque px-3 py-3">
            <h6 className="flex items-center gap-2 text-sm font-semibold text-theme-text-strong">
                {icon} {title}
            </h6>
            <ul className="mt-2 divide-y divide-divider">
                {models.map((model) => (
                    <li key={model.name} className="py-2">
                        <div
                            className="text-sm font-medium text-theme-text-base wrap-anywhere"
                            title={model.name}
                        >
                            {model.label}
                        </div>
                        <div className="mt-1 text-lg leading-tight font-semibold tabular-nums text-theme-text-strong">
                            {estimateLabel(model)}
                        </div>
                    </li>
                ))}
            </ul>
        </div>
    );
};

export const PollenExamples: FC = () => {
    const [catalogModels, setCatalogModels] = useState<ApiModelInfo[]>([]);
    const { stats } = useModelStats();

    useEffect(() => {
        let cancelled = false;

        fetchModelCatalog()
            .then((models) => {
                if (!cancelled) setCatalogModels(models);
            })
            .catch(() => {
                if (!cancelled) setCatalogModels([]);
            });

        return () => {
            cancelled = true;
        };
    }, []);

    const examples = useMemo(() => {
        const allModels = getModelPricesFromCatalog(catalogModels, stats);
        return getExamples(allModels);
    }, [catalogModels, stats]);

    if (
        examples.video.length === 0 &&
        examples.image.length === 0 &&
        examples.text.length === 0
    ) {
        return null;
    }

    return (
        <div className="@container space-y-3 border-t border-divider pt-4">
            <h5 className="font-semibold text-theme-text-strong">
                What $1 gets you
            </h5>
            <div className="grid gap-2.5 @min-[29rem]:grid-cols-3">
                <CategorySection
                    icon={
                        <VideoIcon className="size-4 text-intent-alpha-text" />
                    }
                    title="Video"
                    models={examples.video}
                />
                <CategorySection
                    icon={
                        <ImageIcon className="size-4 text-intent-news-text" />
                    }
                    title="Image"
                    models={examples.image}
                />
                <CategorySection
                    icon={<ChatIcon className="size-4 text-intent-info-text" />}
                    title="Text"
                    models={examples.text}
                />
            </div>
            <p className="text-xs text-theme-text-muted">
                Estimates reflect typical usage. See current rates in{" "}
                <InlineLink href="/models">Models</InlineLink>.
            </p>
        </div>
    );
};
