import { z } from "zod";
import { fetchJson } from "../fetch.js";

// Android package ids: dot-separated segments, each starting with a letter.
const PACKAGE_ID = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;

export async function fdroidVersions({ package: packageId }) {
    if (!PACKAGE_ID.test(packageId))
        throw new Error("Use an Android package id such as org.fdroid.fdroid");
    const data = await fetchJson(
        `https://f-droid.org/api/v1/packages/${encodeURIComponent(packageId)}`,
    );
    if (!Array.isArray(data.packages))
        throw new Error("f-droid.org returned an unexpected response");
    const versions = data.packages.map(({ versionName, versionCode }) => ({
        versionName,
        versionCode,
    }));
    const suggested = versions.find(
        (version) => version.versionCode === data.suggestedVersionCode,
    );
    return {
        package: data.packageName ?? packageId,
        suggestedVersionCode: data.suggestedVersionCode ?? null,
        suggestedVersion: suggested?.versionName ?? null,
        versions,
        registryUrl: `https://f-droid.org/packages/${encodeURIComponent(packageId)}/`,
    };
}

export const fdroidTools = [
    [
        "fdroid_versions",
        "List the versions of an F-Droid package by its exact Android package id, e.g. org.fdroid.fdroid. Returns the suggested (recommended) version and every published version with its version code, plus the F-Droid page. There is no search endpoint: the exact package id is required. F-Droid lists free and open-source Android apps only. No key needed.",
        {
            package: z
                .string()
                .trim()
                .min(1)
                .max(214)
                .describe("Exact Android package id, e.g. org.fdroid.fdroid"),
        },
        fdroidVersions,
    ],
];
