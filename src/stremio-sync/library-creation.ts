import type { StremioLibraryCreation } from "../core/config";
import type { LibraryItem } from "./api";
import type { StremioPlaybackContext } from "./context";
import type { CinemetaLibraryPreview } from "./meta";

export function isLibraryCreationTarget(
    context: StremioPlaybackContext,
): context is StremioPlaybackContext & { sessionId: string; type: "series" | "movie" } {
    return (
        !!context.sessionId &&
        !!context.profileScope &&
        context.libraryItemId === context.imdbId &&
        /^tt\d+$/.test(context.libraryItemId) &&
        (context.type === "series" || context.type === "movie")
    );
}

export function createInitialLibraryItem(
    context: StremioPlaybackContext & { type: "series" | "movie" },
    preview: CinemetaLibraryPreview,
    mode: Exclude<StremioLibraryCreation, "off">,
    now: Date,
): LibraryItem {
    const temporary = mode === "continue-watching";
    const timestamp = now.toISOString();
    return {
        _id: context.libraryItemId,
        ...preview,
        type: context.type,
        removed: temporary,
        temp: temporary,
        _ctime: timestamp,
        _mtime: timestamp,
        behaviorHints: {},
        state: {
            lastWatched: timestamp,
            timeWatched: 0,
            timeOffset: 0,
            overallTimeWatched: 0,
            timesWatched: 0,
            flaggedWatched: 0,
            duration: 0,
            video_id: "",
            watched: null,
            noNotif: false,
        },
    };
}
