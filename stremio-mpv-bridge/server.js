const express = require("express");
const cors = require("cors");
const { spawn } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const net = require("node:net");
const { readPlaylistHistory } = require("./playlist-history");
const {
    HISTORY_LOOKAHEAD,
    catalogEpisodes,
    getSeriesEpisodeVideoId,
    selectFollowingEpisodes,
} = require("./shared/playlist-selection");
const { extractReleaseGroup, findBestStream: findBestStreamShared } = require("./shared/stream-selection");
const {
    CINEMETA_URL,
    createStremioMetadataResolver,
    getSeriesVideoRoot,
    parseSeriesVideoPosition,
    verifyCatalogVideoIds,
} = require("./shared/stremio-metadata");
const {
    STREMIO_PLAYBACK_PROTOCOL,
    diagnosticMediaId,
    diagnosticMetadata,
    diagnosticSessionId,
    diagnosticVersion,
    sanitizeStremioSettings,
} = require("./shared/stremio-protocol");
const bridgeVersion = require("./package.json").version;

// Load .env from project root (shared with mpv-rpc)
try {
    const envFile = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", ".env"), "utf-8");
    for (const line of envFile.split("\n")) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith("#")) {
            const eqIdx = trimmed.indexOf("=");
            if (eqIdx > 0) {
                const key = trimmed.slice(0, eqIdx).trim();
                let val = trimmed.slice(eqIdx + 1).trim();
                // Strip surrounding quotes (single or double)
                if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                    val = val.slice(1, -1);
                }
                if (!process.env[key]) {
                    process.env[key] = val;
                }
            }
        }
    }
} catch (_) {
    // .env file is optional — no warning needed
}

const app = express();
const PORT = process.env.PORT || 9632;
const configuredMpvPath = process.env.MPV_PATH || "mpv";
// On Windows, the bare command can resolve to mpv.com. That launcher reports
// a different PID from the player, so it cannot bind the Stremio playback session.
const MPV_PATH =
    process.platform === "win32" && /^mpv(?:\.com)?$/i.test(configuredMpvPath) ? "mpv.exe" : configuredMpvPath;

// MPV IPC pipe path — OS-specific default, overridable via env
function getDefaultMpvPipePath() {
    if (process.platform === "win32") {
        return "\\\\.\\pipe\\mpv";
    }
    return "/tmp/mpv-socket";
}

const MPV_IPC_PATH = process.env.MPV_IPC_PATH || getDefaultMpvPipePath();

app.use(express.json());
app.get("/diagnostics", (_req, res) => {
    res.set("Cache-Control", "no-store").json({
        bridgeVersion,
        playbackProtocol: STREMIO_PLAYBACK_PROTOCOL,
        playback: playbackDiagnostics(readConfig().stremioPlayback),
    });
});
app.use(
    cors({
        origin: ["https://web.stremio.com", "http://localhost:8080"],
        methods: ["GET", "POST"],
        credentials: true,
    }),
);

app.get("/health", (_req, res) => {
    res.set("Cache-Control", "no-store").json({
        status: "ok",
        mpvPath: MPV_PATH,
        playbackProtocol: STREMIO_PLAYBACK_PROTOCOL,
        bridgeVersion,
        legacyContextRevision,
    });
});

const CONFIG_DIR = path.resolve(process.env.STREMIO_MPV_CONFIG_DIR || path.resolve(__dirname, "..", ".config"));
const CONFIG_PATH = path.join(CONFIG_DIR, ".stremio-mpv-config.json");
const STREMIO_TOKEN_PATH = path.join(CONFIG_DIR, ".stremio_tokens.json");
const LEGACY_PLAYBACK_FIELDS = ["stremioMeta", "autoFetchedPlaybackContexts"];
const LEGACY_CONTEXT_CLEARED = "Legacy playback data cleared; reopen the episode";
let legacyContextRevision = crypto.randomUUID();

// Bridge config schema version. Bumped whenever the on-disk shape changes.
// Migration logic lives below in `migrateV1ToV2` (mirrored from
// src/bridge-config-migration.ts to keep the bridge free of TypeScript at runtime).
const CURRENT_CONFIG_VERSION = 2;

const AUTO_FETCH_DEDUPE_TTL_MS = 10 * 60 * 1000;
// Negative cache for explicitly completed stream lookups with no playable result.
// Forty-five minutes is long enough to stop same-playback retry storms near the
// latest released episode, but short enough for newly released episodes to be
// retried later without a bridge restart.
const AUTO_FETCH_NOT_FOUND_TTL_MS = 45 * 60 * 1000;
// Release checks are cached separately from stream not-found results so future
// episode metadata can be rechecked soon without hammering addon meta endpoints.
const RELEASE_CHECK_TTL_MS = 10 * 60 * 1000;
const AUTO_FETCH_DEDUPE_MAX_ENTRIES = 500;
// Per-appended-item playback contexts expire sooner than the primary Stremio metadata.
const AUTO_FETCH_CONTEXT_TTL_MS = 6 * 60 * 60 * 1000;
const AUTO_FETCH_CONTEXT_MAX_ENTRIES = 100;
const autoFetchEpisodeDedupe = new Map();
const releaseMetadata = createStremioMetadataResolver({
    request: (url) => httpGetWithRetry(url, { maxRetries: 1, delayMs: 1000, timeoutMs: 15000 }),
    ttlMs: RELEASE_CHECK_TTL_MS,
    maxEntries: AUTO_FETCH_DEDUPE_MAX_ENTRIES,
});

function normalizeAutoFetchIdentity(imdbId, name) {
    if (typeof imdbId === "string" && imdbId.trim().length > 0) {
        return imdbId.trim().toLowerCase();
    }

    if (typeof name === "string" && name.trim().length > 0) {
        return name
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, " ")
            .trim()
            .replace(/\s+/g, "-");
    }

    return "unknown";
}

function buildAutoFetchEpisodeKey(imdbId, name, season, episode) {
    const identity = normalizeAutoFetchIdentity(imdbId, name);
    return `${identity}:S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
}

function pruneAutoFetchDedupe(now = Date.now()) {
    for (const [key, entry] of autoFetchEpisodeDedupe) {
        if (entry.expiresAt <= now) {
            autoFetchEpisodeDedupe.delete(key);
        }
    }

    while (autoFetchEpisodeDedupe.size > AUTO_FETCH_DEDUPE_MAX_ENTRIES) {
        const oldestKey = autoFetchEpisodeDedupe.keys().next().value;
        if (!oldestKey) {
            return;
        }
        autoFetchEpisodeDedupe.delete(oldestKey);
    }
}

function getAutoFetchEpisodeStatus(key, now = Date.now()) {
    const entry = autoFetchEpisodeDedupe.get(key);
    if (!entry) {
        return null;
    }

    if (entry.expiresAt <= now) {
        autoFetchEpisodeDedupe.delete(key);
        return null;
    }

    return entry.state;
}

function reserveAutoFetchEpisodeKey(key, now = Date.now()) {
    if (getAutoFetchEpisodeStatus(key, now)) {
        return false;
    }

    autoFetchEpisodeDedupe.set(key, {
        state: "in-flight",
        expiresAt: now + AUTO_FETCH_DEDUPE_TTL_MS,
    });
    pruneAutoFetchDedupe(now);
    return true;
}

function completeAutoFetchEpisodeKey(key, now = Date.now()) {
    autoFetchEpisodeDedupe.set(key, {
        state: "completed",
        expiresAt: now + AUTO_FETCH_DEDUPE_TTL_MS,
    });
    pruneAutoFetchDedupe(now);
}

function markAutoFetchEpisodeNotFound(key, now = Date.now()) {
    autoFetchEpisodeDedupe.set(key, {
        state: "not-found",
        expiresAt: now + AUTO_FETCH_NOT_FOUND_TTL_MS,
    });
    pruneAutoFetchDedupe(now);
}

function releaseAutoFetchEpisodeKey(key) {
    if (getAutoFetchEpisodeStatus(key) !== "in-flight") {
        return;
    }

    autoFetchEpisodeDedupe.delete(key);
}

function resetAutoFetchDedupeForTests() {
    autoFetchEpisodeDedupe.clear();
    releaseMetadata.clear();
}

function isPlainObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value) {
    if (typeof value !== "string") {
        return null;
    }

    const trimmedValue = value.trim();
    return trimmedValue.length > 0 ? trimmedValue : null;
}

function readPositiveIntegerValue(value) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
        return null;
    }

    return value;
}

function normalizeAutoFetchedPlaybackIdentifier(value) {
    const identifier = readNonEmptyString(value);
    return identifier ? identifier : null;
}

function hashAutoFetchedPlaybackIdentifier(value) {
    const identifier = normalizeAutoFetchedPlaybackIdentifier(value);
    if (!identifier) {
        return null;
    }

    return crypto.createHash("sha256").update(identifier).digest("hex");
}

function normalizeAutoFetchedTitleKey(value) {
    const title = readNonEmptyString(value);
    if (!title) {
        return null;
    }

    return title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .replace(/\s+/g, " ");
}

function buildAutoFetchedPlaybackMatchKeys(url, title) {
    const keys = new Set();
    const urlHash = hashAutoFetchedPlaybackIdentifier(url);
    if (urlHash) {
        keys.add(`url:${urlHash}`);
    }

    const urlValue = readNonEmptyString(url);
    if (urlValue) {
        try {
            const decodedUrlHash = hashAutoFetchedPlaybackIdentifier(decodeURIComponent(urlValue));
            if (decodedUrlHash) {
                keys.add(`url:${decodedUrlHash}`);
            }
        } catch (_) {
            // Invalid percent-encoding only means there is no decoded alias.
        }
    }

    const titleKey = normalizeAutoFetchedTitleKey(title);
    const titleHash = titleKey ? hashAutoFetchedPlaybackIdentifier(titleKey) : null;
    if (titleHash) {
        keys.add(`title:${titleHash}`);
    }

    return [...keys];
}

function readAutoFetchedContextSavedAtMs(entry) {
    if (!isPlainObject(entry)) {
        return null;
    }

    const savedAt = readNonEmptyString(entry.savedAt);
    if (!savedAt) {
        return null;
    }

    const savedAtMs = Date.parse(savedAt);
    return Number.isNaN(savedAtMs) ? null : savedAtMs;
}

function pruneAutoFetchedPlaybackContexts(rawContexts, now = Date.now()) {
    if (!isPlainObject(rawContexts)) {
        return {};
    }

    const freshEntries = Object.entries(rawContexts)
        .filter(([key, entry]) => {
            const savedAtMs = readAutoFetchedContextSavedAtMs(entry);
            return typeof key === "string" && savedAtMs !== null && now - savedAtMs <= AUTO_FETCH_CONTEXT_TTL_MS;
        })
        .sort(([, left], [, right]) => {
            const leftSavedAtMs = readAutoFetchedContextSavedAtMs(left) ?? 0;
            const rightSavedAtMs = readAutoFetchedContextSavedAtMs(right) ?? 0;
            return rightSavedAtMs - leftSavedAtMs;
        })
        .slice(0, AUTO_FETCH_CONTEXT_MAX_ENTRIES);

    return Object.fromEntries(freshEntries);
}

function parseCanonicalSeriesVideoId(value) {
    const videoId = readNonEmptyString(value);
    if (!videoId) {
        return null;
    }

    const match = videoId.match(/^(tt\d+):(\d+):(\d+)$/);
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

function buildTargetAutoFetchedVideoId(sourceContext, item, target) {
    const itemVideoId = readNonEmptyString(item.videoId);
    if (sourceContext.sessionId && !target.imdbId) {
        const root = getSeriesVideoRoot(sourceContext.videoId);
        return matchesSeriesPosition(itemVideoId, root, target.season, target.episode) ? itemVideoId : null;
    }
    const itemCanonicalVideoId = parseCanonicalSeriesVideoId(itemVideoId);
    if (itemCanonicalVideoId) {
        const matchesTarget =
            itemCanonicalVideoId.season === target.season && itemCanonicalVideoId.episode === target.episode;
        const matchesImdb = !target.imdbId || itemCanonicalVideoId.imdbId === target.imdbId;
        if (matchesTarget && matchesImdb) {
            return itemVideoId;
        }

        return null;
    }

    const sourceType = readNonEmptyString(sourceContext.type) ?? "series";
    if (sourceType !== "series") {
        return itemVideoId ?? null;
    }

    if (target.imdbId) {
        return `${target.imdbId}:${target.season}:${target.episode}`;
    }

    const sourceVideoId = parseCanonicalSeriesVideoId(sourceContext.videoId);
    if (!sourceVideoId) {
        return itemVideoId ?? null;
    }

    return `${sourceVideoId.imdbId}:${target.season}:${target.episode}`;
}

function matchesSeriesPosition(videoId, root, season, episode) {
    if (!root) return false;
    const position = parseSeriesVideoPosition(videoId, root);
    return Boolean(position && position.season === season && position.episode === episode);
}

function buildAutoFetchedPlaybackContext(sourceContext, item) {
    if (!isPlainObject(sourceContext) || !isPlainObject(item)) {
        return null;
    }

    const libraryItemId =
        readNonEmptyString(sourceContext.libraryItemId) ??
        readNonEmptyString(sourceContext.seriesId) ??
        readNonEmptyString(sourceContext.imdbId);
    if (!libraryItemId) {
        return null;
    }

    const season = readPositiveIntegerValue(item.season);
    const episode = readPositiveIntegerValue(item.episode);
    if (!season || !episode) {
        return null;
    }

    const imdbId = readNonEmptyString(sourceContext.imdbId);
    const realImdbId = imdbId && /^tt\d+$/.test(imdbId) ? imdbId : null;
    const videoId = buildTargetAutoFetchedVideoId(sourceContext, item, {
        imdbId: realImdbId,
        season,
        episode,
    });
    if (!videoId) return null;
    const context = {
        libraryItemId,
        seriesId: readNonEmptyString(sourceContext.seriesId) ?? libraryItemId,
        imdbId: realImdbId,
        videoId,
        name: readNonEmptyString(sourceContext.name),
        nameSource: sourceContext.nameSource,
        metadataOrigin: sourceContext.metadataOrigin,
        mappingVerified: sourceContext.mappingVerified,
        episodeTitle: readNonEmptyString(item.episodeTitle),
        type: readNonEmptyString(sourceContext.type) ?? "series",
        season,
        episode,
        episodesInSeason: readPositiveIntegerValue(sourceContext.episodesInSeason),
    };

    const sanitizedContext = sanitizeStremioContext(context);
    return sanitizedContext.error ? null : sanitizedContext.value;
}

function upsertAutoFetchedPlaybackContexts(config, sourceContext, items, now = Date.now()) {
    const nextConfig = isPlainObject(config) ? { ...config } : {};
    const contexts = pruneAutoFetchedPlaybackContexts(nextConfig.autoFetchedPlaybackContexts, now);

    if (!Array.isArray(items) || items.length === 0) {
        nextConfig.autoFetchedPlaybackContexts = contexts;
        return nextConfig;
    }

    for (const item of items) {
        const context = buildAutoFetchedPlaybackContext(sourceContext, item);
        if (!context) {
            continue;
        }

        const titleKey = normalizeAutoFetchedTitleKey(item.title);
        for (const matchKey of buildAutoFetchedPlaybackMatchKeys(item.url, item.title)) {
            contexts[matchKey] = {
                ...context,
                matchKey,
                titleKey,
            };
        }
    }

    nextConfig.autoFetchedPlaybackContexts = pruneAutoFetchedPlaybackContexts(contexts, now);
    return nextConfig;
}

function saveAutoFetchedPlaybackContexts(sourceContext, items) {
    if (!Array.isArray(items) || items.length === 0) {
        return;
    }

    const existing = readConfig();
    const updated = upsertAutoFetchedPlaybackContexts(existing, sourceContext, items);
    writeConfig(updated);
}

function readEpisodeKeyFromPlaylistValue(value) {
    if (typeof value !== "string") {
        return null;
    }

    const match = value.match(/[Ss](\d{1,2})[Ee](\d{1,3})/);
    if (!match) {
        return null;
    }

    const season = Number.parseInt(match[1], 10);
    const episode = Number.parseInt(match[2], 10);
    if (!Number.isInteger(season) || !Number.isInteger(episode)) {
        return null;
    }

    return `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
}

