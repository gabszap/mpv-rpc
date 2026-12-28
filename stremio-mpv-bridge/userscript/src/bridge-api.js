// HTTP communication with the local bridge server (config sync, /play, health).

import { verifyCatalogVideoIds } from "../../shared/stremio-metadata.js";
import { diagnosticSessionId, diagnosticVersion, STREMIO_PLAYBACK_PROTOCOL } from "../../shared/stremio-protocol.js";
import { CONFIG } from "./constants.js";
import { log } from "./logging.js";
import { fingerprintStremioProfile, readActiveStremioProfile } from "./profile-auth.js";
import { buildCurrentBridgeConfig, settings } from "./settings.js";
import { isRealImdbId } from "./url-parser.js";

// Mirrors src/userscript-config-sync.ts — keep in sync.
// The userscript is the source of truth for user-facing configuration.
// The bridge is treated as a synchronized runtime cache. `pendingBridgeConfig`
// holds the most recent config that has not yet been acknowledged by the bridge
// and is flushed (re-posted to /config) before any /play call.
export const bridgeState = { pendingConfig: null, syncedConfigJson: null };
const PROFILE_MONITOR_KEY = "mpv-rpc-profile-monitor";
let pendingProfileCheck = null;
let checkProfileAgain = false;
let lastHealthDiagnostic = "";

function getUserscriptVersion() {
    return diagnosticVersion(typeof GM_info === "undefined" ? undefined : GM_info.script?.version);
}

function postBridgeJson(route, data, timeout = 3000) {
    return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
            method: "POST",
            url: `${CONFIG.SERVER_URL}${route}`,
            headers: { "Content-Type": "application/json" },
            data: JSON.stringify(data),
            timeout,
            onload: (response) => {
                try {
                    if (response.status !== 200) throw new Error("Bridge request failed");
                    resolve(JSON.parse(response.responseText));
                } catch (error) {
                    reject(error);
                }
            },
            onerror: () => reject(new Error("Bridge connection failed")),
            ontimeout: () => reject(new Error("Bridge request timed out")),
        });
    });
}

export async function clearLegacyPlaybackContext() {
    const { cleared } = await postBridgeJson("/playback/clear-legacy-context", { clearLegacyContext: true });
    if (!Array.isArray(cleared)) throw new Error("Invalid bridge cleanup response");
    return cleared.length > 0;
}

export async function readPlaylistHistory(profile, { libraryItemId, videoId }) {
    if (!profile || !libraryItemId || !videoId) return null;
    try {
        const { watchedVideoIds, catalogVideoIds } = await postBridgeJson(
            "/playlist/history",
            {
                profile,
                target: { libraryItemId, videoId },
            },
            4000,
        );
        if (!Array.isArray(watchedVideoIds) || !watchedVideoIds.every((id) => typeof id === "string")) return null;
        const videoIds = verifyCatalogVideoIds(catalogVideoIds, videoId);
        if (!isRealImdbId(libraryItemId) && !videoIds) return null;
        return { watchedVideoIds, videoIds };
    } catch {
        return null;
    }
}

async function checkPlaybackProfile() {
    try {
        const monitorId = GM_getValue(PROFILE_MONITOR_KEY, null);
        if (!monitorId) return;
        const fingerprint = await fingerprintStremioProfile(readActiveStremioProfile());
        const { sessionId } = await postBridgeJson("/playback/profile", { monitorId, fingerprint });
        if (sessionId) {
            const currentFingerprint = await fingerprintStremioProfile(readActiveStremioProfile());
            await postBridgeJson("/playback/revoke-auth", { sessionId, monitorId, fingerprint: currentFingerprint });
        }
    } catch {
        log("[Bridge] Could not check the playback profile");
    }
}

