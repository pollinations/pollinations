import { PUBLIC_URLS } from "../../shared/public-urls";

const environment =
    import.meta.env.MODE === "staging" ? "staging" : "production";

/**
 * The production Playground uses its registered BYOP App Key. Staging uses
 * its callback hostname as the app identity on the consent screen.
 *
 * Registered redirect URIs: http://localhost/play (any port),
 * https://staging.pollinations.ai/play, https://pollinations.ai/play and
 * https://pollinations-ai-website-v2.elliot-b6e.workers.dev/play.
 */
export const POLLI_APP_KEY =
    environment === "staging" ? undefined : "pk_5F0qxjbCjlgBODHa";
export const ENTER_URL = PUBLIC_URLS.enter[environment];
export const API_BASE_URL = PUBLIC_URLS.gen[environment];
