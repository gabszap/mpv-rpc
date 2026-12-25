import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
    diagnosticSessionId,
    STREMIO_PLAYBACK_PROTOCOL,
    type StremioPlaybackSettings,
    sanitizeStremioSettings,
} from "../../stremio-mpv-bridge/shared/stremio-protocol";
import type { MpvData } from "../integrations/mpv";
import { getCurrentEpisodePosition, hasIndependentPlaybackIdMatch, isPlaybackContextMatchingData } from "./identity";

export type StremioPlaybackContext = {
    libraryItemId: string;
    seriesId?: string | null;
    imdbId: string | null;
    videoId: string | null;
    name: string | null;
    nameSource?: "metadata-by-id" | "verified-playback";
    metadataOrigin?: "cinemeta" | "addon";
    mappingVerified?: boolean;
    sessionId?: string;
    diagnosticId?: string;
    accountId?: string | null;
    profileScope?: string | null;
    authGeneration?: string | null;
    pathHash?: string;
    selectedForPlayback?: boolean;
    catalogVideoIds?: string[];
    stremioSettings?: StremioPlaybackSettings;
    type: "series" | "movie" | null;
    season: number | null;
    episode: number | null;
    episodesInSeason: number | null;
    isFresh?: boolean;
    savedAtMs?: number | null;
};

type AutoFetchedPlaybackContextEntry = Record<string, unknown> & {
    matchKey?: string;
    titleKey?: string;
    savedAt?: string;
};

const CONFIG_PATH = path.resolve(process.env.STREMIO_MPV_CONFIG_DIR || ".config", ".stremio-mpv-config.json");
const MAX_CONTEXT_AGE_MS = 12 * 60 * 60 * 1000;
// Per-appended-item playback contexts expire sooner than the primary Stremio metadata.
const AUTO_FETCH_CONTEXT_TTL_MS = 6 * 60 * 60 * 1000;
const REAL_IMDB_ID_PATTERN = /^tt\d+$/;

type ReadContextOptions = {
    data: MpvData | null;
    binding: Pick<MpvData, "mpvPid" | "path"> | null;
    nowMs: number;
};

function readString(value: unknown): string | null {
    if (typeof value !== "string") {
        return null;
    }

    const normalizedValue = value.trim();
    return normalizedValue.length > 0 ? normalizedValue : null;
}

function readInteger(value: unknown, minimum = 1): number | null {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
        return null;
    }

    return value;
}

function readMediaType(value: unknown): "series" | "movie" | null {
    if (value === "series" || value === "movie") {
        return value;
    }

    return null;
}

function readRealImdbId(value: unknown): string | null {
    const candidate = readString(value);
    if (!candidate || !REAL_IMDB_ID_PATTERN.test(candidate)) {
        return null;
    }

    return candidate;
}

type CanonicalSeriesVideoId = {
    imdbId: string;
    season: number;
    episode: number;
};

function parseCanonicalSeriesVideoId(value: string | null): CanonicalSeriesVideoId | null {
    if (!value) {
        return null;
    }

    const match = value.match(/^(tt\d+):(\d+):(\d+)$/);
    if (!match) {
        return null;
    }

    const season = Number.parseInt(match[2], 10);
    const episode = Number.parseInt(match[3], 10);
    if (!Number.isSafeInteger(season) || season < 0 || !Number.isSafeInteger(episode) || episode < 1) {
        return null;
    }

    return { imdbId: match[1], season, episode };
}

