import { useEffect, useState } from "react";

/**
 * Object URL for a blob or file, revoked on cleanup. Returns "" until the URL
 * exists and whenever `blob` is nullish, so callers can disable preview.
 */
export function useObjectUrl(blob: Blob | null | undefined): string {
    const [url, setUrl] = useState("");
    useEffect(() => {
        if (!blob) {
            setUrl("");
            return;
        }
        const src = URL.createObjectURL(blob);
        setUrl(src);
        return () => URL.revokeObjectURL(src);
    }, [blob]);
    return url;
}
