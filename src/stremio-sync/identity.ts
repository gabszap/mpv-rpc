import { parseSeriesVideoPosition } from "../../stremio-mpv-bridge/shared/stremio-metadata";
import { type CanonicalEpisodePosition, resolveCanonicalSplitPartEpisode } from "../core/canonical-episode";
import { normalizeTitleTokens } from "../core/title-tokens";
import type { MpvData } from "../integrations/mpv";
import type { StremioPlaybackContext } from "./context";

export type EpisodePosition = {
    season: number | null;
    episode: number | null;
};

export type CanonicalStremioIdentity = {
    context: StremioPlaybackContext;
    season: number | null;
    episode: number | null;
    videoId: string | null;
};

export function buildCanonicalVideoId(imdbId: string | null | undefined, position: EpisodePosition): string | null {
    if (!imdbId || position.season === null || position.episode === null) {
        return null;
    }

    return `${imdbId}:${position.season}:${position.episode}`;
}

export function buildVideoIdWhenSafe(
    context: StremioPlaybackContext,
    position: EpisodePosition = { season: context.season, episode: context.episode },
): string | null {
    if (context.type === "movie" && context.imdbId) {
        return context.imdbId;
    }

    if (context.type === "series" && context.imdbId && position.season !== null && position.episode !== null) {
        if (context.sessionId && context.videoId) {
            const declared = parseSeriesVideoPosition(context.videoId, context.imdbId);
            if (declared?.season === position.season && declared.episode === position.episode) return context.videoId;
        }
        return `${context.imdbId}:${position.season}:${position.episode}`;
    }

    if (context.videoId) {
        return context.videoId;
    }

    return null;
}

export function parseEpisodePositionFromFilename(filename: string): EpisodePosition {
    const seasonEpisodeMatch =
        filename.match(/[Ss](\d{1,2})[\s._-]*[Ee](\d{1,4})/) ?? filename.match(/(?<!\d)(\d{1,2})x(\d{1,3})(?!\d)/);
    if (seasonEpisodeMatch) {
        return {
            season: Number.parseInt(seasonEpisodeMatch[1], 10),
            episode: Number.parseInt(seasonEpisodeMatch[2], 10),
        };
    }

    return { season: null, episode: null };
}

export function getCurrentEpisodePosition(data: MpvData): EpisodePosition {
    const filenamePosition = parseEpisodePositionFromFilename(data.filename);

    if (filenamePosition.season !== null && filenamePosition.episode !== null) {
        return filenamePosition;
    }

    return {
        season: data.season,
        episode: data.episode,
    };
}

function normalizeTitleForMatch(title: string): string {
    return normalizeTitleTokens(title).join(" ");
}

function stripEpisodeMarkersFromFilename(filename: string): string {
    return filename
        .replace(/\.[^.\\/]+$/, "")
        .replace(/\[[^\]]*]/g, " ")
        .replace(/\([^)]*\)/g, " ")
        .replace(/[Ss]\d{1,2}[\s._-]*[Ee]\d{1,4}.*/g, " ")
        .replace(/\b[Ee][Pp]?\s*\d{1,4}.*/g, " ")
        .replace(/\s+-\s+\d{1,4}.*/g, " ");
}

function getSafePlaybackTitleCandidates(data: MpvData): string[] {
    return [data.series_title, data.media_title, stripEpisodeMarkersFromFilename(data.filename)]
        .map(normalizeTitleForMatch)
        .filter((title) => title.length > 0);
}

function doesContextNameExactlyMatchPlayback(context: StremioPlaybackContext, data: MpvData): boolean {
    if (!context.name) {
        return false;
    }

    const normalizedContextName = normalizeTitleForMatch(context.name);
    if (!normalizedContextName) {
        return false;
    }

    const contextWordCount = normalizedContextName.split(" ").filter((word) => word.length > 0).length;

    return getSafePlaybackTitleCandidates(data).some((playbackTitle) => {
        if (playbackTitle === normalizedContextName) {
            return true;
        }
        if (contextWordCount >= 3 && ` ${playbackTitle} `.includes(` ${normalizedContextName} `)) {
            return true;
        }
        return false;
    });
}

function readProviderNumericId(value: string | null | undefined, provider: "mal" | "tvdb" | "kitsu"): number | null {
    if (!value) {
        return null;
    }

    const match = value.match(new RegExp(`^${provider}:(\\d+)(?::|$)`, "i"));
    if (!match) {
        return null;
    }

    const numericId = Number.parseInt(match[1], 10);
    return Number.isInteger(numericId) && numericId > 0 ? numericId : null;
}

