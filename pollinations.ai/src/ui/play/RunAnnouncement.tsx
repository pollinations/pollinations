type Props = {
    busyLabel: string | null;
    hasResult: boolean;
};

export function RunAnnouncement({ busyLabel, hasResult }: Props) {
    const message = busyLabel ?? (hasResult ? "Result ready." : "");
    return (
        <div role="status" aria-atomic="true" className="sr-only">
            {message}
        </div>
    );
}
