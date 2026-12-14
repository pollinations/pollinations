import type { ModelDefinition } from "../../registry";
import { heygenAvatar6 } from "../constants.ts";

export const id = "heygen/heygen-avatar-6-turbo";

export default heygenAvatar6(
    "HeyGen Avatar 6 Turbo",
    0.05,
    0.0875,
) satisfies ModelDefinition;