function getContextIdCandidates(context: StremioPlaybackContext): string[] {
    return [context.libraryItemId, context.seriesId, context.videoId].filter(
        (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
}

function readContextProviderId(context: StremioPlaybackContext, provider: "mal" | "tvdb" | "kitsu"): number | null {
    for (const candidate of getContextIdCandidates(context)) {
        const providerId = readProviderNumericId(candidate, provider);
        if (providerId) {
            return providerId;
        }
    }

    return null;
}

function readMpvNumericId(data: MpvData, field: "mal_id" | "tvdb_id" | "kitsu_id"): number | null {
    const value = (data.stremioObservedIds ?? data)[field];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
        return null;
    }

    return value;
}

function doesKnownImdbIdConflict(context: StremioPlaybackContext, data: MpvData): boolean {
    const observedImdbId = (data.stremioObservedIds ?? data).imdb_id;
    return Boolean(context.imdbId && observedImdbId && context.imdbId !== observedImdbId);
}

function doKnownImdbIdsMatch(context: StremioPlaybackContext, data: MpvData): boolean {
    return Boolean(context.imdbId && context.imdbId === (data.stremioObservedIds ?? data).imdb_id);
}

function isVerifiedAggregateImdbSession(context: StremioPlaybackContext): boolean {
    return Boolean(
        context.sessionId &&
            context.imdbId &&
            context.mappingVerified === true &&
            context.videoId &&
            context.catalogVideoIds?.includes(context.videoId) &&
            parseSeriesVideoPosition(context.videoId, context.imdbId) !== null,
    );
}

function doKnownProviderIdsConflict(context: StremioPlaybackContext, data: MpvData): boolean {
    // MAL and Kitsu assign distinct IDs per season/cour. When an addon binds a
    // MAL/Kitsu library container to a verified multi-season IMDb catalog in an
    // active bridge session, playback of another season resolves a different
    // MAL/Kitsu ID for the same show.
    const allowAggregateSeasonProviderId = isVerifiedAggregateImdbSession(context);
    const contextMalId = readContextProviderId(context, "mal");
    const dataMalId = readMpvNumericId(data, "mal_id");
    const sameDrStoneEntry = matchesDrStoneSplitEntry(context, data);
    if (
        contextMalId &&
        dataMalId &&
        contextMalId !== dataMalId &&
        !sameDrStoneEntry &&
        !allowAggregateSeasonProviderId
    ) {
        return true;
    }

    const contextTvdbId = readContextProviderId(context, "tvdb");
    const dataTvdbId = readMpvNumericId(data, "tvdb_id");
    if (contextTvdbId && dataTvdbId && contextTvdbId !== dataTvdbId) {
        return true;
    }

    const contextKitsuId = readContextProviderId(context, "kitsu");
    const dataKitsuId = readMpvNumericId(data, "kitsu_id");
    return Boolean(contextKitsuId && dataKitsuId && contextKitsuId !== dataKitsuId && !allowAggregateSeasonProviderId);
}

function matchesDrStoneSplitEntry(context: StremioPlaybackContext, data: MpvData): boolean {
    return (
        context.imdbId === "tt9679542" &&
        readContextProviderId(context, "mal") === 48549 &&
        readMpvNumericId(data, "mal_id") === 62568 &&
        /^dr\s*stone\b/.test(normalizeTitleForMatch(data.series_title))
    );
}

export function hasIndependentPlaybackIdMatch(context: StremioPlaybackContext, data: MpvData): boolean {
    if (doKnownImdbIdsMatch(context, data) || matchesDrStoneSplitEntry(context, data)) {
        return true;
    }

    const contextMalId = readContextProviderId(context, "mal");
    const dataMalId = readMpvNumericId(data, "mal_id");
    if (contextMalId && dataMalId && contextMalId === dataMalId) {
        return true;
    }

    const contextTvdbId = readContextProviderId(context, "tvdb");
    const dataTvdbId = readMpvNumericId(data, "tvdb_id");
    if (contextTvdbId && dataTvdbId && contextTvdbId === dataTvdbId) {
        return true;
    }

    const contextKitsuId = readContextProviderId(context, "kitsu");
    const dataKitsuId = readMpvNumericId(data, "kitsu_id");
    return Boolean(contextKitsuId && dataKitsuId && contextKitsuId === dataKitsuId);
}

function isContextFreshEnoughForTitleOnlyMatch(context: StremioPlaybackContext): boolean {
    return context.isFresh !== false;
}

function doesContextIdentityMatchPlayback(context: StremioPlaybackContext, data: MpvData): boolean {
    if (doesKnownImdbIdConflict(context, data) || doKnownProviderIdsConflict(context, data)) {
        return false;
    }

    if (hasIndependentPlaybackIdMatch(context, data)) return true;
    if (context.sessionId) {
        return (
            context.libraryItemId === context.imdbId ||
            context.imdbId === null ||
            (context.mappingVerified === true &&
                Boolean(context.videoId && context.catalogVideoIds?.includes(context.videoId)))
        );
    }
    return isContextFreshEnoughForTitleOnlyMatch(context) && doesContextNameExactlyMatchPlayback(context, data);
}

function isContextEpisodeEqualToLocalPlaybackEpisode(context: StremioPlaybackContext, data: MpvData): boolean {
    const currentPosition = getCurrentEpisodePosition(data);

    return (
        currentPosition.season === null &&
        currentPosition.episode !== null &&
        currentPosition.episode === context.episode
    );
}

function isSeriesPositionSafeForContext(context: StremioPlaybackContext, data: MpvData): boolean {
    const currentPosition = getCurrentEpisodePosition(data);

    if (context.season === null || context.episode === null) {
        return false;
    }

    if (context.sessionId && parseEpisodePositionFromFilename(data.filename).season === null) {
        return true;
    }

    // When the filename provides a clear S/E, compare directly.
    // Note: during overflow resolution, the parsed S/E from the filename
    // (e.g. S04E35) may differ from the canonical S/E (e.g. S04E11).
    // The Stremio context typically stores the original parsed S/E,
    // so this direct comparison should match. If the context was
    // updated to the canonical S/E, the split-part-rule check below
    // handles the remapping.
    if (currentPosition.season !== null && currentPosition.episode !== null) {
        return currentPosition.season === context.season && currentPosition.episode === context.episode;
    }

    // Check canonical split-part rules (e.g. Dr. STONE Science Future Part 3 EP 11 → S04E35)
    const canonicalSplitPartPosition = resolveCanonicalSplitPartEpisode(data);

    if (canonicalSplitPartPosition) {
        return (
            context.season === canonicalSplitPartPosition.season &&
            context.episode === canonicalSplitPartPosition.episode
        );
    }

    if (isContextEpisodeEqualToLocalPlaybackEpisode(context, data)) {
        return hasIndependentPlaybackIdMatch(context, data) || doesContextNameExactlyMatchPlayback(context, data);
    }

    return false;
}

const loggedPlaybackContextMismatchFingerprints = new Set<string>();

function getMismatchValueFingerprint(value: string | number | null | undefined): string {
    if (value === null || value === undefined || value === "") {
        return "-";
    }

    return String(value);
}

function logPlaybackContextMismatchOnce(
    reason: string,
    context: StremioPlaybackContext,
    data: MpvData,
    detail: string,
): void {
    const currentPosition = getCurrentEpisodePosition(data);
    const fingerprint = [
        reason,
        getMismatchValueFingerprint(context.name),
        getMismatchValueFingerprint(data.series_title),
        getMismatchValueFingerprint(context.imdbId),
        getMismatchValueFingerprint(data.imdb_id),
        getMismatchValueFingerprint(readContextProviderId(context, "mal")),
        getMismatchValueFingerprint(data.mal_id),
        getMismatchValueFingerprint(context.season),
        getMismatchValueFingerprint(context.episode),
        getMismatchValueFingerprint(data.season),
        getMismatchValueFingerprint(data.episode),
        getMismatchValueFingerprint(currentPosition.season),
        getMismatchValueFingerprint(currentPosition.episode),
    ].join("|");

    if (loggedPlaybackContextMismatchFingerprints.has(fingerprint)) {
        return;
    }

    loggedPlaybackContextMismatchFingerprints.add(fingerprint);
    console.log(detail);
}

export function resetPlaybackContextMismatchLogStateForTests(): void {
    loggedPlaybackContextMismatchFingerprints.clear();
}

export function isPlaybackContextMatchingData(context: StremioPlaybackContext, data: MpvData): boolean {
    const identityMatch = doesContextIdentityMatchPlayback(context, data);

    if (!identityMatch) {
        logPlaybackContextMismatchOnce(
            "identity",
            context,
            data,
            `[DETAIL] playback-context-mismatch: identity check failed — ` +
                `context.name="${context.name}", data.series_title="${data.series_title}", ` +
                `context.imdb_id="${context.imdbId ?? ""}", data.imdb_id="${data.imdb_id ?? ""}", ` +
                `context.mal_id=${readContextProviderId(context, "mal") ?? ""}, data.mal_id=${data.mal_id ?? ""}, ` +
                `context.season=${context.season}, context.episode=${context.episode}, ` +
                `data.season=${data.season}, data.episode=${data.episode}`,
        );
        return false;
    }

    if (context.type === "series" || context.season !== null || context.episode !== null) {
        const positionSafe = isSeriesPositionSafeForContext(context, data);
        if (!positionSafe) {
            const currentPosition = getCurrentEpisodePosition(data);
            logPlaybackContextMismatchOnce(
                "position",
                context,
                data,
                `[DETAIL] playback-context-mismatch: position check failed — ` +
                    `context.season=${context.season}, context.episode=${context.episode}, ` +
                    `playback.season=${currentPosition.season}, playback.episode=${currentPosition.episode}, ` +
                    `data.season=${data.season}, data.episode=${data.episode}`,
            );
        }
        return positionSafe;
    }

    return context.type === "movie" || doesContextNameExactlyMatchPlayback(context, data);
}

export function getCanonicalEpisodePosition(
    context: StremioPlaybackContext | null,
    data: MpvData,
): EpisodePosition & { source: "stremio-context" | CanonicalEpisodePosition["source"] | "playback" } {
    if (context?.sessionId && isPlaybackContextMatchingData(context, data)) {
        return { season: context.season, episode: context.episode, source: "stremio-context" };
    }
    const currentPosition = getCurrentEpisodePosition(data);
    if (currentPosition.season !== null && currentPosition.episode !== null) {
        return {
            season: currentPosition.season,
            episode: currentPosition.episode,
            source: "playback",
        };
    }

    const splitPartPosition = resolveCanonicalSplitPartEpisode(data);
    if (splitPartPosition) {
        return {
            season: splitPartPosition.season,
            episode: splitPartPosition.episode,
            source: splitPartPosition.source,
        };
    }

    if (context && isPlaybackContextMatchingData(context, data)) {
        return {
            season: context.season,
            episode: context.episode,
            source: "stremio-context",
        };
    }

    return {
        ...currentPosition,
        source: "playback",
    };
}

export function getCanonicalStremioIdentity(
    context: StremioPlaybackContext | null,
    data: MpvData,
): CanonicalStremioIdentity | null {
    if (!context) {
        return null;
    }

    if (!isPlaybackContextMatchingData(context, data)) {
        return null;
    }

    const canonicalPosition = getCanonicalEpisodePosition(context, data);
    const videoId =
        canonicalPosition.source === "split-part-rule"
            ? buildCanonicalVideoId(context.imdbId, canonicalPosition)
            : buildVideoIdWhenSafe(context, canonicalPosition);

    const hasIdentityEvidence = hasIndependentPlaybackIdMatch(context, data) || Boolean(context.sessionId);
    const observedTitle = getObservedPlaybackTitle(data);
    const normalizedName = normalizeTitleForMatch(context.name ?? "");
    const normalizedObserved = normalizeTitleForMatch(observedTitle ?? "");
    const matchingName =
        normalizedName &&
        (normalizedName === normalizedObserved ||
            (normalizedName.includes(" ") && normalizedObserved.startsWith(`${normalizedName} `)));
    const name =
        hasIdentityEvidence && context.nameSource !== "metadata-by-id" && !matchingName
            ? (observedTitle ?? (doesContextNameExactlyMatchPlayback(context, data) ? context.name : null))
            : context.name;
    return {
        context:
            name === context.name
                ? context
                : { ...context, name, nameSource: name ? "verified-playback" : undefined, metadataOrigin: undefined },
        season: canonicalPosition.season,
        episode: canonicalPosition.episode,
        videoId,
    };
}

export function getObservedPlaybackTitle(data: MpvData): string | null {
    const title = data.series_title.trim();
    return title && title !== "N/A" ? title : null;
}
