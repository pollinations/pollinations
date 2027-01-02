import type { AccountPermission } from "@pollinations/sdk";
import type { PolliProviderProps } from "@pollinations/sdk/react";
import {
    type AppUserMenuProps,
    MENU_LINK_ICONS,
} from "../modules/app-user-menu/AppUserMenu.tsx";

/** Attributes `<polli-connect>` reads; changing one re-renders it. */
export const CONNECT_ATTRIBUTES = [
    "app-key",
    "name",
    "budget",
    "expiry",
    "models",
    "permissions",
    "enter-url",
    "hide-buy-pollen",
    "menu-links",
    "label",
] as const;

/**
 * Maps the element's attributes to the SDK's sign-in options. The key stays in
 * sessionStorage, as allowed by the Connect User Wallets guide for browser apps.
 */
export function connectOptions(
    element: Pick<Element, "getAttribute">,
): Omit<PolliProviderProps, "children"> {
    const text = (name: string) => element.getAttribute(name)?.trim() || "";
    const number = (name: string) => {
        const value = Number.parseFloat(text(name));
        return Number.isFinite(value) ? value : undefined;
    };

    const list = (name: string) => {
        const items = text(name)
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean);
        return items.length > 0 ? items : undefined;
    };
    return {
        appKey: text("app-key"),
        name: text("name") || undefined,
        budget: number("budget"),
        expiry: number("expiry"),
        models: list("models"),
        permissions: list("permissions") as AccountPermission[] | undefined,
        storage: "sessionStorage",
        enterUrl: text("enter-url") || undefined,
    };
}

/** Optional presentation settings; these never change the requested access. */
export function connectMenuOptions(
    element: Pick<Element, "getAttribute">,
): Pick<AppUserMenuProps, "showBuyPollen" | "menuLinks" | "labels"> {
    const label = element.getAttribute("label")?.trim();
    let links: unknown = [];
    try {
        links = JSON.parse(element.getAttribute("menu-links") || "[]");
    } catch {
        // Optional menu configuration must not prevent sign-in from mounting.
    }
    return {
        showBuyPollen: element.getAttribute("hide-buy-pollen") === null,
        // The signed-out button text; blank keeps the default.
        labels: label ? { authorize: label } : undefined,
        menuLinks: Array.isArray(links)
            ? links.filter(
                  (link) =>
                      link &&
                      typeof link.label === "string" &&
                      typeof link.href === "string" &&
                      /^https?:\/\//.test(link.href) &&
                      (link.icon === undefined ||
                          Object.hasOwn(MENU_LINK_ICONS, link.icon)),
              )
            : [],
    };
}