const PLAYABLE_HTTP_EXTENSIONS = new Set([
    ".avi",
    ".flv",
    ".m2ts",
    ".m3u8",
    ".m4v",
    ".mkv",
    ".mov",
    ".mp4",
    ".mpd",
    ".mpeg",
    ".mpg",
    ".ts",
    ".webm",
]);

const NON_PLAYABLE_HTTP_EXTENSIONS = new Set([
    ".css",
    ".gif",
    ".htm",
    ".html",
    ".jpeg",
    ".jpg",
    ".js",
    ".json",
    ".md",
    ".pdf",
    ".png",
    ".svg",
    ".txt",
    ".xml",
]);

const NON_PLAYABLE_HOSTS = new Set([
    "bitbucket.org",
    "docs.github.com",
    "gist.github.com",
    "github.com",
    "gitlab.com",
    "www.github.com",
]);

const PLACEHOLDER_STREAM_TEXT = [
    "coming soon",
    "documentation",
    "episode not found",
    "not available",
    "not released",
    "no stream",
    "no streams",
    "placeholder",
    "readme",
];

function getStreamDisplayText(stream) {
    return [stream?.behaviorHints?.filename, stream?.title, stream?.description, stream?.name, stream?.id]
        .filter((value) => typeof value === "string" && value.trim().length > 0)
        .join(" ")
        .toLowerCase();
}

function hasPlaceholderStreamText(stream) {
    const displayText = getStreamDisplayText(stream);
    if (!displayText) {
        return false;
    }

    return PLACEHOLDER_STREAM_TEXT.some((placeholderText) => displayText.includes(placeholderText));
}

function isLikelyPlayableHttpUrl(rawUrl, { allowGenericHttp }) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch (_) {
        return false;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return false;
    }

    const hostname = parsed.hostname.toLowerCase();
    if (NON_PLAYABLE_HOSTS.has(hostname)) {
        return false;
    }

    const extension = path.extname(parsed.pathname).toLowerCase();
    if (NON_PLAYABLE_HTTP_EXTENSIONS.has(extension)) {
        return false;
    }

    if (PLAYABLE_HTTP_EXTENSIONS.has(extension)) {
        return true;
    }

    return allowGenericHttp;
}

function isPlayableStremioStream(stream) {
    if (!stream || typeof stream !== "object") {
        return false;
    }

    if (hasPlaceholderStreamText(stream)) {
        return false;
    }

    if (typeof stream.infoHash === "string" && stream.infoHash.trim().length > 0) {
        return true;
    }

    if (typeof stream.url === "string" && stream.url.trim().length > 0) {
        const url = stream.url.trim();
        if (url.startsWith("magnet:") || url.startsWith("stremio:")) {
            return true;
        }
        return isLikelyPlayableHttpUrl(url, { allowGenericHttp: true });
    }

    if (typeof stream.externalUrl !== "string" || stream.externalUrl.trim().length === 0) {
        return false;
    }

    const externalUrl = stream.externalUrl.trim();
    if (externalUrl.startsWith("magnet:") || externalUrl.startsWith("stremio:")) {
        return true;
    }

    // Stremio `externalUrl` entries are commonly documentation or web pages.
    // Only accept them when the URL itself looks like direct media/manifest content.
    return isLikelyPlayableHttpUrl(externalUrl, { allowGenericHttp: false });
}

/**
 * Best-stream selection shared with the userscript, using the server's stricter
 * playability predicate (placeholder text, non-playable hosts and extensions).
 */
function findBestStream(streams, config, targetSeason = null, targetEpisode = null) {
    return findBestStreamShared(
        streams,
        { ...config, isPlayable: isPlayableStremioStream },
        targetSeason,
        targetEpisode,
    );
}

/**
 * Derive the v2 `iconMode` enum from the legacy v1 booleans.
 * Mirrors `inferIconMode` in src/bridge-config-migration.ts.
 */
function inferIconMode(legacy) {
    if (!legacy || typeof legacy !== "object") {
        return "default";
    }
    const showMpvIcon = legacy.showMpvIcon;
    const showConfigIcon = legacy.showConfigIcon;
    const compactMode = legacy.compactMode;

    if (showMpvIcon === false && showConfigIcon === true && compactMode === true) {
        return "compact";
    }
    if (showMpvIcon === false && showConfigIcon === true) {
        return "config-only";
    }
    if (compactMode === true) {
        return "compact";
    }
    if (showMpvIcon === false && showConfigIcon === false) {
        return "disabled";
    }
    return "default";
}

function withoutSensitiveConfigFields(config) {
    if (!config || typeof config !== "object") {
        return config;
    }

    const sanitized = { ...config };
    delete sanitized.stremioAuth;
    return sanitized;
}

function normalizeBridgeConfig(config) {
    const sourceConfig = config && typeof config === "object" && !Array.isArray(config) ? config : {};
    const sanitized = withoutSensitiveConfigFields(sourceConfig);
    return {
        configVersion: CURRENT_CONFIG_VERSION,
        providers: Array.isArray(sanitized.providers) ? sanitized.providers : [],
        autoFetch:
            sanitized.autoFetch && typeof sanitized.autoFetch === "object"
                ? { enabled: sanitized.autoFetch.enabled !== false }
                : { enabled: true },
        extraEpisodes: typeof sanitized.extraEpisodes === "number" ? sanitized.extraEpisodes : 2,
        iconMode: typeof sanitized.iconMode === "string" ? sanitized.iconMode : "default",
        playlistMode: typeof sanitized.playlistMode === "string" ? sanitized.playlistMode : "batch",
        mpvShortcut: typeof sanitized.mpvShortcut === "string" ? sanitized.mpvShortcut : "v",
        preferredGroup: typeof sanitized.preferredGroup === "string" ? sanitized.preferredGroup : "",
        preferredQuality: typeof sanitized.preferredQuality === "string" ? sanitized.preferredQuality : "",
        mpvArgsStr: typeof sanitized.mpvArgsStr === "string" ? sanitized.mpvArgsStr : "",
        debug: typeof sanitized.debug === "boolean" ? sanitized.debug : false,
        ...(sanitized.stremioMeta && typeof sanitized.stremioMeta === "object"
            ? { stremioMeta: sanitized.stremioMeta }
            : {}),
        ...(isPlainObject(sanitized.stremioPlayback) ? { stremioPlayback: sanitized.stremioPlayback } : {}),
        ...(() => {
            const contexts = pruneAutoFetchedPlaybackContexts(sanitized.autoFetchedPlaybackContexts);
            return Object.keys(contexts).length > 0 ? { autoFetchedPlaybackContexts: contexts } : {};
        })(),
    };
}

