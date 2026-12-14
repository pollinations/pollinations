import { STAGING_WORKERS } from "./public-urls";

// Render inside the active sign-in dialog so keyboard users can reach it.
export function StagingBar() {
    return (
        <form
            method="post"
            action={`${STAGING_WORKERS.enter}/auth/logout`}
            style={{
                position: "fixed",
                bottom: 0,
                left: 0,
                zIndex: 9999,
                background: "#191919",
                color: "white",
                font: "13px system-ui",
                padding: "0 10px env(safe-area-inset-bottom)",
            }}
        >
            Staging ·{" "}
            <button
                type="submit"
                aria-label="Sign out of staging"
                style={{
                    font: "inherit",
                    color: "inherit",
                    minHeight: 26,
                    textDecoration: "underline",
                    cursor: "pointer",
                }}
            >
                Sign out
            </button>
        </form>
    );
}
