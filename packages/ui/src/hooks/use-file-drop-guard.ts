import { useEffect } from "react";
import { acquireDocumentFileDropGuard } from "../lib/document-file-drop-guard.ts";

/**
 * Prevents the browser from navigating to a file dropped outside an upload
 * control while mounted. All upload controls share one document-level guard.
 */
export function useFileDropGuard(): void {
    useEffect(() => acquireDocumentFileDropGuard(document), []);
}