/**
 * Migrate a v1 (or unversioned) bridge config to the v2 shape.
 * Mirrors `migrateV1ToV2` in src/bridge-config-migration.ts.
 * Any change here MUST also be applied to the TS source.
 */
function migrateV1ToV2(config) {
    const sourceConfig = config && typeof config === "object" && !Array.isArray(config) ? config : {};
    const source = withoutSensitiveConfigFields(sourceConfig);
    return {
        ...source,
        configVersion: CURRENT_CONFIG_VERSION,
        autoFetch: { enabled: source.autoFetchEnabled !== false },
        extraEpisodes: typeof source.extraEpisodes === "number" ? source.extraEpisodes : 2,
        iconMode: inferIconMode(source),
    };
}

function ensureConfigDir() {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    try {
        fs.chmodSync(CONFIG_DIR, 0o700);
    } catch (_) {
        // Best effort only; Windows may not support POSIX permissions.
    }
}

function readConfig() {
    try {
        const raw = fs.readFileSync(CONFIG_PATH, "utf-8");
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return {};
        }
        if (parsed.configVersion !== CURRENT_CONFIG_VERSION) {
            const migrated = migrateV1ToV2(parsed);
            // Write back to disk so subsequent reads are fast.
            try {
                writeConfig(migrated);
            } catch (_) {
                // Best effort only — fall through and return the in-memory migration.
            }
            return normalizeBridgeConfig(migrated);
        }
        return normalizeBridgeConfig(parsed);
    } catch (_) {
        return {};
    }
}

function writeRawConfig(config) {
    // CRITICAL: config writes must remain atomic (tmp + rename) to preserve
    // the existing config on failure. A non-atomic write could corrupt
    // .stremio-mpv-config.json on power loss, crash, or disk full, leaving
    // the bridge without a valid config and breaking all subsequent /play,
    // /auto-fetch, and /config requests. If you need to modify the write
    // path, preserve the tmp-file + renameSync pattern and the random hex
    // suffix to avoid collisions with concurrent writers.
    ensureConfigDir();
    const tmpPath = `${CONFIG_PATH}.tmp.${crypto.randomBytes(8).toString("hex")}`;
    try {
        fs.writeFileSync(tmpPath, JSON.stringify(config, null, 4), { encoding: "utf-8", mode: 0o600 });
        fs.renameSync(tmpPath, CONFIG_PATH);
    } catch (error) {
        try {
            fs.rmSync(tmpPath, { force: true });
        } catch {
            // Preserve the original error if the temporary file cannot be removed.
        }
        throw error;
    }
}

function writeConfig(config) {
    writeRawConfig(normalizeBridgeConfig(config));
}

function removeLegacyPlaybackFields(config) {
    const removed = LEGACY_PLAYBACK_FIELDS.filter((field) => Object.hasOwn(config, field));
    for (const field of removed) delete config[field];
    return removed;
}

function clearLegacyPlaybackContext() {
    let raw;
    try {
        raw = fs.readFileSync(CONFIG_PATH, "utf-8");
    } catch (error) {
        if (error.code === "ENOENT") return [];
        throw error;
    }
    // This operation edits the stored object directly to preserve its schema and settings.
    const config = JSON.parse(raw);
    if (!isPlainObject(config)) throw new Error("Invalid bridge config");
    const cleared = removeLegacyPlaybackFields(config);
    if (cleared.length > 0) writeRawConfig(config);
    return cleared;
}

function writeStremioTokens(tokenPayload) {
    ensureConfigDir();

    const tmpPath = `${STREMIO_TOKEN_PATH}.tmp.${crypto.randomBytes(8).toString("hex")}`;

    fs.writeFileSync(tmpPath, JSON.stringify(tokenPayload, null, 4), { encoding: "utf-8", mode: 0o600 });
    try {
        fs.chmodSync(tmpPath, 0o600);
    } catch (_) {
        // Best effort only; Windows may not support POSIX permissions.
    }

    fs.renameSync(tmpPath, STREMIO_TOKEN_PATH);
    try {
        fs.chmodSync(STREMIO_TOKEN_PATH, 0o600);
    } catch (_) {
        // Best effort only; Windows may not support POSIX permissions.
    }
}

function getExistingStremioAuth() {
    try {
        const raw = fs.readFileSync(STREMIO_TOKEN_PATH, "utf-8");
        const parsed = JSON.parse(raw);
        return isPlainObject(parsed) ? parsed : null;
    } catch (_) {
        return null;
    }
}

function playbackDiagnostics(session) {
    const sessionId = diagnosticSessionId(session?.sessionId);
    if (!sessionId || !["active", "pending", "ended", "failed"].includes(session?.status)) return null;
    const tokens = getExistingStremioAuth();
    let authorization = "unbound";
    if (tokens?.sessionId === sessionId) {
        if (tokens.revoked === true) authorization = "revoked";
        else if (tokens.authKey && session.authGeneration && tokens.generation === session.authGeneration)
            authorization = "bound";
    }
    return {
        diagnosticId: diagnosticSessionId(session.diagnosticId),
        status: session.status,
        authorization,
        userscriptVersion: diagnosticVersion(session.userscriptVersion),
        ...diagnosticMetadata(session.entries?.[session.selectedPathHash]),
    };
}

function getPlaylistHistoryAuth(session) {
    if (session?.status !== "active" || session.playlistHistoryMode !== "unwatched") return null;
    const tokens = getExistingStremioAuth();
    if (
        !tokens ||
        tokens.revoked ||
        tokens.sessionId !== session.sessionId ||
        !tokens.authKey ||
        !tokens.profileId ||
        !tokens.generation ||
        tokens.generation !== session.authGeneration ||
        hashAutoFetchedPlaybackIdentifier(tokens.authKey) !== session.accountId ||
        hashAutoFetchedPlaybackIdentifier(tokens.profileId) !== session.profileScope
    )
        return null;
    return tokens;
}

app.post("/playlist/history", async (req, res) => {
    const { profile, target } = req.body ?? {};
    if (!profile || !target) return res.status(400).json({ error: "A profile and series video are required" });
    const history = await readPlaylistHistory(profile, target);
    return res.json({
        watchedVideoIds: history?.watchedVideoIds ?? null,
        ...(!/^tt\d+$/.test(target.libraryItemId) && history?.videoIds ? { catalogVideoIds: history.videoIds } : {}),
    });
});

function revokeStremioAuth(sessionId) {
    const tokens = getExistingStremioAuth();
    if (tokens?.sessionId !== sessionId || tokens.revoked === true) return;
    writeStremioTokens({ sessionId, profileId: tokens.profileId, savedAt: tokens.savedAt, revoked: true });
}

function matchesMonitoredProfile(tokens, fingerprint) {
    return fingerprint === hashAutoFetchedPlaybackIdentifier(JSON.stringify([tokens.profileId, tokens.authKey]));
}

app.post("/playback/profile", (req, res) => {
    const { monitorId, fingerprint } = req.body ?? {};
    const tokens = getExistingStremioAuth();
    const changed =
        typeof monitorId === "string" &&
        tokens?.monitorId === monitorId &&
        !tokens.revoked &&
        !matchesMonitoredProfile(tokens, fingerprint);
    res.json({ sessionId: changed ? tokens.sessionId : null });
});

app.post("/playback/revoke-auth", (req, res) => {
    const { sessionId, monitorId, fingerprint } = req.body ?? {};
    if (typeof sessionId !== "string" || !/^[a-f\d-]{36}$/.test(sessionId)) {
        return res.status(400).json({ error: "A playback session ID is required" });
    }
    try {
        const tokens = getExistingStremioAuth();
        if (tokens?.monitorId && (monitorId !== tokens.monitorId || matchesMonitoredProfile(tokens, fingerprint))) {
            return res.json({ success: true });
        }
        revokeStremioAuth(sessionId);
        return res.json({ success: true });
    } catch {
        return res.status(500).json({ error: "Could not revoke playback authentication" });
    }
});

app.post("/playback/clear-legacy-context", (req, res) => {
    if (req.body?.clearLegacyContext !== true) {
        return res.status(400).json({ error: "An explicit legacy playback cleanup request is required" });
    }
    try {
        const cleared = clearLegacyPlaybackContext();
        legacyContextRevision = crypto.randomUUID();
        return res.json({ cleared });
    } catch {
        console.warn("[MPV Bridge] Could not clear legacy playback data");
        return res.status(500).json({ error: "Could not clear legacy playback data" });
    }
});

function validateProvider(p) {
    if (typeof p !== "object" || p === null || Array.isArray(p)) {
        return "each provider must be an object";
    }
    if (typeof p.id !== "string") return "provider.id must be a string";
    if (typeof p.name !== "string") return "provider.name must be a string";
    if (typeof p.url !== "string") return "provider.url must be a string";
    if (typeof p.enabled !== "boolean") return "provider.enabled must be a boolean";
    return null;
}

function readAutoFetchRequestProviders(body) {
    if (!Array.isArray(body.providers)) {
        return null;
    }

    const validProviders = body.providers.filter((provider) => validateProvider(provider) === null);
    const hasEnabledProvider = validProviders.some((provider) => provider.enabled && readNonEmptyString(provider.url));
    return hasEnabledProvider ? validProviders : null;
}

function mergeAutoFetchRequestConfig(savedConfig, body) {
    const normalizedConfig = normalizeBridgeConfig(savedConfig);
    const requestProviders = readAutoFetchRequestProviders(body);

    if (!requestProviders) {
        return normalizedConfig;
    }

    return {
        ...normalizedConfig,
        providers: requestProviders,
    };
}

function isConfigFieldType(value, expectedType) {
    if (expectedType === "array") {
        return Array.isArray(value);
    }
    if (expectedType === "object") {
        return typeof value === "object" && value !== null && !Array.isArray(value);
    }
    return typeof value === expectedType;
}

function validateStremioMeta(meta) {
    if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
        return "stremioMeta must be an object";
    }
    const allowed = {
        seriesId: "string",
        imdbId: "string",
        libraryItemId: "string",
        videoId: "string",
        name: "string",
        nameSource: "string",
        mappingVerified: "boolean",
        episodeTitle: "string",
        season: "number",
        episode: "number",
        episodesInSeason: "number",
        type: "string",
        savedAt: "string",
    };
    for (const [key, expectedType] of Object.entries(allowed)) {
        if (key in meta && meta[key] !== null && meta[key] !== undefined && typeof meta[key] !== expectedType) {
            return `stremioMeta.${key} must be a ${expectedType}`;
        }
    }
    if (typeof meta.imdbId === "string" && !/^tt\d+$/.test(meta.imdbId)) {
        return "stremioMeta.imdbId must be a real IMDb id";
    }
    return null;
}

function sanitizeStremioContext(context) {
    const err = validateStremioMeta(context);
    if (err) {
        return { error: err, value: null };
    }

    const sanitized = {};
    const stringFields = ["seriesId", "imdbId", "libraryItemId", "videoId", "name", "episodeTitle", "type"];
    const numberFields = ["season", "episode", "episodesInSeason"];

    for (const field of stringFields) {
        if (typeof context[field] === "string") {
            const trimmedValue = context[field].trim();
            if (trimmedValue.length > 0) {
                sanitized[field] = trimmedValue;
            }
        }
    }

    for (const field of numberFields) {
        if (Number.isSafeInteger(context[field]) && context[field] >= (field === "season" ? 0 : 1)) {
            sanitized[field] = context[field];
        }
    }

    if (context.imdbId === null) {
        sanitized.imdbId = null;
    }
    if (context.videoId === null) {
        sanitized.videoId = null;
    }
    if (context.episodesInSeason === null) {
        sanitized.episodesInSeason = null;
    }
    if (context.nameSource === "metadata-by-id") sanitized.nameSource = context.nameSource;
    if (sanitized.nameSource && (context.metadataOrigin === "cinemeta" || context.metadataOrigin === "addon")) {
        sanitized.metadataOrigin = context.metadataOrigin;
    }
    if (context.mappingVerified === true) sanitized.mappingVerified = true;

    sanitized.savedAt = new Date().toISOString();

    return { error: null, value: sanitized };
}

