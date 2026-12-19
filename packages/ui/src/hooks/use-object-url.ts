import { useEffect, useState } from "react";

/**
 * A stable object URL for a file or blob, revoked when it changes or the
 * component unmounts. Empty until the URL exists, so a player can wait for it.
 */
export function useObjectUrl(file: Blob | null | undefined): string {
    const [url, setUrl] = useState("");

    useEffect(() => {
        if (!file) {
            setUrl("");
            return;
        }
        const src = URL.createObjectURL(file);
        setUrl(src);
        return () => URL.revokeObjectURL(src);
    }, [file]);

    return url;
}
