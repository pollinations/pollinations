import { readdirSync } from "node:fs";

// Only static dashboard pages. OAuth and other standalone flows stay opt-in.
const routes = new URL(
    "../../../enter.pollinations.ai/frontend/src/routes/",
    import.meta.url,
);
export const dashboardPaths = readdirSync(routes).flatMap((file) => {
    const slug = /^_dashboard\.([\w-]+)\.tsx$/.exec(file)?.[1];
    return slug && slug !== "sign-in" ? [`/${slug}`] : [];
});

export const enterPages = [
    "/",
    ...dashboardPaths,
    "/device",
    "/error",
    "/merge",
    "/top-up",
    "/edit-key",
    "/privacy",
    "/refunds",
    "/terms",
];