app.post("/config", (req, res) => {
    const body = req.body;

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return res.status(400).json({ error: "Request body must be a valid JSON object" });
    }

    // Strict top-level key + type allowlist. Any unknown key is rejected so
    // Older userscripts may still send stremioMeta alongside settings.
    const allowedTopLevel = {
        providers: "array",
        stremioMeta: "object",
        stremioAuth: "string",
        extraEpisodes: "number",
        autoFetch: "object",
        iconMode: "string",
        playlistMode: "string",
        mpvShortcut: "string",
        preferredGroup: "string",
        preferredQuality: "string",
        mpvArgsStr: "string",
        debug: "boolean",
        configVersion: "number",
    };
    for (const key of Object.keys(body)) {
        const expectedType = allowedTopLevel[key];
        if (expectedType === undefined) {
            return res.status(400).json({ error: `Unknown config field: ${key}` });
        }
        // stremioMeta allows `null` to mean "clear"; skip the type check for it
        // and let validateStremioMeta reject anything that is neither null nor
        // a plain object.
        if (key === "stremioMeta") continue;
        if (!isConfigFieldType(body[key], expectedType)) {
            const article = /^[aeiou]/i.test(expectedType) ? "an" : "a";
            return res.status(400).json({ error: `${key} must be ${article} ${expectedType}` });
        }
    }

    if (body.providers) {
        for (let i = 0; i < body.providers.length; i++) {
            const err = validateProvider(body.providers[i]);
            if (err) {
                return res.status(400).json({ error: `Invalid provider at index ${i}: ${err}` });
            }
        }
    }

    if (body.autoFetch !== undefined) {
        if (body.autoFetch === null) {
            return res.status(400).json({ error: "autoFetch must be an object" });
        }
        if (typeof body.autoFetch.enabled !== "boolean") {
            return res.status(400).json({ error: "autoFetch.enabled must be a boolean" });
        }
    }

    if (body.iconMode !== undefined) {
        const allowedIconModes = ["default", "config-only", "compact", "disabled"];
        if (!allowedIconModes.includes(body.iconMode)) {
            return res.status(400).json({ error: `iconMode must be one of: ${allowedIconModes.join(", ")}` });
        }
    }

    if (body.extraEpisodes !== undefined) {
        if (!Number.isInteger(body.extraEpisodes) || body.extraEpisodes < 1 || body.extraEpisodes > 25) {
            return res.status(400).json({ error: "extraEpisodes must be a positive integer between 1 and 25" });
        }
    }

    let sanitizedStremioMeta;
    if (body.stremioMeta !== undefined && body.stremioMeta !== null) {
        sanitizedStremioMeta = sanitizeStremioContext(body.stremioMeta);
        if (sanitizedStremioMeta.error) {
            return res.status(400).json({ error: sanitizedStremioMeta.error });
        }
    }

    if (body.stremioAuth !== undefined) {
        if (typeof body.stremioAuth !== "string" || body.stremioAuth.trim().length === 0) {
            return res.status(400).json({ error: "stremioAuth must be a non-empty string" });
        }
    }

    const existing = withoutSensitiveConfigFields(readConfig());
    const { stremioMeta: _legacyContext, ...configBody } = withoutSensitiveConfigFields(body);
    const merged = normalizeBridgeConfig({ ...existing, ...configBody });

    // writeConfig uses a tmp file + rename (atomic on the same filesystem).
    // If the rename fails (disk full, permission denied, etc.) the original
    // config file is untouched. We surface a sanitized 500 — no path or token
    // detail in the response.
    try {
        writeConfig(merged);
    } catch (writeErr) {
        console.error("[MPV Bridge] Failed to write config:", writeErr.message);
        return res.status(500).json({ error: "Failed to save config" });
    }

    if (process.env.DEBUG) {
        console.log(`[MPV Bridge] /config updated (v${merged.configVersion ?? 1})`);
    }

    res.json({ success: true, message: "Config updated" });
});

/** M3U titles are attached to queue entries before playback starts. */
function buildMpvPlaylist(items) {
    return [
        "#EXTM3U",
        ...items.map((item) => {
            const safeTitle = (item.title || "Stream").replace(/[\r\n]+/g, " - ");
            return `#EXTINF:-1,${safeTitle}\n${item.url}`;
        }),
    ].join("\n");
}

function getSessionContexts(rawContext, items) {
    const context = sanitizeStremioContext(rawContext).value;
    if (!context) return {};
    const { libraryItemId, seriesId, imdbId, videoId, season, episode, type } = context;
    if (!libraryItemId || libraryItemId !== seriesId || !videoId || !["series", "movie"].includes(type)) return {};
    const canonical = parseCanonicalSeriesVideoId(videoId);
    if (imdbId) {
        if (seriesId.startsWith("tt") && seriesId !== imdbId) return {};
        if (
            type === "series" &&
            (!canonical || canonical.imdbId !== imdbId || canonical.season !== season || canonical.episode !== episode)
        )
            return {};
        if (type === "movie" && videoId !== imdbId) return {};
    } else if (
        type !== "series" ||
        season === undefined ||
        !episode ||
        (videoId !== `${seriesId}:${season}:${episode}` &&
            !(seriesId.startsWith("kitsu:") && season === 1 && videoId === `${seriesId}:${episode}`))
    ) {
        return {};
    }

    if (!context.nameSource) delete context.name;
    const entries = {};
    for (const [index, item] of items.entries()) {
        const itemSeason = Number.isSafeInteger(item.season) && item.season >= 0 ? item.season : null;
        const itemEpisode = readPositiveIntegerValue(item.episode);
        const hash = hashAutoFetchedPlaybackIdentifier(item.url);
        if (Object.hasOwn(entries, hash)) {
            entries[hash] = null;
            continue;
        }
        if (item.streamId && item.streamId !== (imdbId || seriesId)) continue;
        if (item.imdbId && item.imdbId !== imdbId) continue;
        if (index === 0) {
            if ((itemSeason !== null && itemSeason !== season) || (itemEpisode && itemEpisode !== episode)) return {};
            entries[hash] = context;
        } else if (type === "series" && item.streamId && itemSeason !== null && itemEpisode) {
            const root = imdbId || seriesId;
            const itemVideoId = item.videoId ?? getSeriesEpisodeVideoId(root, itemSeason, itemEpisode);
            if (!matchesSeriesPosition(itemVideoId, root, itemSeason, itemEpisode)) continue;
            entries[hash] = {
                ...context,
                season: itemSeason,
                episode: itemEpisode,
                videoId: itemVideoId,
                episodeTitle: undefined,
                episodesInSeason: itemSeason === season ? context.episodesInSeason : null,
            };
        }
    }
    return entries;
}

function updatePlaybackSession(sessionId, update) {
    const config = readConfig();
    const session = config.stremioPlayback;
    if (session?.sessionId !== sessionId) return false;
    config.stremioPlayback = { ...session, ...update };
    writeConfig(config);
    return true;
}

function getCatalogVideoIds(context, entries) {
    const ids = context?.catalogVideoIds;
    if (!Array.isArray(ids)) return null;
    const videoId = Object.values(entries).find((entry) => entry?.videoId && ids.includes(entry.videoId))?.videoId;
    return videoId ? verifyCatalogVideoIds(ids, videoId) : null;
}

