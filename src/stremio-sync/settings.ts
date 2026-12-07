import { config } from "../core/config";
import type { StremioPlaybackContext } from "./context";

export function getStremioPlaybackSettings(context?: StremioPlaybackContext | null) {
    const preferences = context?.sessionId ? context.stremioSettings : undefined;
    return {
        enabled: preferences?.sync ?? config.stremio.enabled,
        resume: preferences?.resume === "never" ? false : (preferences?.resume ?? config.stremio.resume),
        libraryCreation: preferences?.libraryCreation ?? config.stremio.libraryCreation,
        flushOnExit: preferences?.flushOnExit ?? true,
    };
}