export function revokeChangedStremioProfile() {
    checkProfileAgain = true;
    pendingProfileCheck ??= (async () => {
        try {
            do {
                checkProfileAgain = false;
                await checkPlaybackProfile();
            } while (checkProfileAgain);
        } finally {
            pendingProfileCheck = null;
        }
    })();
    return pendingProfileCheck;
}

export function postBridgeConfig(config) {
    return new Promise((resolve, reject) => {
        try {
            GM_xmlhttpRequest({
                method: "POST",
                url: "http://localhost:9632/config",
                headers: { "Content-Type": "application/json" },
                data: JSON.stringify(config),
                onload: (r) => {
                    if (r.status >= 200 && r.status < 300) {
                        bridgeState.syncedConfigJson = JSON.stringify(config);
                        resolve();
                        return;
                    }

                    const responseBody = (r.responseText || "").trim();
                    const detail = responseBody ? `: ${responseBody}` : "";
                    reject(new Error(`Config sync failed (HTTP ${r.status})${detail}`));
                },
                onerror: () => reject(new Error("Config sync failed: connection failed")),
                ontimeout: () => reject(new Error("Config sync failed: request timed out")),
            });
        } catch (e) {
            reject(e);
        }
    });
}

async function flushPendingBridgeConfig() {
    const configToFlush = bridgeState.pendingConfig;
    if (!configToFlush) {
        return true;
    }
    try {
        await postBridgeConfig(configToFlush);
    } catch (_) {
        return false;
    }
    if (bridgeState.pendingConfig === configToFlush) {
        bridgeState.pendingConfig = null;
    }
    return true;
}

export async function syncBridgeConfig() {
    if (bridgeState.pendingConfig) {
        return flushPendingBridgeConfig();
    }
    const current = buildCurrentBridgeConfig();
    const serialized = JSON.stringify(current);
    if (bridgeState.syncedConfigJson === serialized) {
        return true;
    }
    try {
        await postBridgeConfig(current);
        return true;
    } catch (error) {
        log("[Bridge] Background config sync failed:", error.message);
        return false;
    }
}

function getNonEmptyString(value) {
    if (typeof value !== "string") {
        return null;
    }

    const trimmedValue = value.trim();
    return trimmedValue.length > 0 ? trimmedValue : null;
}

function buildBridgeStremioMeta(content) {
    if (!content || typeof content !== "object") {
        return null;
    }

    const meta = {};
    const stringFields = ["seriesId", "libraryItemId", "videoId", "episodeTitle", "type"];
    const numberFields = ["season", "episode", "episodesInSeason"];

    for (const field of stringFields) {
        const value = getNonEmptyString(content[field]);
        if (value) {
            meta[field] = value;
        }
    }

    const imdbId = getNonEmptyString(content.imdbId);
    if (imdbId && isRealImdbId(imdbId)) {
        meta.imdbId = imdbId;
    } else if (content.imdbId === null) {
        meta.imdbId = null;
    }

    for (const field of numberFields) {
        const value = content[field];
        if (Number.isSafeInteger(value) && value >= (field === "season" ? 0 : 1)) {
            meta[field] = value;
        }
    }

    if (content.nameSource === "metadata-by-id" && getNonEmptyString(content.name)) {
        meta.name = content.name.trim();
        meta.nameSource = content.nameSource;
        if (content.metadataOrigin === "cinemeta" || content.metadataOrigin === "addon") {
            meta.metadataOrigin = content.metadataOrigin;
        }
    }
    if (content.mappingVerified === true) meta.mappingVerified = true;
    if (Array.isArray(content.catalogVideoIds)) meta.catalogVideoIds = content.catalogVideoIds;
    const hasIdentity = Boolean(meta.seriesId || meta.libraryItemId || meta.videoId || meta.imdbId);
    return hasIdentity ? meta : null;
}