app.post("/play", (req, res) => {
    const {
        playlist,
        urls,
        contentTitle,
        args,
        stremioAuth,
        stremioProfileId,
        stremioProfileMonitor,
        stremioContext,
        playbackProtocol,
        userscriptVersion,
    } = req.body;
    if (playbackProtocol !== undefined && playbackProtocol !== STREMIO_PLAYBACK_PROTOCOL) {
        return res
            .status(409)
            .json({ error: "Incompatible playback protocol", playbackProtocol: STREMIO_PLAYBACK_PROTOCOL });
    }
    const items = playlist || (Array.isArray(urls) ? urls.map((u) => ({ url: u, title: contentTitle })) : []);

    if (
        !items ||
        !Array.isArray(items) ||
        items.length === 0 ||
        !items.every(
            (item) =>
                typeof item?.url === "string" &&
                item.url.trim().length > 0 &&
                !/[\r\n]/.test(item.url) &&
                (item.title == null || typeof item.title === "string"),
        )
    ) {
        return res.status(400).json({ error: "Playlist or URLs array with valid urls is required" });
    }

    console.log(`[MPV Bridge] Opening ${items.length} item(s) in MPV...`);
    items.forEach((item) => {
        let displayTitle = item.title;

        if (displayTitle?.includes("%")) {
            try {
                displayTitle = decodeURIComponent(displayTitle);
            } catch (_e) {}
        }

        if (!displayTitle) {
            try {
                const decoded = decodeURIComponent(item.url);
                displayTitle = decoded.split("/").pop().split("?")[0];
            } catch (_e) {
                displayTitle = "Stream";
            }
        }
        item.title = displayTitle; // Save it back so the M3U gets the clean title
    });

    const sessionId = crypto.randomUUID();
    const diagnosticId = crypto.randomUUID();
    try {
        const mpvArgs = ["--force-window=immediate", "--keep-open=yes"];

        if (args && typeof args === "string") {
            const parsedArgs = args.match(/(?:[^\s"]+|"[^"]*")+/g);
            if (parsedArgs) {
                mpvArgs.push(...parsedArgs.map((a) => a.replace(/^"|"$/g, "")));
            }
        } else if (args && Array.isArray(args)) {
            mpvArgs.push(...args);
        }

        const m3uContent = buildMpvPlaylist(items);
        const tmpPath = path.join(os.tmpdir(), `stremio-playlist-${crypto.randomBytes(8).toString("hex")}.m3u`);

        try {
            fs.writeFileSync(tmpPath, m3uContent);
        } catch (writeError) {
            console.error("[MPV Bridge] Failed to write playlist file:", writeError.message);
            return res.status(500).json({ error: "Failed to write playlist file" });
        }

        const existing = readConfig();
        removeLegacyPlaybackFields(existing);
        const entries = getSessionContexts(stremioContext, items);
        const stremioSettings = sanitizeStremioSettings(req.body.stremioSettings);
        existing.stremioPlayback = {
            version: STREMIO_PLAYBACK_PROTOCOL,
            sessionId,
            diagnosticId,
            status: "pending",
            selectedPathHash: hashAutoFetchedPlaybackIdentifier(items[0].url),
            entries,
            catalogVideoIds: getCatalogVideoIds(stremioContext, entries),
            playlistHistoryMode: req.body.playlistHistoryMode === "unwatched" ? "unwatched" : "sequential",
            userscriptVersion: diagnosticVersion(userscriptVersion),
            ...(Object.keys(stremioSettings).length ? { stremioSettings } : {}),
        };
        try {
            writeConfig(existing);
        } catch {
            fs.unlinkSync(tmpPath);
            return res.status(500).json({ error: "Failed to prepare playback session" });
        }

        // The bridge supplies the complete playlist. Do not let MPV scan the temp directory
        // (a TypeScript .ts file there can be mistaken for a transport-stream video).
        // Keep this after custom arguments so directory autoload cannot override it.
        mpvArgs.push("--autocreate-playlist=no", "--osd-playlist-entry=title", tmpPath);

        const mpvProcess = spawn(MPV_PATH, mpvArgs, {
            detached: true,
            stdio: "ignore",
        });

        mpvProcess.once("error", (err) => {
            console.error(`[MPV Bridge] Failed to start MPV: ${err.message}`);
            // Clean up temporary playlist file on spawn failure
            try {
                fs.unlinkSync(tmpPath);
            } catch (_) {}
            try {
                updatePlaybackSession(sessionId, { status: "failed" });
            } catch {
                console.warn(`[MPV Bridge] Could not close failed session ${sessionId}`);
            }
        });
        mpvProcess.once("exit", () => {
            try {
                fs.unlinkSync(tmpPath);
            } catch {}
            try {
                updatePlaybackSession(sessionId, { status: "ended" });
            } catch {
                console.warn(`[MPV Bridge] Could not close playback session ${sessionId}`);
            }
        });

        mpvProcess.unref();

        console.log(`[MPV Bridge] MPV started with PID: ${mpvProcess.pid}`);
        console.log(`[MPV Bridge] Playlist: ${tmpPath}`);

        let accountId = null;
        let profileScope = null;
        let authGeneration = null;
        const authKey = readNonEmptyString(stremioAuth);
        const profileId =
            typeof stremioProfileId === "string" && /^[\w.:-]{1,128}$/.test(stremioProfileId) ? stremioProfileId : null;
        const monitorId =
            typeof stremioProfileMonitor === "string" && /^[a-f\d-]{36}$/.test(stremioProfileMonitor)
                ? stremioProfileMonitor
                : null;
        if (authKey && profileId && Number.isInteger(mpvProcess.pid)) {
            try {
                const previous = getExistingStremioAuth();
                const sameAuthorization =
                    previous?.authKey === authKey && previous.profileId === profileId && !previous.revoked;
                const generation =
                    sameAuthorization && typeof previous.generation === "string"
                        ? previous.generation
                        : crypto.randomUUID();
                writeStremioTokens({
                    authKey,
                    profileId,
                    sessionId,
                    generation,
                    monitorId,
                    savedAt: new Date().toISOString(),
                });
                accountId = hashAutoFetchedPlaybackIdentifier(authKey);
                profileScope = hashAutoFetchedPlaybackIdentifier(profileId);
                authGeneration = generation;
            } catch {
                console.warn(`[MPV Bridge] Could not bind Stremio authentication to session ${sessionId}`);
            }
        } else if (stremioProfileId === null) {
            try {
                const previousSessionId = getExistingStremioAuth()?.sessionId;
                if (typeof previousSessionId === "string") revokeStremioAuth(previousSessionId);
            } catch {
                console.warn("[MPV Bridge] Could not revoke previous Stremio authentication");
            }
        }

        let profileBound = false;
        try {
            const status = Number.isInteger(mpvProcess.pid) ? "active" : "failed";
            const activated = updatePlaybackSession(sessionId, {
                status,
                pid: mpvProcess.pid,
                accountId,
                profileScope,
                authGeneration,
            });
            profileBound = activated && status === "active" && Boolean(profileScope);
            console.log("[MPV Bridge] /play", JSON.stringify(playbackDiagnostics(readConfig().stremioPlayback)));
        } catch {
            // Pending sessions are never used by sync or auto-fetch.
            console.warn(`[MPV Bridge] Could not activate playback session ${sessionId}`);
        }

        res.json({
            success: true,
            message: `Opening ${items.length} item(s) in MPV`,
            pid: mpvProcess.pid,
            sessionId,
            diagnosticId,
            profileBound,
        });
    } catch (error) {
        console.error("[MPV Bridge] Error opening MPV:", error.message);
        res.status(500).json({ error: error.message });
    }
});

// ==================== AUTO-FETCH HELPERS ====================

/**
 * HTTP GET with retry logic (Node.js native fetch).
 * Retries up to maxRetries times with delayMs between attempts.
 */
async function httpGetWithRetry(url, { maxRetries = 2, delayMs = 1000, timeoutMs = 10000 } = {}) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (attempt > 0) {
            console.log(`[MPV Bridge] Retrying addon metadata request (attempt ${attempt + 1}/${maxRetries + 1})`);
            await new Promise((r) => setTimeout(r, delayMs));
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await fetch(url, {
                signal: controller.signal,
                headers: { Accept: "application/json" },
            });

            if (response.status !== 200) {
                console.log(`[MPV Bridge] Addon metadata returned HTTP ${response.status}`);
                continue;
            }

            const data = await response.json();
            return data;
        } catch {
            console.log("[MPV Bridge] Addon metadata request failed");
            if (attempt === maxRetries) {
                return null;
            }
        } finally {
            clearTimeout(timer);
        }
    }
    return null;
}

async function httpGetStreamPayload(url, { maxRetries = 2, delayMs = 1000, timeoutMs = 25000 } = {}) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (attempt > 0) {
            console.log(`[MPV Bridge] Retrying addon stream request (attempt ${attempt + 1}/${maxRetries + 1})`);
            await new Promise((r) => setTimeout(r, delayMs));
        }

        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);

            const response = await fetch(url, {
                signal: controller.signal,
                headers: { Accept: "application/json" },
            });

            clearTimeout(timer);

            if (response.status === 200) {
                return { completed: true, data: await response.json() };
            }

            if (response.status === 404) {
                console.log("[MPV Bridge] Addon streams returned HTTP 404");
                return { completed: true, data: null };
            }

            console.log(`[MPV Bridge] Addon streams returned HTTP ${response.status}`);
        } catch {
            console.log("[MPV Bridge] Addon stream request failed");
            if (attempt === maxRetries) {
                return { completed: false, data: null };
            }
        }
    }

    return { completed: false, data: null };
}

/**
 * Fetch streams from a Stremio addon provider for a given episode.
 * Handles Kitsu IDs (kitsu:{id}:{episode}) and standard IMDb IDs.
 */
async function fetchStreams(baseUrl, videoId) {
    const url = `${baseUrl}/stream/series/${videoId}.json`;

    const result = await httpGetStreamPayload(url, { maxRetries: 2, delayMs: 1000, timeoutMs: 25000 });
    if (!result.completed) {
        return null;
    }

    const data = result.data;
    return data?.streams ? data.streams : [];
}

/**
 * Read a release status directly stated by addon metadata.
 * Unknown means the addon did not provide enough information; auto-fetch must
 * keep the existing stream-lookup fallback in that case.
 */
function readExplicitReleaseStatus(video) {
    if (!isPlainObject(video)) {
        return "unknown";
    }

    for (const field of ["released", "isReleased", "available", "isAvailable"]) {
        if (typeof video[field] === "boolean") {
            return video[field] ? "released" : "unreleased";
        }
    }

    for (const field of ["upcoming", "future", "isUpcoming"]) {
        if (video[field] === true) {
            return "unreleased";
        }
    }

    return "unknown";
}

function readReleaseTimestamp(value) {
    if (typeof value === "number" && Number.isFinite(value)) {
        return value > 10_000_000_000 ? value : value * 1000;
    }

    if (typeof value !== "string" || value.trim().length === 0) {
        return null;
    }

    const parsedMs = Date.parse(value);
    return Number.isNaN(parsedMs) ? null : parsedMs;
}

function readReleaseDateStatus(video, now = Date.now()) {
    if (!isPlainObject(video)) {
        return "unknown";
    }

    for (const field of [
        "released",
        "releaseDate",
        "airDate",
        "aired",
        "firstAired",
        "premiered",
        "publishedAt",
        "availableAt",
    ]) {
        const releaseTimestamp = readReleaseTimestamp(video[field]);
        if (releaseTimestamp === null) {
            continue;
        }

        return releaseTimestamp <= now ? "released" : "unreleased";
    }

    return "unknown";
}

function readVideoReleaseStatus(video, now = Date.now()) {
    const explicitStatus = readExplicitReleaseStatus(video);
    if (explicitStatus === "unreleased") {
        return explicitStatus;
    }

    const dateStatus = readReleaseDateStatus(video, now);
    if (dateStatus !== "unknown") {
        return dateStatus;
    }

    return explicitStatus;
}

function readSeriesMetaEpisode(video, roots, now = Date.now()) {
    const position = roots.map((root) => parseSeriesVideoPosition(video?.id, root)).find(Boolean);
    if (!position) return null;

    return {
        ...position,
        videoId: video.id,
        title: readNonEmptyString(video.title) ?? readNonEmptyString(video.name),
        releaseStatus: readVideoReleaseStatus(video, now),
    };
}

function buildReleaseMetaCandidateIds(imdbId, sourceContext = {}) {
    const context = isPlainObject(sourceContext) ? sourceContext : {};
    const candidateIds = [];
    const seenIds = new Set();
    const addCandidateId = (value) => {
        const candidateId = readNonEmptyString(value);
        if (!candidateId || seenIds.has(candidateId)) {
            return;
        }

        seenIds.add(candidateId);
        candidateIds.push(candidateId);
    };

    addCandidateId(context.seriesId);
    addCandidateId(context.libraryItemId);
    addCandidateId(context.imdbId);
    addCandidateId(imdbId);

    return candidateIds;
}

/**
 * Fetch series metadata (episode list) from a provider.
 * Returns array of { season, episode, title, releaseStatus } or empty array.
 */
async function fetchSeriesMeta(provider, seriesMetaId, now = Date.now(), verifiedAliases = []) {
    const baseUrl = readNonEmptyString(provider.url);
    if (!baseUrl) return [];
    const result = await releaseMetadata.read({
        baseUrl,
        id: seriesMetaId,
        type: "series",
        allowInferredCatalog: true,
        aliases: verifiedAliases.filter((id) => id !== seriesMetaId),
    });
    const roots = [seriesMetaId, ...verifiedAliases];
    return (result.meta?.videos ?? []).map((video) => readSeriesMetaEpisode(video, roots, now)).filter(Boolean);
}

async function fetchSeriesMetaForCandidates(provider, candidateIds, verifiedAliases, now = Date.now()) {
    for (const candidateId of candidateIds) {
        const episodes = await fetchSeriesMeta(provider, candidateId, now, verifiedAliases);
        if (episodes.length > 0) {
            return { episodes, candidateId };
        }
    }

    return { episodes: [], candidateId: null };
}

async function findConfirmedEpisodeReleaseStatus(provider, candidateIds, target, now, verifiedAliases) {
    for (const candidateId of candidateIds) {
        const episodes = await fetchSeriesMeta(provider, candidateId, now, verifiedAliases);
        const matchingEpisode = episodes.find(
            (episode) => episode.season === target.season && episode.episode === target.episode,
        );
        if (!matchingEpisode || matchingEpisode.releaseStatus === "unknown") {
            continue;
        }

        return { status: matchingEpisode.releaseStatus, candidateId };
    }

    return { status: "unknown", candidateId: null };
}

function isAioStreamsProvider(provider) {
    const haystack =
        `${readNonEmptyString(provider.name) ?? ""} ${readNonEmptyString(provider.id) ?? ""}`.toLowerCase();
    return haystack.includes("aiostreams") || haystack.includes("aio streams");
}