function readSavedAtMs(value: unknown): number | null {
    const savedAt = readString(value);
    if (!savedAt) {
        return null;
    }

    const savedAtMs = Date.parse(savedAt);
    return Number.isNaN(savedAtMs) ? null : savedAtMs;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isContextTimeFresh(contextTimeMs: number, nowMs: number): boolean {
    return nowMs - contextTimeMs <= MAX_CONTEXT_AGE_MS && contextTimeMs <= nowMs + 60_000;
}

function isAutoFetchedContextFresh(savedAtMs: number | null, nowMs: number): boolean {
    return savedAtMs !== null && nowMs - savedAtMs <= AUTO_FETCH_CONTEXT_TTL_MS && savedAtMs <= nowMs + 60_000;
}

function attachContextFreshness(
    context: StremioPlaybackContext,
    freshness: { isFresh: boolean; savedAtMs: number | null },
): StremioPlaybackContext {
    Object.defineProperties(context, {
        isFresh: {
            configurable: true,
            enumerable: false,
            value: freshness.isFresh,
        },
        savedAtMs: {
            configurable: true,
            enumerable: false,
            value: freshness.savedAtMs,
        },
    });

    return context;
}

function parseStremioPlaybackContextMeta(meta: Record<string, unknown>): StremioPlaybackContext | null {
    const imdbId = readRealImdbId(meta.imdbId);
    const type = readMediaType(meta.type);
    const libraryItemId =
        readString(meta.libraryItemId) ?? readString(meta.seriesId) ?? (type === "series" ? imdbId : null);
    if (!libraryItemId) {
        return null;
    }

    const seriesId = readString(meta.seriesId);
    const season = readInteger(meta.season, 0);
    const episode = readInteger(meta.episode);
    const rawVideoId = readString(meta.videoId);
    if (type === "series" && rawVideoId?.startsWith("tt")) {
        const video = parseCanonicalSeriesVideoId(rawVideoId);
        if (
            !video ||
            (imdbId && video.imdbId !== imdbId) ||
            (season !== null && video.season !== season) ||
            (episode !== null && video.episode !== episode)
        ) {
            return null;
        }
    }
    if (imdbId && REAL_IMDB_ID_PATTERN.test(libraryItemId) && libraryItemId !== imdbId) return null;
    if (
        seriesId &&
        seriesId !== libraryItemId &&
        ((REAL_IMDB_ID_PATTERN.test(seriesId) && REAL_IMDB_ID_PATTERN.test(libraryItemId)) ||
            seriesId.split(":")[0] === libraryItemId.split(":")[0])
    )
        return null;

    return {
        libraryItemId,
        ...(seriesId ? { seriesId } : {}),
        imdbId,
        videoId: rawVideoId,
        name: readString(meta.name),
        ...(meta.nameSource === "metadata-by-id" ? { nameSource: meta.nameSource } : {}),
        ...(meta.nameSource === "metadata-by-id" &&
        (meta.metadataOrigin === "cinemeta" || meta.metadataOrigin === "addon")
            ? { metadataOrigin: meta.metadataOrigin }
            : {}),
        ...(meta.mappingVerified === true ? { mappingVerified: true } : {}),
        type,
        season,
        episode,
        episodesInSeason: readInteger(meta.episodesInSeason),
    };
}

export function parseStremioPlaybackContext(rawConfig: unknown): StremioPlaybackContext | null {
    if (!isPlainObject(rawConfig)) {
        return null;
    }

    const configObject = rawConfig as { stremioMeta?: unknown };
    if (!isPlainObject(configObject.stremioMeta)) {
        return null;
    }

    return parseStremioPlaybackContextMeta(configObject.stremioMeta);
}

function normalizeAutoFetchedPlaybackIdentifier(value: unknown): string | null {
    return readString(value);
}

function hashAutoFetchedPlaybackIdentifier(value: unknown): string | null {
    const identifier = normalizeAutoFetchedPlaybackIdentifier(value);
    if (!identifier) {
        return null;
    }

    return crypto.createHash("sha256").update(identifier).digest("hex");
}

function normalizeAutoFetchedTitleKey(value: unknown): string | null {
    const title = readString(value);
    if (!title) {
        return null;
    }

    return title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .replace(/\s+/g, " ");
}

function buildUrlMatchKeys(value: unknown): string[] {
    const keys = new Set<string>();
    const rawHash = hashAutoFetchedPlaybackIdentifier(value);
    if (rawHash) {
        keys.add(`url:${rawHash}`);
    }

    const rawValue = readString(value);
    if (!rawValue) {
        return [...keys];
    }

    try {
        const decodedHash = hashAutoFetchedPlaybackIdentifier(decodeURIComponent(rawValue));
        if (decodedHash) {
            keys.add(`url:${decodedHash}`);
        }
    } catch {
        // Invalid percent-encoding only means there is no decoded alias.
    }

    return [...keys];
}

function buildTitleMatchKey(titleKey: string): string {
    return `title:${crypto.createHash("sha256").update(titleKey).digest("hex")}`;
}

function getCurrentPath(data: MpvData): string | null {
    return readString((data as unknown as { path?: unknown }).path);
}

function getPlaybackUrlMatchKeys(data: MpvData): string[] {
    return [getCurrentPath(data), data.filename].flatMap(buildUrlMatchKeys);
}

function readUrlPathnameTitle(value: string | null): string | null {
    if (!value) {
        return null;
    }

    try {
        const parsedUrl = new URL(value);
        const pathname = decodeURIComponent(parsedUrl.pathname);
        return path.basename(pathname);
    } catch {
        return null;
    }
}

function getPlaybackTitleKeys(data: MpvData): Set<string> {
    const currentPath = getCurrentPath(data);
    const candidates = [data.media_title, data.filename, readUrlPathnameTitle(currentPath)]
        .map(normalizeAutoFetchedTitleKey)
        .filter((value): value is string => value !== null);

    return new Set(candidates);
}

function isTitleFallbackSafeForPlayback(context: StremioPlaybackContext, data: MpvData): boolean {
    const currentPosition = getCurrentEpisodePosition(data);
    if (currentPosition.season === null || currentPosition.episode === null) {
        return false;
    }

    if (context.season !== currentPosition.season || context.episode !== currentPosition.episode) {
        return false;
    }

    return hasIndependentPlaybackIdMatch(context, data);
}

function parseAutoFetchedPlaybackContextEntry(
    entry: unknown,
    nowMs: number,
): { context: StremioPlaybackContext; savedAtMs: number; entry: AutoFetchedPlaybackContextEntry } | null {
    if (!isPlainObject(entry)) {
        return null;
    }

    const savedAtMs = readSavedAtMs(entry.savedAt);
    if (!isAutoFetchedContextFresh(savedAtMs, nowMs)) {
        return null;
    }

    const context = parseStremioPlaybackContextMeta(entry);
    if (!context || savedAtMs === null) {
        return null;
    }

    return {
        context: attachContextFreshness(context, { isFresh: true, savedAtMs }),
        savedAtMs,
        entry,
    };
}

function readAutoFetchedPlaybackContextMap(rawConfig: Record<string, unknown>): Record<string, unknown> {
    if (!isPlainObject(rawConfig.autoFetchedPlaybackContexts)) {
        return {};
    }

    return rawConfig.autoFetchedPlaybackContexts;
}

function findAutoFetchedPlaybackContext(
    rawConfig: Record<string, unknown>,
    data: MpvData,
    nowMs: number,
): { context: StremioPlaybackContext; entry: AutoFetchedPlaybackContextEntry } | null {
    const contextMap = readAutoFetchedPlaybackContextMap(rawConfig);

    for (const matchKey of getPlaybackUrlMatchKeys(data)) {
        const parsedEntry = parseAutoFetchedPlaybackContextEntry(contextMap[matchKey], nowMs);
        if (parsedEntry) {
            return { context: parsedEntry.context, entry: parsedEntry.entry };
        }
    }

    const playbackTitleKeys = getPlaybackTitleKeys(data);
    if (playbackTitleKeys.size === 0) {
        return null;
    }

    for (const titleKey of playbackTitleKeys) {
        const matchKey = buildTitleMatchKey(titleKey);
        const parsedEntry = parseAutoFetchedPlaybackContextEntry(contextMap[matchKey], nowMs);
        if (
            parsedEntry &&
            parsedEntry.entry.titleKey === titleKey &&
            isTitleFallbackSafeForPlayback(parsedEntry.context, data)
        ) {
            return { context: parsedEntry.context, entry: parsedEntry.entry };
        }
    }

    return null;
}

function readActiveSessionContext(
    session: unknown,
    data: Pick<MpvData, "mpvPid" | "path"> | null,
): StremioPlaybackContext | null {
    if (
        !isPlainObject(session) ||
        session.version !== STREMIO_PLAYBACK_PROTOCOL ||
        session.status !== "active" ||
        !data?.mpvPid ||
        session.pid !== data.mpvPid ||
        !isPlainObject(session.entries)
    )
        return null;
    const sessionId = readString(session.sessionId);
    const pathHash = hashAutoFetchedPlaybackIdentifier(data.path);
    if (!sessionId || !pathHash) return null;
    const entry = session.entries[pathHash];
    const context = isPlainObject(entry) ? parseStremioPlaybackContextMeta(entry) : null;
    if (!context) return null;
    const catalogVideoIds =
        Array.isArray(session.catalogVideoIds) &&
        session.catalogVideoIds.every((id): id is string => typeof id === "string")
            ? session.catalogVideoIds
            : undefined;
    return {
        ...context,
        sessionId,
        diagnosticId: diagnosticSessionId(session.diagnosticId),
        pathHash,
        selectedForPlayback: session.selectedPathHash === pathHash,
        accountId: readString(session.accountId),
        profileScope: readString(session.profileScope),
        authGeneration: readString(session.authGeneration),
        catalogVideoIds,
        ...(session.stremioSettings ? { stremioSettings: sanitizeStremioSettings(session.stremioSettings) } : {}),
    };
}

function resolveReadContextOptions(
    dataOrNowMs: MpvData | Pick<MpvData, "mpvPid" | "path"> | number,
    nowMs: number,
): ReadContextOptions {
    if (typeof dataOrNowMs === "number") {
        return { data: null, binding: null, nowMs: dataOrNowMs };
    }

    return { data: "filename" in dataOrNowMs ? dataOrNowMs : null, binding: dataOrNowMs, nowMs };
}

export function readStremioPlaybackContext(
    dataOrNowMs: MpvData | Pick<MpvData, "mpvPid" | "path"> | number = Date.now(),
    nowMs = Date.now(),
): StremioPlaybackContext | null {
    const options = resolveReadContextOptions(dataOrNowMs, nowMs);

    try {
        const stats = fs.statSync(CONFIG_PATH);
        const raw = fs.readFileSync(CONFIG_PATH, "utf-8");
        const parsedConfig = JSON.parse(raw) as unknown;
        if (!isPlainObject(parsedConfig)) {
            return null;
        }

        if ("stremioPlayback" in parsedConfig) {
            return readActiveSessionContext(parsedConfig.stremioPlayback, options.binding);
        }

        const savedAtMs = readSavedAtMs((parsedConfig as { stremioMeta?: { savedAt?: unknown } }).stremioMeta?.savedAt);
        const contextTimeMs = savedAtMs ?? stats.mtimeMs;
        const context = parseStremioPlaybackContext(parsedConfig);
        const currentContext = context
            ? attachContextFreshness(context, {
                  isFresh: isContextTimeFresh(contextTimeMs, options.nowMs),
                  savedAtMs,
              })
            : null;

        if (!options.data) {
            return currentContext;
        }

        if (currentContext && isPlaybackContextMatchingData(currentContext, options.data)) {
            return currentContext;
        }

        const autoFetchedContext = findAutoFetchedPlaybackContext(parsedConfig, options.data, options.nowMs);
        if (!autoFetchedContext) {
            return currentContext;
        }

        return isPlaybackContextMatchingData(autoFetchedContext.context, options.data)
            ? autoFetchedContext.context
            : currentContext;
    } catch {
        return null;
    }
}
