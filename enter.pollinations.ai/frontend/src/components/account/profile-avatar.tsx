import { cn } from "@pollinations/ui";
import { useState } from "react";

export function ProfileAvatar({
    name,
    src,
}: {
    name: string;
    src?: string | null;
}) {
    const [failed, setFailed] = useState<string>();
    if (src && src !== failed)
        return (
            <img
                src={src}
                alt=""
                className="size-8 shrink-0 rounded-full object-cover"
                onError={() => setFailed(src)}
            />
        );

    if (!name.trim()) return null;
    const parts = name.trim().split(/\s+/);
    const initials =
        parts.length > 1
            ? (parts[0][0] ?? "") + (parts.at(-1)?.[0] ?? "")
            : parts[0].slice(0, 2);
    return (
        <span
            data-theme="accent"
            aria-hidden="true"
            className={cn(
                "size-8 text-xs",
                "inline-flex shrink-0 items-center justify-center rounded-full bg-theme-bg-pale font-semibold text-theme-text-strong",
            )}
        >
            {initials.toUpperCase()}
        </span>
    );
}