function getReleaseCheckProviderOrder(enabledProviders) {
    const orderedProviders = [];
    const seenProviders = new Set();
    const addProvider = (provider) => {
        const key = readNonEmptyString(provider.url) ?? readNonEmptyString(provider.id) ?? provider.name;
        if (!key || seenProviders.has(key)) {
            return;
        }

        seenProviders.add(key);
        orderedProviders.push(provider);
    };

    if (enabledProviders[0]) {
        addProvider(enabledProviders[0]);
    }

    for (const provider of enabledProviders.filter(isAioStreamsProvider)) {
        addProvider(provider);
    }

    for (const provider of enabledProviders) {
        addProvider(provider);
    }

    return orderedProviders;
}

async function checkEpisodeReleaseStatus(enabledProviders, imdbId, target, now = Date.now(), sourceContext = {}) {
    const candidateIds = buildReleaseMetaCandidateIds(imdbId, sourceContext);
    const verifiedAliases = getVerifiedReleaseAliases(sourceContext, candidateIds);
    for (const provider of getReleaseCheckProviderOrder(enabledProviders)) {
        const releaseCheck = await findConfirmedEpisodeReleaseStatus(
            provider,
            candidateIds,
            target,
            now,
            verifiedAliases,
        );
        if (releaseCheck.status === "unknown") {
            continue;
        }

        return {
            status: releaseCheck.status,
            source: `${provider.name || provider.id || "addon"} meta ${releaseCheck.candidateId}`,
        };
    }

    if (imdbId) {
        const cinemetaCheck = await findConfirmedEpisodeReleaseStatus(
            { url: CINEMETA_URL, name: "Cinemeta" },
            [imdbId],
            target,
            now,
            [],
        );
        if (cinemetaCheck.status !== "unknown") {
            return {
                status: cinemetaCheck.status,
                source: `Cinemeta meta ${cinemetaCheck.candidateId}`,
            };
        }
    }

    return { status: "unknown", source: null };
}

function getVerifiedReleaseAliases(context, candidateIds) {
    return context.sessionId && context.mappingVerified && context.catalogVideoIds?.includes(context.videoId)
        ? candidateIds
        : [];
}

/**
 * Get the current MPV playlist via IPC.
 * Returns array of filenames currently in the playlist, or null on failure.
 */
async function getMpvPlaylist() {
    return new Promise((resolve) => {
        const socket = net.createConnection({ path: MPV_IPC_PATH });
        let buffer = "";
        let resolved = false;

        socket.on("data", (chunk) => {
            buffer += chunk.toString();

            // MPV IPC responses are JSON lines
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";

            for (const line of lines) {
                if (line.trim().length === 0) continue;
                try {
                    const msg = JSON.parse(line);
                    if (msg.error === "success" && msg.data !== undefined) {
                        if (!resolved) {
                            resolved = true;
                            socket.end();
                            resolve(msg.data);
                        }
                    }
                } catch (_) {
                    // Not JSON, skip
                }
            }
        });

        socket.on("connect", () => {
            // Send get_property command for playlist
            const cmd = JSON.stringify({
                command: ["get_property", "playlist"],
            });
            socket.write(`${cmd}\n`);
        });

        socket.on("error", () => {
            if (!resolved) {
                resolved = true;
                resolve(null);
            }
        });

        socket.on("end", () => {
            if (!resolved) {
                resolved = true;
                resolve(null);
            }
        });

        // Timeout after 5 seconds
        setTimeout(() => {
            if (!resolved) {
                resolved = true;
                socket.end();
                resolve(null);
            }
        }, 5000);
    });
}

/**
 * Append a titled M3U entry via loadlist so the queued item has a display name immediately.
 * Returns true if successfully sent, false on failure.
 */
async function appendToMpvPlaylist(url, title, binding, isCurrent) {
    const tmpPath = path.join(os.tmpdir(), `stremio-auto-fetch-${crypto.randomBytes(8).toString("hex")}.m3u`);
    try {
        fs.writeFileSync(tmpPath, buildMpvPlaylist([{ url, title }]));
        return await new Promise((resolve) => {
            const socket = net.createConnection({ path: MPV_IPC_PATH });
            let buffer = "";
            let resolved = false;
            const properties = new Map();
            const finish = (success) => {
                if (resolved) return;
                resolved = true;
                clearTimeout(timer);
                socket.destroy();
                resolve(success);
            };
            const sendAppend = () => {
                if (!isCurrent()) return finish(false);
                socket.write(
                    `${JSON.stringify({
                        command: ["loadlist", tmpPath, "append"],
                        request_id: 1,
                    })}\n`,
                );
            };

            socket.on("connect", () => {
                if (!binding) {
                    sendAppend();
                    return;
                }
                const commands = [
                    ["pid", 2],
                    ["path", 3],
                ];
                const payload = commands
                    .map(([property, request_id]) =>
                        JSON.stringify({ command: ["get_property", property], request_id }),
                    )
                    .join("\n");
                socket.write(`${payload}\n`);
            });

            socket.on("data", (chunk) => {
                buffer += chunk.toString();

                // MPV IPC responses are JSON lines
                const lines = buffer.split("\n");
                buffer = lines.pop() || "";

                for (const line of lines) {
                    if (line.trim().length === 0) continue;
                    try {
                        const msg = JSON.parse(line);
                        if (resolved) return;
                        if (msg.request_id === 1) {
                            if (msg.error !== "success") {
                                console.error(`[MPV Bridge] MPV rejected playlist append: ${msg.error}`);
                            }
                            finish(msg.error === "success");
                        } else if (binding && (msg.request_id === 2 || msg.request_id === 3)) {
                            properties.set(msg.request_id, msg.error === "success" ? msg.data : null);
                            if (properties.size === 2) {
                                const active = readConfig().stremioPlayback;
                                const sessionMatches = binding.sessionId
                                    ? active?.status === "active" && active.sessionId === binding.sessionId
                                    : !active;
                                if (
                                    !sessionMatches ||
                                    properties.get(2) !== binding.pid ||
                                    hashAutoFetchedPlaybackIdentifier(properties.get(3)) !== binding.pathHash
                                ) {
                                    finish(false);
                                } else {
                                    sendAppend();
                                }
                            }
                        }
                    } catch (_) {
                        // Not JSON, skip
                    }
                }
            });

            socket.on("error", (err) => {
                if (!resolved) {
                    console.error(`[MPV Bridge] IPC socket error appending to playlist: ${err.message}`);
                    finish(false);
                }
            });

            socket.on("end", () => {
                if (!resolved) {
                    console.error("[MPV Bridge] IPC socket closed unexpectedly while appending to playlist");
                    finish(false);
                }
            });

            const timer = setTimeout(() => {
                if (!resolved) {
                    console.error("[MPV Bridge] IPC timeout while appending to playlist (5s)");
                    finish(false);
                }
            }, 5000);
        });
    } catch (error) {
        console.error(`[MPV Bridge] Failed to append titled playlist: ${error.message}`);
        return false;
    } finally {
        try {
            fs.unlinkSync(tmpPath);
        } catch (_) {
            // Playlist parsing finishes before loadlist responds; the temporary file is no longer needed.
        }
    }
}

/**
 * Show an on-screen message in MPV via IPC.
 * Returns true if successfully sent, false on failure.
 */
async function showMpvMessage(text, duration = 3000) {
    return new Promise((resolve) => {
        const socket = net.createConnection({ path: MPV_IPC_PATH });
        let resolved = false;

        socket.on("connect", () => {
            const cmd = JSON.stringify({
                command: ["show-text", text, String(duration)],
            });
            socket.write(`${cmd}\n`);
        });

        socket.on("data", () => {
            if (!resolved) {
                resolved = true;
                socket.destroy();
                resolve(true);
            }
        });

        socket.on("error", () => {
            if (!resolved) {
                resolved = true;
                socket.destroy();
                resolve(false);
            }
        });

        socket.on("end", () => {
            if (!resolved) {
                resolved = true;
                resolve(false);
            }
        });

        setTimeout(() => {
            if (!resolved) {
                resolved = true;
                socket.destroy();
                resolve(false);
            }
        }, 2000);
    });
}

/**
 * Collect next episodes after the current one.
 * Fetches metadata from providers to discover episode list,
 * then tries to find streams for each next episode.
 */