export async function checkServer() {
    return new Promise((r) =>
        GM_xmlhttpRequest({
            method: "GET",
            url: `${CONFIG.SERVER_URL}/health`,
            timeout: 5000,
            onload: (res) => {
                if (res.status !== 200) {
                    lastHealthDiagnostic = "";
                    r(false);
                    return;
                }
                try {
                    const health = JSON.parse(res.responseText);
                    const diagnostic = JSON.stringify({
                        userscriptVersion: getUserscriptVersion(),
                        bridgeVersion: diagnosticVersion(health?.bridgeVersion),
                        playbackProtocol: Number.isSafeInteger(health?.playbackProtocol)
                            ? health.playbackProtocol
                            : undefined,
                    });
                    if (lastHealthDiagnostic !== diagnostic) {
                        lastHealthDiagnostic = diagnostic;
                        log("[Bridge] Versions", diagnostic);
                    }
                } catch {
                    // Older health responses may not report a version.
                }
                r(true);
            },
            onerror: () => r(false),
            ontimeout: () => r(false),
        }),
    );
}

export function sendToMPV(playlist, title, isCurrent) {
    // Mirrors src/userscript-config-sync.ts — keep in sync.
    // Flush any pending config to the bridge before opening MPV
    // so the bridge runtime cache is never stale relative to /play.
    if (bridgeState.pendingConfig) {
        return flushPendingBridgeConfig().then((flushed) => {
            if (!flushed) {
                log("[Bridge] Pending config sync failed; aborting /play");
                return Promise.reject(new Error("Pending config sync failed"));
            }
            return sendToMPVInner(playlist, title, isCurrent);
        });
    }
    // Reconcile persisted GM_getValue settings (e.g. providers toggled before a
    // page reload or while the bridge was offline) before /play starts a session.
    return syncBridgeConfig().then(() => sendToMPVInner(playlist, title, isCurrent));
}

async function sendToMPVInner(playlist, title, isCurrent) {
    if (!isCurrent()) throw new Error("Stremio route or profile changed");
    const profile = readActiveStremioProfile();
    let monitorId = GM_getValue(PROFILE_MONITOR_KEY, null);
    if (profile && !monitorId) {
        monitorId = crypto.randomUUID();
        GM_setValue(PROFILE_MONITOR_KEY, monitorId);
    }
    return new Promise((resolve, reject) => {
        const realImdbId = isRealImdbId(title.imdbId) ? title.imdbId : null;

        log(`Bridge: Opening item ${title.libraryItemId || title.seriesId} (IMDb: ${realImdbId || "none"})`);

        GM_xmlhttpRequest({
            method: "POST",
            url: `${CONFIG.SERVER_URL}/play`,
            headers: { "Content-Type": "application/json" },
            data: JSON.stringify({
                playlist,
                contentTitle: title.videoId || title.streamId || realImdbId || title.seriesId,
                args: settings.mpvArgsStr,
                stremioAuth: profile?.authKey,
                stremioProfileId: profile?.profileId ?? null,
                stremioProfileMonitor: monitorId,
                stremioContext: buildBridgeStremioMeta(title),
                playlistHistoryMode: title.playlistHistoryMode,
                stremioSettings: title.stremioSettings,
                playbackProtocol: STREMIO_PLAYBACK_PROTOCOL,
                userscriptVersion: getUserscriptVersion(),
            }),
            onload: (r) => {
                if (r.status !== 200) {
                    reject(
                        new Error(
                            r.status === 409
                                ? "Update the bridge and userscript to compatible versions."
                                : "Server error",
                        ),
                    );
                    return;
                }
                let profileBound = false;
                try {
                    const response = JSON.parse(r.responseText);
                    const diagnosticId = diagnosticSessionId(response?.diagnosticId);
                    if (diagnosticId) log("[Bridge] Playback diagnostic ID", diagnosticId);
                    profileBound = response?.profileBound === true;
                } catch {
                    // Older bridge builds may omit a session ID.
                }
                void revokeChangedStremioProfile();
                resolve(profileBound);
            },
            onerror: () => reject(new Error("Connection failed")),
        });
    });
}
