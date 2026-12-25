import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getSeriesVideoRoot } from "../../stremio-mpv-bridge/shared/stremio-metadata";
import type { MpvData } from "../integrations/mpv";
import { readStremioPlaybackContext, type StremioPlaybackContext } from "../stremio-sync/context";
import {
    getCanonicalEpisodePosition,
    getCanonicalStremioIdentity,
    hasIndependentPlaybackIdMatch,
} from "../stremio-sync/identity";
import { config } from "./config";

const CONFIG_PATH = path.resolve(process.env.STREMIO_MPV_CONFIG_DIR || ".config", ".stremio-mpv-config.json");
const TRIGGER_COOLDOWN_MS = 60_000;
const AUTO_FETCH_THRESHOLD_PERCENT = 80;

let activePlaybackKey: string | null = null;
let completedKey: string | null = null;
let blockedReason: string | null = null;
const attempts = new Map<string, { retryAt: number; count: number }>();
const inFlight = new Set<string>();

/**
 * Build a stable key identifying the current episode the user is watching.
 * Prefers `imdb_id` (stable across filename changes within the same show),
 * falls back to `series_title`. Null season/episode collapse to `00`.
 */
export function buildCurrentEpisodeKey(data: MpvData): string {
    const idPart = data.imdb_id || data.series_title || "unknown";
    const s = data.season ?? 0;
    const e = data.episode ?? 0;
    return `${idPart}:S${String(s).padStart(2, "0")}E${String(e).padStart(2, "0")}`;
}

interface SharedConfig {
    autoFetch?: { enabled?: boolean };
    extraEpisodes?: number;
    providers?: unknown[];
}

type AutoFetchBridgeResponse = {
    success?: boolean;
    status?: "completed" | "in_progress" | "no_new_episodes_recently" | "no_released_episodes";
    added?: number;
    skippedInFlight?: number;
    skippedCompleted?: number;
    skippedNotFound?: number;
    skippedPlaylist?: number;
    skippedUnreleased?: number;
    newlyNotFound?: number;
    error?: string;
    message?: string;
    retryAfterMs?: number;
};

function readSharedConfig(): SharedConfig | null {
    try {
        const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8")) as unknown;
        return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as SharedConfig) : null;
    } catch {
        return null;
    }
}

function resolveLegacyPosition(context: StremioPlaybackContext, data: MpvData): StremioPlaybackContext {
    if (context.videoId || !hasIndependentPlaybackIdMatch(context, data)) return context;

    // Older configs recorded the parser's local numbering without a video ID.
    const position = getCanonicalEpisodePosition(null, data);
    if (position.season === null || position.episode === null) return context;
    const missingPosition = context.season === null && context.episode === null;
    const matchesLocalPosition =
        context.season === (data.season ?? position.season) &&
        context.episode === data.episode &&
        (position.source === "split-part-rule" || data.adjusted_episode === null);
    return missingPosition || matchesLocalPosition
        ? { ...context, season: position.season, episode: position.episode }
        : context;
}