async function collectNextEpisodes(
    config,
    imdbId,
    name,
    season,
    episode,
    extraEpisodes,
    currentPlaylistOverride = undefined,
    releaseMetaContext = {},
    history = null,
) {
    const providers = config.providers || [];
    const enabledProviders = providers.filter((p) => p.enabled && p.url);

    if (enabledProviders.length === 0) {
        console.log("[MPV Bridge] No enabled providers for auto-fetch");
        return {
            items: [],
            skippedInFlight: 0,
            skippedCompleted: 0,
            skippedNotFound: 0,
            skippedPlaylist: 0,
            skippedUnreleased: 0,
            newlyNotFound: 0,
        };
    }

    const streamId = imdbId ?? releaseMetaContext.seriesId;
    const releaseMetaCandidateIds = buildReleaseMetaCandidateIds(imdbId, releaseMetaContext);
    const verifiedAliases = getVerifiedReleaseAliases(releaseMetaContext, releaseMetaCandidateIds);

    // Get current MPV playlist to skip already-present episodes
    const currentPlaylist = currentPlaylistOverride ?? (await getMpvPlaylist());
    const existingTitles = new Set();
    const existingEpisodeKeys = new Set();
    let inferredGroup = null;
    if (currentPlaylist && Array.isArray(currentPlaylist)) {
        for (const item of currentPlaylist) {
            if (item.filename) {
                existingTitles.add(item.filename);
                const episodeKey = readEpisodeKeyFromPlaylistValue(item.filename);
                if (episodeKey) {
                    existingEpisodeKeys.add(episodeKey);
                }
                if (!inferredGroup) {
                    inferredGroup = extractReleaseGroup(item.filename);
                }
            }

            if (item.title) {
                const episodeKey = readEpisodeKeyFromPlaylistValue(item.title);
                if (episodeKey) {
                    existingEpisodeKeys.add(episodeKey);
                }
                if (!inferredGroup) {
                    inferredGroup = extractReleaseGroup(item.title);
                }
            }
        }
    }

    // Try to discover episodes from provider metadata
    const nativeHistory = history && !/^tt\d+$/.test(releaseMetaContext.libraryItemId);
    let discoveredEpisodes = nativeHistory ? catalogEpisodes(history.videoIds, streamId) : [];
    if (!discoveredEpisodes.length) {
        for (const p of enabledProviders) {
            const { episodes, candidateId } = await fetchSeriesMetaForCandidates(
                p,
                releaseMetaCandidateIds,
                verifiedAliases,
            );
            if (episodes.length > 0) {
                discoveredEpisodes = episodes;
                console.log(
                    `[MPV Bridge] Discovered ${episodes.length} episodes from ${p.name || p.id} meta ${candidateId}`,
                );
                break;
            }
        }
    }

    if (!discoveredEpisodes.length && imdbId) {
        const cinemetaEpisodes = await fetchSeriesMeta({ url: CINEMETA_URL, name: "Cinemeta" }, imdbId);
        if (cinemetaEpisodes.length > 0) {
            discoveredEpisodes = cinemetaEpisodes;
            console.log(`[MPV Bridge] Discovered ${cinemetaEpisodes.length} episodes from Cinemeta meta ${imdbId}`);
        }
    }

    const watched = history ? new Set(history.watchedVideoIds) : null;
    const fallbackCatalogVideoIds = history?.videoIds ?? releaseMetaContext.catalogVideoIds;
    if (discoveredEpisodes.length === 0 && Array.isArray(fallbackCatalogVideoIds) && fallbackCatalogVideoIds.length) {
        const catalogRoot = streamId ?? imdbId;
        discoveredEpisodes = catalogRoot
            ? fallbackCatalogVideoIds
                  .filter((id) => typeof id === "string" && id.startsWith(`${catalogRoot}:`))
                  .map((id) => readSeriesMetaEpisode({ id }, [catalogRoot]))
                  .filter(Boolean)
            : [];
    }
    if (discoveredEpisodes.length === 0) {
        console.log("[MPV Bridge] No series meta available, falling back to sequential episode increment");
        const episodeCount = extraEpisodes + (watched ? HISTORY_LOOKAHEAD : 0);
        for (let i = 1; i <= episodeCount; i++) {
            discoveredEpisodes.push({
                season: season,
                episode: episode + i,
                title: null,
            });
        }
    }
    const episodesWithIds = discoveredEpisodes.map((ep) => ({
        ...ep,
        videoId: matchesSeriesPosition(ep.videoId, streamId, ep.season, ep.episode)
            ? ep.videoId
            : getSeriesEpisodeVideoId(streamId, ep.season, ep.episode),
    }));
    const nextEpisodes = selectFollowingEpisodes(
        episodesWithIds,
        { season, episode, streamId },
        extraEpisodes,
        watched,
    );

    // Fetch streams for each next episode
    const items = [];
    let skippedInFlight = 0;
    let skippedCompleted = 0;
    let skippedNotFound = 0;
    let skippedPlaylist = 0;
    let skippedUnreleased = 0;
    let newlyNotFound = 0;
    let failedLookups = 0;
    // Target dedupe: track SxxExx keys we've already added in THIS request so
    // that two concurrent auto-fetch calls (or a single call whose response
    // includes the same target twice) cannot both append the same episode.
    // This complements `existingTitles` which only dedupes by URL against
    // the MPV playlist already on disk.
    const seenEpisodeKeys = new Set();
    for (const ep of nextEpisodes) {
        if (items.length >= extraEpisodes) break;
        if (releaseMetaContext.sessionId && releaseMetaContext.libraryItemId !== streamId) {
            const catalog = history?.videoIds ?? releaseMetaContext.catalogVideoIds;
            if (Array.isArray(catalog) ? !catalog.includes(ep.videoId) : ep.season !== season) continue;
        }
        const epKey = `S${String(ep.season).padStart(2, "0")}E${String(ep.episode).padStart(2, "0")}`;
        const episodeKey = buildAutoFetchEpisodeKey(streamId, name, ep.season, ep.episode);
        const dedupeKey = releaseMetaContext.sessionId ? `${releaseMetaContext.sessionId}:${episodeKey}` : episodeKey;
        // Skip targets we've already handled in this run.
        if (seenEpisodeKeys.has(epKey)) {
            console.log(`[MPV Bridge] Auto-fetch: Skipped duplicate target: ${epKey}`);
            continue;
        }

        if (existingEpisodeKeys.has(epKey)) {
            console.log(`[MPV Bridge] Auto-fetch: ${epKey} already in playlist, skipping`);
            completeAutoFetchEpisodeKey(dedupeKey);
            seenEpisodeKeys.add(epKey);
            skippedPlaylist++;
            continue;
        }

        const status = getAutoFetchEpisodeStatus(dedupeKey);
        if (status) {
            console.log(`[MPV Bridge] Auto-fetch: ${epKey} already ${status}, skipping`);
            seenEpisodeKeys.add(epKey);
            if (status === "in-flight") {
                skippedInFlight++;
                if (watched) break;
            } else if (status === "completed") {
                skippedCompleted++;
            } else if (status === "not-found") {
                skippedNotFound++;
            }
            continue;
        }

        const releaseCheck = await checkEpisodeReleaseStatus(
            enabledProviders,
            imdbId,
            ep,
            Date.now(),
            releaseMetaContext,
        );
        if (releaseCheck.status === "unreleased") {
            const sourceDetail = releaseCheck.source ? ` (${releaseCheck.source})` : "";
            console.log(`[DETAIL] target not released, skipping auto-fetch: ${epKey}${sourceDetail}`);
            seenEpisodeKeys.add(epKey);
            skippedUnreleased++;
            continue;
        }

        if (!reserveAutoFetchEpisodeKey(dedupeKey)) {
            console.log(`[MPV Bridge] Auto-fetch: ${epKey} already in-flight, skipping`);
            seenEpisodeKeys.add(epKey);
            skippedInFlight++;
            continue;
        }

        let found = false;
        let completedProviderLookups = 0;
        let failedProviderLookups = 0;
        for (const p of enabledProviders) {
            console.log(`[MPV Bridge] Auto-fetch: Trying ${p.name || p.id} for ${epKey}...`);
            const streams = await fetchStreams(p.url, ep.videoId);
            if (streams === null) {
                failedProviderLookups++;
                console.log(
                    `[MPV Bridge] Auto-fetch: ${epKey} lookup failed on ${p.name || p.id}; target remains retryable`,
                );
                continue;
            }

            completedProviderLookups++;
            const effectiveConfig = {
                ...config,
                ...(inferredGroup && !config.preferredGroup ? { inferredGroup } : {}),
                ...(name ? { seriesName: name } : {}),
            };
            const streamItem = findBestStream(streams, effectiveConfig, ep.season, ep.episode);
            if (streamItem) {
                if (!inferredGroup && streamItem.title) {
                    inferredGroup = extractReleaseGroup(streamItem.title);
                }
                // Check if already in MPV playlist
                if (existingTitles.has(streamItem.url)) {
                    console.log(`[MPV Bridge] Auto-fetch: ${epKey} already in playlist, skipping`);
                    completeAutoFetchEpisodeKey(dedupeKey);
                    found = true; // Mark as handled so we don't try other providers
                    seenEpisodeKeys.add(epKey);
                    skippedPlaylist++;
                    break;
                }

                console.log(`[MPV Bridge] Auto-fetch: Found ${epKey} on ${p.name || p.id}`);
                items.push({
                    url: streamItem.url,
                    title: streamItem.title || epKey,
                    episodeTitle: ep.title ?? null,
                    displayTitle:
                        `${readNonEmptyString(name) || ""} ${epKey}${ep.title ? ` - ${ep.title}` : ""}`.trim(),
                    season: ep.season,
                    episode: ep.episode,
                    videoId: ep.videoId,
                    dedupeKey,
                });
                seenEpisodeKeys.add(epKey);
                found = true;
                break;
            }
        }

        if (!found) {
            if (completedProviderLookups > 0 && failedProviderLookups === 0) {
                markAutoFetchEpisodeNotFound(dedupeKey);
                newlyNotFound++;
                console.log(`[MPV Bridge] Auto-fetch: ${epKey} not found on any provider; cached for retry later`);
            } else {
                releaseAutoFetchEpisodeKey(dedupeKey);
                failedLookups++;
                console.log(`[MPV Bridge] Auto-fetch: ${epKey} lookup incomplete; target remains retryable`);
                if (watched) break;
            }
        }
    }

    return {
        items,
        skippedInFlight,
        skippedCompleted,
        skippedNotFound,
        skippedPlaylist,
        skippedUnreleased,
        newlyNotFound,
        ...(failedLookups > 0 ? { failedLookups } : {}),
    };
}

/**
 * POST /auto-fetch endpoint
 * Fetches the current episode + next episodes and appends them to the running MPV instance.
 */
