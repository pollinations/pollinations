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
    perDollar: string;
    unit: string;
};

const getUnit = (model: ModelPrice): string => {
    if (model.type === "video") return "clip";
    if (model.type === "image") return "image";
    return "chat";
};

function estimateLabel({ perDollar, unit }: ExampleModel): string {
    if (perDollar === "∞") return "Free";
    const singular = perDollar === "1" || perDollar === "<1";
    return `${perDollar} ${unit}${singular ? "" : "s"}`;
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
                perDollar: calculatePerPollen(m),
                unit: getUnit(m),
            }))
            .filter((m) => m.perDollar !== "—")
            .sort((a, b) => {
                const aNum = parseFloat(a.perDollar.replace(/[KM]/g, "")) || 0;
                const bNum = parseFloat(b.perDollar.replace(/[KM]/g, "")) || 0;
                const aMult = a.perDollar.includes("M")
                    ? 1000000
                    : a.perDollar.includes("K")
                      ? 1000
                      : 1;
                const bMult = b.perDollar.includes("M")
                    ? 1000000
                    : b.perDollar.includes("K")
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
        <div className="min-w-0 rounded-xl bg-surface-block px-3 py-3">
            <h5 className="flex items-center gap-2 text-sm font-semibold text-theme-text-strong">
                {icon} {title}
            </h5>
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

export const PriceExamples: FC = () => {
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
        return (
            <p className="text-sm text-theme-text-muted">
                See current rates in{" "}
                <InlineLink href="/models">Models</InlineLink>.
            </p>
        );
    }

    return (
        <div className="@container mt-1 space-y-3">
            <h4 className="font-semibold text-theme-text-strong">
                What $1 gets you
            </h4>
            <div className="grid gap-2.5 @min-[29rem]:grid-cols-3">
                <CategorySection
                    icon={
                        <VideoIcon className="size-4 text-theme-text-muted" />
                    }
                    title="Video"
                    models={examples.video}
                />
                <CategorySection
                    icon={
                        <ImageIcon className="size-4 text-theme-text-muted" />
                    }
                    title="Image"
                    models={examples.image}
                />
                <CategorySection
                    icon={<ChatIcon className="size-4 text-theme-text-muted" />}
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
