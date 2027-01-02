import { useEffect } from "react";
import { acquireDocumentFileDropGuard } from "../lib/document-file-drop-guard.ts";

/**
 * Stops a file dropped beside a drop target from navigating the browser away.
 * Mounted callers share one document listener.
 */
export function useFileDropGuard(): void {
    useEffect(() => acquireDocumentFileDropGuard(document), []);
}
