import { cn } from "@pollinations/ui";
import type { ReactNode } from "react";
import { type ArtPage, useArt } from "../../art";
import { HERO_IMAGE_SIZES } from "../../art-config";

export const postHeroSpacingClassName = "-mt-5 sm:-mt-8";

/**
 * Website-only painted hero backdrop; shared controls inside come from
 * @pollinations/ui. From `sm` up the scene sits behind the copy; on phones it
 * is a banner above the copy, cropped to its right side where the cast stands.
 *
 * Home uses a short two-line headline alongside a larger scene.
 */
export function HeroScene({
    page,
    compactBottom = false,
    children,
}: {
    page: ArtPage;
    compactBottom?: boolean;
    children: ReactNode;
}) {
    const scene = useArt(page, "hero");

    return (
        <section className="-mx-5 -mt-10 relative flex flex-col sm:-mx-8 sm:-mt-16 sm:flex-row sm:items-start md:-mx-18">
            <img
                src={scene.src}
                srcSet={scene.srcSet}
                sizes={HERO_IMAGE_SIZES}
                alt=""
                aria-hidden="true"
                width={2048}
                height={854}
                fetchPriority="high"
                className={cn(
                    "hero-scene pointer-events-none aspect-[3/2] w-full select-none object-cover object-right sm:absolute sm:top-0 sm:right-0 sm:aspect-auto sm:h-auto",
                    page === "home" && "max-sm:aspect-[2.1] sm:w-[86%]",
                )}
            />
            <div
                className={cn(
                    "relative flex w-full max-w-none min-w-0 flex-col gap-6 px-5 sm:max-w-[70%] sm:gap-8 sm:px-8 sm:pt-16 md:px-18 lg:max-w-[58%]",
                    compactBottom ? "pb-0" : "pb-14 sm:pb-16",
                    page === "home" &&
                        "gap-5 pb-0 sm:max-w-[60%] sm:gap-5 sm:pt-10 sm:pb-0 lg:pt-12",
                )}
            >
                {children}
            </div>
        </section>
    );
}
