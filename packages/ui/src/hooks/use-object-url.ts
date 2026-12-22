import { useEffect, useState } from "react";

/** A blob: URL for a file, revoked when it changes. Empty on the first render. */
export function useObjectUrl(blob: Blob): string {
    const [url, setUrl] = useState("");
    useEffect(() => {
        const next = URL.createObjectURL(blob);
        setUrl(next);
        return () => URL.revokeObjectURL(next);
    }, [blob]);
    return url;
}
