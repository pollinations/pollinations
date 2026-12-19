import { useEffect, useState } from "react";

/**
 * Object URL for a Blob, created after mount and revoked when the Blob
 * changes or the component unmounts. "" until created, and for no Blob.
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
