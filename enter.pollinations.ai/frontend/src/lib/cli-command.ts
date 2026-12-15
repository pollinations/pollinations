import { STAGING_WORKERS } from "@shared/public-urls.ts";
import { config } from "../config.ts";

// Never fall back to a saved production key when pasting a staging example.
export function cliCommand(command: string, login = false) {
    if (!config.isolatedStaging)
        return login ? `polli auth login && ${command}` : command;
    return `POLLINATIONS_API_KEY="\${STAGING_API_KEY:?Set STAGING_API_KEY}" POLLINATIONS_BASE_URL=${STAGING_WORKERS.gen} POLLINATIONS_ENTER_URL=${STAGING_WORKERS.enter} POLLINATIONS_MEDIA_URL=${STAGING_WORKERS.media} ${command}`;
}
