export function StagingBar() {
    return (
        <div
            style={{
                position: "fixed",
                inset: "auto 0 0",
                zIndex: 9999,
                pointerEvents: "none",
                paddingBottom: "env(safe-area-inset-bottom)",
                background: "var(--polli-color-fill)",
                color: "var(--polli-color-on-fill)",
                font: "700 11px/20px var(--polli-font-body)",
                letterSpacing: "0.16em",
                textAlign: "center",
            }}
        >
            STAGING · {import.meta.env.VITE_STAGING_LABEL ?? "LOCAL"}
        </div>
    );
}
