import { ConfirmationDialog } from "@pollinations/ui";
import { ResourceConfirmationContent } from "./resource-confirmation-content.tsx";
import type { ManagedAgent } from "./types.ts";

export function AgentDeleteConfirmation({
    agent,
    loading,
    onConfirm,
    onCancel,
}: {
    agent: ManagedAgent | null;
    loading: boolean;
    onConfirm: () => void;
    onCancel: () => void;
}) {
    return (
        <ConfirmationDialog
            open={!!agent}
            title="Delete agent?"
            confirmLabel={loading ? "Deleting…" : "Delete"}
            loading={loading}
            onConfirm={onConfirm}
            onCancel={onCancel}
        >
            <ResourceConfirmationContent resource={agent?.title ?? agent?.name}>
                This removes the agent and its model registration and cannot be
                undone.
            </ResourceConfirmationContent>
        </ConfirmationDialog>
    );
}