app.post("/auto-fetch", async (req, res) => {
    const body = req.body;

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return res.status(400).json({ error: "Request body must be a valid JSON object" });
    }

    // Validate required fields
    const requiredFields = ["name", "season", "episode", "type"];
    for (const field of requiredFields) {
        if (!(field in body) || body[field] === undefined || body[field] === null) {
            return res.status(400).json({ error: `Missing required field: ${field}` });
        }
    }

    // Validate types
    if (body.imdbId !== null && (typeof body.imdbId !== "string" || !/^tt\d+$/.test(body.imdbId))) {
        return res.status(400).json({ error: "imdbId must be an IMDb ID" });
    }
    if (typeof body.name !== "string") {
        return res.status(400).json({ error: "name must be a string" });
    }
    if (typeof body.season !== "number" || !Number.isInteger(body.season) || body.season < 1) {
        return res.status(400).json({ error: "season must be a positive integer" });
    }
    if (typeof body.episode !== "number" || !Number.isInteger(body.episode) || body.episode < 1) {
        return res.status(400).json({ error: "episode must be a positive integer" });
    }
    if (body.type !== "series") {
        return res.status(400).json({ error: "Auto-fetch requires a series" });
    }

    // Validate optional extraEpisodes (default 2 — unified with userscript + RPC)
    let extraEpisodes = 2;
    if (body.extraEpisodes !== undefined) {
        if (typeof body.extraEpisodes !== "number" || !Number.isInteger(body.extraEpisodes)) {
            return res.status(400).json({ error: "extraEpisodes must be an integer" });
        }
        extraEpisodes = Math.max(1, Math.min(25, body.extraEpisodes));
    }

    const savedConfig = readConfig();
    const startingLegacyRevision = legacyContextRevision;
    if (savedConfig.autoFetch?.enabled === false) {
        console.log("[MPV Bridge] Auto-fetch disabled by config");
        return res.json({ success: true, added: 0, message: "Auto-fetch disabled by config" });
    }

    const config = mergeAutoFetchRequestConfig(savedConfig, body);
    const { imdbId, season, episode } = body;
    const session = savedConfig.stremioPlayback;
    if (!session && body.legacyContextRevision !== undefined && body.legacyContextRevision !== startingLegacyRevision) {
        return res.status(503).json({ success: false, error: LEGACY_CONTEXT_CLEARED });
    }
    const legacyContextWasCleared = () => !session && startingLegacyRevision !== legacyContextRevision;
    let binding = null;
    let entry = null;
    if (session || body.sessionId) {
        entry =
            typeof body.pathHash === "string" && /^[a-f0-9]{64}$/.test(body.pathHash)
                ? session?.entries?.[body.pathHash]
                : null;
        if (
            session?.status !== "active" ||
            session.sessionId !== body.sessionId ||
            !entry ||
            entry.imdbId !== imdbId ||
            entry.videoId !== body.videoId ||
            entry.libraryItemId !== body.libraryItemId ||
            entry.season !== season ||
            entry.episode !== episode
        ) {
            return res.status(409).json({ error: "Playback session or episode changed" });
        }
        binding = { sessionId: session.sessionId, pid: session.pid, pathHash: body.pathHash };
    } else if (
        Number.isSafeInteger(body.mpvPid) &&
        body.mpvPid > 0 &&
        typeof body.pathHash === "string" &&
        /^[a-f0-9]{64}$/.test(body.pathHash)
    ) {
        binding = { sessionId: null, pid: body.mpvPid, pathHash: body.pathHash };
    }
    if (
        imdbId === null &&
        (!session ||
            !entry?.seriesId ||
            getSeriesVideoRoot(entry.videoId) !== entry.seriesId ||
            entry.seriesId !== entry.libraryItemId)
    ) {
        return res.status(400).json({ error: "Native series AutoFetch requires a verified playback session" });
    }
    const name = entry?.nameSource === "metadata-by-id" ? (entry.name ?? body.name) : body.name;
    const sourceStremioContext = {
        ...entry,
        libraryItemId: entry?.libraryItemId ?? readNonEmptyString(body.libraryItemId) ?? imdbId,
        seriesId: entry?.seriesId ?? readNonEmptyString(body.seriesId),
        imdbId,
        name,
        type: body.type,
        episodesInSeason: entry?.episodesInSeason ?? readPositiveIntegerValue(body.episodesInSeason),
        ...(session ? { sessionId: session.sessionId, catalogVideoIds: session.catalogVideoIds } : {}),
    };

    console.log(
        "[MPV Bridge] /auto-fetch",
        JSON.stringify({
            diagnosticId: diagnosticSessionId(session?.diagnosticId),
            videoId: diagnosticMediaId(entry?.videoId ?? body.videoId),
            season,
            episode,
            extraEpisodes,
        }),
    );

    let history = null;
    if (session?.playlistHistoryMode === "unwatched") {
        const historyAuth = getPlaylistHistoryAuth(session);
        const historyIsCurrent = () => {
            const active = readConfig().stremioPlayback;
            if (active?.sessionId !== session.sessionId) return false;
            const auth = getPlaylistHistoryAuth(active);
            return !!auth && auth.generation === historyAuth?.generation;
        };
        const observed = historyAuth
            ? await readPlaylistHistory(historyAuth, sourceStremioContext, historyIsCurrent)
            : null;
        if (historyAuth && !historyIsCurrent()) {
            return res.status(503).json({ success: false, error: "Playback profile changed; retry AutoFetch" });
        }
        if (observed) {
            history = observed;
            binding.historyIsCurrent = historyIsCurrent;
        } else {
            console.log("[MPV Bridge] Profile history unavailable; using sequential AutoFetch");
        }
    }
    const isCurrent = () => !legacyContextWasCleared() && binding?.historyIsCurrent?.() !== false;
    // Collect next episodes
    const autoFetchResult = await collectNextEpisodes(
        config,
        imdbId,
        name,
        season,
        episode,
        extraEpisodes,
        undefined,
        sourceStremioContext,
        history,
    );
    const nextItems = autoFetchResult.items;
    if (!isCurrent()) {
        for (const item of nextItems) releaseAutoFetchEpisodeKey(item.dedupeKey);
        return res.status(503).json({
            success: false,
            error: legacyContextWasCleared() ? LEGACY_CONTEXT_CLEARED : "Playback profile changed; retry AutoFetch",
        });
    }

    if (nextItems.length === 0) {
        if (autoFetchResult.failedLookups > 0) {
            return res.status(503).json({ success: false, error: "Addon lookup incomplete; retry later" });
        }
        if (autoFetchResult.skippedInFlight > 0) {
            console.log("[MPV Bridge] Auto-fetch: Target episodes are already being fetched");
            return res.json({
                success: true,
                status: "in_progress",
                added: 0,
                skippedInFlight: autoFetchResult.skippedInFlight,
                skippedCompleted: autoFetchResult.skippedCompleted,
                skippedNotFound: autoFetchResult.skippedNotFound,
                skippedPlaylist: autoFetchResult.skippedPlaylist,
                skippedUnreleased: autoFetchResult.skippedUnreleased,
            });
        }

        if (autoFetchResult.skippedNotFound > 0 && autoFetchResult.newlyNotFound === 0) {
            console.log("[MPV Bridge] Auto-fetch: Target episodes were recently confirmed unavailable");
            return res.json({
                success: true,
                status: "no_new_episodes_recently",
                added: 0,
                message: "Target episodes were recently confirmed unavailable; retry after negative-cache expiry",
                skippedInFlight: 0,
                skippedCompleted: autoFetchResult.skippedCompleted,
                skippedNotFound: autoFetchResult.skippedNotFound,
                skippedPlaylist: autoFetchResult.skippedPlaylist,
                skippedUnreleased: autoFetchResult.skippedUnreleased,
                retryAfterMs: AUTO_FETCH_NOT_FOUND_TTL_MS,
            });
        }

        if (autoFetchResult.skippedUnreleased > 0 && autoFetchResult.newlyNotFound === 0) {
            console.log("[MPV Bridge] Auto-fetch: Target episodes are not released yet");
            return res.json({
                success: true,
                status: "no_released_episodes",
                added: 0,
                message: "Target episodes are not released yet; skipped auto-fetch until release-check cache expires",
                skippedInFlight: 0,
                skippedCompleted: autoFetchResult.skippedCompleted,
                skippedNotFound: autoFetchResult.skippedNotFound,
                skippedPlaylist: autoFetchResult.skippedPlaylist,
                skippedUnreleased: autoFetchResult.skippedUnreleased,
                retryAfterMs: RELEASE_CHECK_TTL_MS,
            });
        }

        if (autoFetchResult.newlyNotFound > 0) {
            console.log("[MPV Bridge] Auto-fetch: No released episodes found");
            return res.json({
                success: true,
                status: "no_released_episodes",
                added: 0,
                message: "No released episodes found on enabled providers; cached for retry later",
                skippedInFlight: 0,
                skippedCompleted: autoFetchResult.skippedCompleted,
                skippedNotFound: autoFetchResult.skippedNotFound,
                skippedPlaylist: autoFetchResult.skippedPlaylist,
                skippedUnreleased: autoFetchResult.skippedUnreleased,
                newlyNotFound: autoFetchResult.newlyNotFound,
                retryAfterMs: AUTO_FETCH_NOT_FOUND_TTL_MS,
            });
        }

        console.log("[MPV Bridge] Auto-fetch: No additional episodes found");
        return res.json({
            success: true,
            status: "completed",
            added: 0,
            skippedInFlight: 0,
            skippedCompleted: autoFetchResult.skippedCompleted,
            skippedNotFound: autoFetchResult.skippedNotFound,
            skippedPlaylist: autoFetchResult.skippedPlaylist,
            skippedUnreleased: autoFetchResult.skippedUnreleased,
        });
    }

    // Append each episode to MPV via IPC
    let added = 0;
    const appendedItems = [];
    for (const item of nextItems) {
        const itemContext = buildAutoFetchedPlaybackContext(sourceStremioContext, item);
        const itemPathHash = hashAutoFetchedPlaybackIdentifier(item.url);
        if (
            (session &&
                (!itemContext ||
                    !itemPathHash ||
                    Object.hasOwn(readConfig().stremioPlayback?.entries ?? {}, itemPathHash))) ||
            (!session && readConfig().stremioPlayback)
        ) {
            releaseAutoFetchEpisodeKey(item.dedupeKey);
            continue;
        }
        const success = await appendToMpvPlaylist(item.url, item.displayTitle, binding, isCurrent);
        if (success) {
            console.log(`[MPV Bridge] Auto-fetch: Appended S${item.season}E${item.episode}`);
            completeAutoFetchEpisodeKey(item.dedupeKey);
            appendedItems.push(item);
            added++;
            if (session) {
                try {
                    const active = readConfig().stremioPlayback;
                    if (active?.sessionId === binding.sessionId) {
                        updatePlaybackSession(binding.sessionId, {
                            entries: {
                                ...active.entries,
                                [itemPathHash]: itemContext,
                            },
                        });
                    }
                } catch {
                    console.warn(`[MPV Bridge] Could not register appended episode for ${binding.sessionId}`);
                }
            }
        } else {
            console.log(`[MPV Bridge] Auto-fetch: Failed to append S${item.season}E${item.episode}`);
            releaseAutoFetchEpisodeKey(item.dedupeKey);
        }
        // Small delay between IPC calls to avoid overwhelming MPV
        if (added > 0 && added < nextItems.length) {
            await new Promise((r) => setTimeout(r, 300));
        }
    }

    console.log(`[MPV Bridge] Auto-fetch: Successfully appended ${added}/${nextItems.length} episode(s)`);

    if (added > 0) {
        try {
            if (!session && isCurrent() && !readConfig().stremioPlayback)
                saveAutoFetchedPlaybackContexts(sourceStremioContext, appendedItems);
        } catch (contextErr) {
            console.error("[MPV Bridge] Failed to save auto-fetched playback context:", contextErr.message);
        }
        const active = readConfig().stremioPlayback;
        if (session ? active?.sessionId === session.sessionId : !active) {
            await showMpvMessage(`Auto-fetch: ${added} episode(s) added`, 5000);
        }
    }

    if (legacyContextWasCleared()) {
        return res.status(503).json({ success: false, added, error: LEGACY_CONTEXT_CLEARED });
    }
    if (autoFetchResult.failedLookups > 0 || (binding && added < nextItems.length)) {
        return res.status(503).json({ success: false, added, error: "Auto-fetch incomplete or playback changed" });
    }
    res.json({ success: true, status: "completed", added });
});

module.exports = {
    app,
    _autoFetchDedupeForTests: {
        AUTO_FETCH_NOT_FOUND_TTL_MS,
        RELEASE_CHECK_TTL_MS,
        buildAutoFetchEpisodeKey,
        buildReleaseMetaCandidateIds,
        checkEpisodeReleaseStatus,
        collectNextEpisodes,
        completeAutoFetchEpisodeKey,
        fetchSeriesMeta,
        getAutoFetchEpisodeStatus,
        isPlayableStremioStream,
        findBestStream,
        markAutoFetchEpisodeNotFound,
        readEpisodeKeyFromPlaylistValue,
        releaseAutoFetchEpisodeKey,
        reserveAutoFetchEpisodeKey,
        resetAutoFetchDedupeForTests,
        AUTO_FETCH_CONTEXT_MAX_ENTRIES,
        AUTO_FETCH_CONTEXT_TTL_MS,
        buildAutoFetchedPlaybackMatchKeys,
        pruneAutoFetchedPlaybackContexts,
        upsertAutoFetchedPlaybackContexts,
        mergeAutoFetchRequestConfig,
    },
};

let server = null;

function startServer() {
    return app.listen(PORT, "127.0.0.1", () => {
        console.log(`
╔═══════════════════════════════════════════════════════════╗
║               Stremio MPV Bridge - Local Server           ║
╠═══════════════════════════════════════════════════════════╣
║  Port: ${String(PORT).padEnd(51)}║
║  Bind: 127.0.0.1 (localhost only)                        ║
║  MPV:  ${MPV_PATH.padEnd(51).substring(0, 51)}║
║  IPC:  ${MPV_IPC_PATH.padEnd(51).substring(0, 51)}║
║                                                           ║
║  Endpoints:                                               ║
║    GET  /health      - Server status check                ║
║    POST /play        - Open URLs in MPV                   ║
║    POST /config      - Update bridge config               ║
║    POST /auto-fetch  - Auto-fetch next episodes           ║
╚═══════════════════════════════════════════════════════════╝
`);

        // Check if config exists on startup
        const startupConfig = readConfig();
        if (startupConfig.stremioMeta) {
            console.log("[MPV Bridge] Found existing stremioMeta in config — ready for sync.");
        } else {
            console.log(
                "[MPV Bridge] No stremioMeta in config yet — will sync when you open content via the extension.",
            );
        }
    });
}

if (process.env.NODE_ENV !== "test") {
    server = startServer();
}

function shutdown() {
    console.log("\n[MPV Bridge] Shutting down...");
    if (!server) {
        process.exit(0);
    }

    server.close(() => {
        console.log("[MPV Bridge] Server stopped.");
        process.exit(0);
    });

    setTimeout(() => process.exit(0), 2000);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
