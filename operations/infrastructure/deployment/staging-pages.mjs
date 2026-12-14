// Static Enter pages behind the team gate. API access is checked separately.
export const dashboardPaths = [
    "/account",
    "/activity",
    "/agents",
    "/keys",
    "/media",
    "/models",
    "/my-apps",
    "/my-models",
    "/news",
    "/pollen",
    "/quests",
    "/sandboxes",
];

export const enterPages = [
    "/",
    ...dashboardPaths,
    "/error",
    "/privacy",
    "/refunds",
    "/terms",
];