export async function checkAndTriggerAutoFetch(data: MpvData): Promise<void> {
    if (!config.autoFetch.enabled || data.playlistCount <= 0) return;

    const playbackKey = JSON.stringify([data.mpvPid, data.path ?? data.filename, data.playlistPos]);
    if (activePlaybackKey !== playbackKey) {
        activePlaybackKey = playbackKey;
        completedKey = null;
        blockedReason = null;
        attempts.clear();
    }

    if (data.percent_pos < AUTO_FETCH_THRESHOLD_PERCENT) {
        completedKey = null;
        blockedReason = null;
        for (const attempt of attempts.values()) attempt.count = 0;
        return;
    }
    if (data.playlistPos !== data.playlistCount - 1) return;

    const sharedConfig = readSharedConfig();
    if (!sharedConfig || sharedConfig.autoFetch?.enabled === false) return;

    const context = readStremioPlaybackContext(data);
    const identity = context && getCanonicalStremioIdentity(resolveLegacyPosition(context, data), data);
    const nativeSeries =
        identity?.context.sessionId && getSeriesVideoRoot(identity.videoId) === identity.context.libraryItemId;
    if (
        !identity?.videoId ||
        (!identity.context.imdbId && !nativeSeries) ||
        identity.context.type !== "series" ||
        identity.season === null ||
        identity.season < 1 ||
        identity.episode === null
    ) {
        if (!blockedReason) console.log("[AutoFetch] Skipped: missing or incompatible playback identity.");
        blockedReason = "identity";
        return;
    }

    const { season, episode, videoId } = identity;
    const meta = identity.context;
    const requestKey = JSON.stringify([playbackKey, meta.sessionId, meta.libraryItemId, videoId]);
    if (completedKey === requestKey || inFlight.has(requestKey)) return;
    const previousAttempt = attempts.get(requestKey);
    const now = Date.now();
    if (previousAttempt && (now < previousAttempt.retryAt || previousAttempt.count >= 3)) return;

    const attempt = { retryAt: now + TRIGGER_COOLDOWN_MS, count: (previousAttempt?.count ?? 0) + 1 };
    attempts.set(requestKey, attempt);
    inFlight.add(requestKey);
    blockedReason = null;

    try {
        if (context?.name && context.name !== meta.name) {
            console.log(`[AutoFetch] title-mismatch-recovered: ${meta.libraryItemId} ${videoId}`);
        }

        const extraEpisodes = sharedConfig.extraEpisodes ?? 2;
        if (config.syncDryRun) {
            const targets = Array.from(
                { length: extraEpisodes },
                (_, i) => `S${String(season).padStart(2, "0")}E${String(episode + i + 1).padStart(2, "0")}`,
            );
            console.log(
                `[AutoFetch][dry-run] Would POST /auto-fetch: ${extraEpisodes} episode(s) (${targets.join(", ")})`,
            );
            completedKey = requestKey;
            return;
        }

        const health = await fetch("http://localhost:9632/health", { signal: AbortSignal.timeout(3000) });
        if (!health.ok || activePlaybackKey !== playbackKey) return;
        let legacyContextRevision: string | undefined;
        if (!meta.sessionId) {
            const report = (await health.json().catch(() => null)) as { legacyContextRevision?: unknown } | null;
            if (
                activePlaybackKey !== playbackKey ||
                JSON.stringify(readStremioPlaybackContext(data)) !== JSON.stringify(context)
            ) {
                return;
            }
            if (typeof report?.legacyContextRevision === "string") legacyContextRevision = report.legacyContextRevision;
        }
        const pathHash = meta.pathHash ?? (data.path && createHash("sha256").update(data.path.trim()).digest("hex"));

        const requestBody = {
            imdbId: meta.imdbId,
            name: meta.name ?? "",
            season,
            episode,
            type: meta.type,
            libraryItemId: meta.libraryItemId,
            seriesId: meta.seriesId,
            videoId,
            episodesInSeason: meta.episodesInSeason,
            ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
            ...(legacyContextRevision ? { legacyContextRevision } : {}),
            ...(data.mpvPid && pathHash ? { mpvPid: data.mpvPid, pathHash } : {}),
            extraEpisodes,
            ...(Array.isArray(sharedConfig.providers) ? { providers: sharedConfig.providers } : {}),
        };

        const res = await fetch("http://localhost:9632/auto-fetch", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(requestBody),
            signal: AbortSignal.timeout(30000),
        });

        const result = (await res.json()) as AutoFetchBridgeResponse;
        if (res.ok && result.success) {
            if (result.retryAfterMs && Number.isFinite(result.retryAfterMs)) {
                attempt.retryAt = Math.max(attempt.retryAt, Date.now() + result.retryAfterMs);
            }
            const retryable =
                result.status === "in_progress" ||
                result.status === "no_new_episodes_recently" ||
                result.status === "no_released_episodes";
            if (!retryable && playbackKey === activePlaybackKey) completedKey = requestKey;
            if (result.status === "in_progress") {
                const skippedCount = result.skippedInFlight ?? 0;
                console.log(`[AutoFetch] Auto-fetch already in progress for ${skippedCount} target episode(s).`);
            } else if (result.status === "no_new_episodes_recently") {
                const skippedCount = result.skippedNotFound ?? 0;
                console.log(
                    `[AutoFetch] No new released episodes recently; bridge skipped ${skippedCount} cached missing target(s).`,
                );
            } else if (result.status === "no_released_episodes") {
                if ((result.skippedUnreleased ?? 0) > 0) {
                    console.log(
                        `[DETAIL] target not released, skipping auto-fetch (${result.skippedUnreleased ?? 0} target episode(s))`,
                    );
                    return;
                }
                const missingCount = result.newlyNotFound ?? result.skippedNotFound ?? 0;
                console.log(
                    `[AutoFetch] No released episodes found on enabled providers; cached ${missingCount} missing target(s) for retry later.`,
                );
            } else if ((result.added ?? 0) > 0) {
                console.log(`[AutoFetch] Added ${result.added ?? 0} episode(s) to playlist.`);
            } else {
                console.log(
                    result.message ? `[AutoFetch] ${result.message}` : "[AutoFetch] No new episodes were added.",
                );
            }
        } else {
            console.error(`[AutoFetch] Bridge returned error: ${result.error}`);
        }
    } catch (error) {
        console.error(
            "[AutoFetch] Failed to trigger auto-fetch:",
            error instanceof Error ? error.message : String(error),
        );
    } finally {
        inFlight.delete(requestKey);
    }
}
