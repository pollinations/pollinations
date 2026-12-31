import { useEffect, useState } from "react";
import { type ApiModelInfo, fetchModelCatalog } from "./model-catalog.ts";

/** The public model catalog; undefined until loaded, empty when it fails. */
export function useModelCatalog(): ApiModelInfo[] | undefined {
    const [catalog, setCatalog] = useState<ApiModelInfo[]>();

    useEffect(() => {
        let cancelled = false;

        fetchModelCatalog()
            .then((models) => {
                if (!cancelled) setCatalog(models);
            })
            .catch(() => {
                if (!cancelled) setCatalog([]);
            });

        return () => {
            cancelled = true;
        };
    }, []);

    return catalog;
}
