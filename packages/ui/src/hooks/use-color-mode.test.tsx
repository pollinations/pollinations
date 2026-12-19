import { act, create } from "react-test-renderer";
import { expect, test, vi } from "vitest";

test("toggle flips the mode, persists it, and clears storage at the system mode", async () => {
    const media = Object.assign(new EventTarget(), { matches: false });
    const storage = new Map<string, string>();
    const classes = new Set<string>();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("localStorage", {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
    });
    vi.stubGlobal(
        "window",
        Object.assign(new EventTarget(), { matchMedia: () => media }),
    );
    vi.stubGlobal("document", {
        documentElement: {
            classList: {
                toggle: (name: string, enabled: boolean) =>
                    enabled ? classes.add(name) : classes.delete(name),
            },
        },
    });
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));
    vi.resetModules();
    let renderer: ReturnType<typeof create> | undefined;
    try {
        const { useColorMode } = await import("./use-color-mode.ts");
        let toggle = () => {};
        function DisplayMode() {
            const colorMode = useColorMode();
            toggle = colorMode.toggle;
            return <span>{colorMode.mode}</span>;
        }
        await act(async () => {
            renderer = create(<DisplayMode />);
        });
        expect(renderer?.toJSON()).toMatchObject({ children: ["light"] });

        await act(async () => toggle());
        expect(renderer?.toJSON()).toMatchObject({ children: ["dark"] });
        expect(classes.has("dark")).toBe(true);
        expect(storage.get("polli-color-mode")).toBe("dark");

        // Back to the system mode: the stored choice is cleared.
        await act(async () => toggle());
        expect(renderer?.toJSON()).toMatchObject({ children: ["light"] });
        expect(classes.has("dark")).toBe(false);
        expect(storage.has("polli-color-mode")).toBe(false);
    } finally {
        await act(async () => renderer?.unmount());
        vi.unstubAllGlobals();
        vi.resetModules();
    }
});
