type Props = {
    busyLabel: string | null;
    error: string | null;
    hasResult: boolean;
};

export function RunAnnouncement({ busyLabel, error, hasResult }: Props) {
    const message = busyLabel ?? error ?? (hasResult ? "Result ready." : "");
    return (
        <div role="status" aria-atomic="true" className="sr-only">
            {message}
        </div>
    );
}
