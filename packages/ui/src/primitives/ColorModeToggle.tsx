import type { FC } from "react";
import { setColorMode, useColorMode } from "../hooks/use-color-mode.ts";
import { MoonIcon, SunIcon } from "./icons/index.tsx";
import { Switch } from "./Switch.tsx";

export { setColorMode, useColorMode };

/**
 * Sliding sun/moon switch: `Switch` as a two-way choice, so the track stays
 * neutral and the thumb carries the active mode's icon. Self-contained —
 * wires itself to `useColorMode`.
 */
export const ColorModeToggle: FC = () => {
    const { isDark, toggle } = useColorMode();
    return (
        <Switch
            checked={isDark}
            onChange={toggle}
            ariaLabel="Toggle dark mode"
            size="sm"
            icons={{ off: <SunIcon />, on: <MoonIcon /> }}
        />
    );
};
