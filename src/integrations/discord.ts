/**
 * Discord RPC Module - Handles Discord Rich Presence
 */

import { Client } from "@xhayper/discord-rpc";
import { createEpisodeContext, resolveDisplayTitle } from "../console";
import { config } from "../core/config";
import { ActivityType, Assets } from "../functions/types";
import type { MpvData } from "./mpv";

interface ActivityPayload {
    type: ActivityType.Playing | ActivityType.Watching;
    name?: string;
    details: string;
    state?: string;
    startTimestamp?: number;
    endTimestamp?: number;
    largeImageKey: string;
    largeImageText: string;
    smallImageKey?: string;
    smallImageText?: string;
}

const TIMESTAMP_DRIFT_TOLERANCE_SECONDS = 3;

let client: Client | null = null;
let isConnected = false;
let lastSentActivity: ActivityPayload | null = null;
let lastStatusLog = ""; // Avoid duplicate status logs
const loggedInternalTitles = new Set<string>(); // One-shot log per unique internal title

function timestampsDrifted(previous: number | undefined, next: number | undefined): boolean {
    if (previous === undefined && next === undefined) return false;
    if (previous === undefined || next === undefined) return true;
    return Math.abs(previous - next) >= TIMESTAMP_DRIFT_TOLERANCE_SECONDS;
}

function hasActivityChanged(previous: ActivityPayload | null, next: ActivityPayload): boolean {
    if (!previous) return true;

    return (
        previous.type !== next.type ||
        previous.name !== next.name ||
        previous.details !== next.details ||
        previous.state !== next.state ||
        previous.largeImageKey !== next.largeImageKey ||
        previous.largeImageText !== next.largeImageText ||
        previous.smallImageKey !== next.smallImageKey ||
        previous.smallImageText !== next.smallImageText ||
        timestampsDrifted(previous.startTimestamp, next.startTimestamp) ||
        timestampsDrifted(previous.endTimestamp, next.endTimestamp)
    );
}

/**
 * Send activity to Discord only when fields or playback position actually changed.
 * Resending SET_ACTIVITY every second triggers Discord's external-asset rate limits
 * and causes cover/small icons to flicker back to the application fallback icon.
 */
async function sendActivity(payload: ActivityPayload): Promise<void> {
    if (!client?.user) return;
    if (!hasActivityChanged(lastSentActivity, payload)) return;

    try {
        await client.user.setActivity(payload);
        lastSentActivity = payload;
    } catch (e) {
        console.error("[Discord] Error setting activity:", e);
    }
}

/**
 * Returns true when a title looks like an internal Stremio page or a raw URL.
 * Such titles should not be displayed in Discord presence or terminal status logs.
 */
export function isInternalNavigationTitle(title: string): boolean {
    if (typeof title !== "string") return true;
    const normalized = title.trim().toLowerCase();
    if (normalized.length === 0) return true;
    return (
        normalized.includes("settings?") ||
        normalized.includes("integration-settings") ||
        normalized.startsWith("http://") ||
        normalized.startsWith("https://") ||
        normalized.startsWith("/")
    );
}

/**
 * Initialize and connect to Discord
 */
export async function connect(): Promise<boolean> {
    if (isConnected && client) {
        return true;
    }

    try {
        client = new Client({ clientId: config.clientId });

        client.on("ready", () => {
            console.log("[Discord] Connected as", client?.user?.username);
            isConnected = true;
            lastSentActivity = null;
        });

        client.on("disconnected", () => {
            console.log("[Discord] Disconnected");
            isConnected = false;
            lastSentActivity = null;
        });

        await client.login();

        // Wait a bit for connection
        await new Promise((resolve) => setTimeout(resolve, 500));

        return isConnected;
    } catch (e) {
        console.error("[Discord] Connection error:", e);
        isConnected = false;
        return false;
    }
}

/**
 * Disconnect from Discord
 */
export async function disconnect(): Promise<void> {
    if (!client) return;
    if (isConnected) {
        // Clear activity first so it does not race with the connection close
        try {
            await client.user?.clearActivity();
            console.log("[Discord] Activity cleared");
        } catch (_e) {
            console.debug?.("[Discord] Skipped activity clear: connection already closed.");
        }
    }
    try {
        await client.destroy();
    } catch (_e) {
        // Ignore errors on disconnect
    }
    client = null;
    isConnected = false;
    lastSentActivity = null;
    console.log("[Discord] Disconnected");
}

/**
 * Check connection status
 */
export function getConnectionStatus(): boolean {
    return isConnected;
}

/**
 * Clear the Discord activity
 */
export async function clearActivity(): Promise<void> {
    lastSentActivity = null;
    if (!client || !isConnected) return;

    try {
        await client.user?.clearActivity();
    } catch (e) {
        console.error("[Discord] Error clearing activity:", e);
    }
}

/**
 * Log status to terminal (avoids duplicates, ignores pause state changes)
 */
export function logStatus(data: MpvData, options: { privacyMode?: boolean } = {}): void {
    const title = data.series_title !== "N/A" ? data.series_title : data.media_title;

    // Don't log if title is invalid (just numbers, too short, or N/A)
    if (title === "N/A" || /^[\d.\-_\s]+$/.test(title) || title.length < 2) {
        return;
    }

    // Don't log internal Stremio navigation titles (settings pages, raw URLs, etc.)
    if (isInternalNavigationTitle(title)) {
        if (!loggedInternalTitles.has(title)) {
            console.log(`[Status] Ignored non-media title: ${title}`);
            loggedInternalTitles.add(title);
        }
        console.debug?.(`[Status][debug] Ignored internal navigation title: ${title}`);
        return;
    }

    // Clean title (remove "- Season X" suffix)
    const cleanTitle = title.replace(/\s*[-–]\s*Season\s*\d+$/i, "").trim();

    // Use adjusted episode for display when overflow is resolved
    const displayEpisode = data.adjusted_episode ?? data.episode;

    // Create episode context for override resolution
    // Pass resolved S/E as the main id and parsed S/E as the anchor
    const episodeContext = createEpisodeContext(
        data.filename,
        data.series_title,
        data.season,
        displayEpisode,
        data.season,
        data.episode,
    );

    // Resolve episode title with potential manual override
    const { title: episodeTitle, isOverride } = resolveDisplayTitle(data.episode_title || "", episodeContext);

    let statusLog = `Watching "${cleanTitle}`;
    if (data.season !== null && displayEpisode !== null) {
        statusLog += ` S${String(data.season).padStart(2, "0")}E${String(displayEpisode).padStart(2, "0")}`;
    }
    if (episodeTitle) {
        statusLog += ` - ${episodeTitle}`;
        if (isOverride) {
            statusLog += " [Manual]";
        }
    }
    statusLog += `"`;
    if (options.privacyMode) statusLog += " (Privacy Mode)";

    // Only log when content changes (ignore pause state changes)
    if (statusLog !== lastStatusLog) {
        console.log(`[Status] ${statusLog}`);
        lastStatusLog = statusLog;
    }
}

export interface ActivityContentOptions {
    showTitleAsPresence: boolean;
    showCover: boolean;
    mpvIcon: string;
}

export interface ActivityContent {
    name: string | undefined;
    details: string;
    state: string | undefined;
    largeImageKey: string;
    largeImageText: string;
}

/**
 * Text and image of the status for a playing file (everything except timestamps and the
 * play/pause icon). Pure: it reads only `data` and `options`.
 */
export function buildActivityContent(data: MpvData, options: ActivityContentOptions): ActivityContent {
    const isPaused = data.pause;
    const fullTitle = data.series_title !== "N/A" ? data.series_title : data.media_title;

    // Clean title (remove "- Season X" suffix for activity name)
    const cleanTitle = fullTitle.replace(/\s*[-–]\s*Season\s*\d+$/i, "").trim();

    // Use adjusted episode for display when overflow is resolved
    const displayEpisode = data.adjusted_episode ?? data.episode;

    // Create episode context and resolve any manual override
    // Pass resolved S/E as the main id and parsed S/E as the anchor
    const episodeContext = createEpisodeContext(
        data.filename,
        data.series_title,
        data.season,
        displayEpisode,
        data.season,
        data.episode,
    );
    const { title: resolvedEpisodeTitle } = resolveDisplayTitle(data.episode_title || "", episodeContext);

    // Build state string
    let state = "";
    let details = fullTitle; // Default: show full title in details

    const isMovie = data.media_kind === "movie";
    const movieYear = isMovie && typeof data.year === "number" ? data.year : null;

    if (isMovie && options.showTitleAsPresence) {
        // The title is already the activity name; a movie has no episode to show
        details = movieYear ? `Movie (${movieYear})` : "Movie";
        state = "on MPV";
    } else if (isMovie && movieYear) {
        // Title in details, release year in state
        state = String(movieYear);
    } else if (options.showTitleAsPresence) {
        // When showTitleAsPresence is active, avoid duplicating title (it's already in activity name)
        if (data.season !== null && displayEpisode !== null) {
            // SxEx format
            details = resolvedEpisodeTitle || `Episode ${displayEpisode}`;
            state = "on MPV";
        } else if (displayEpisode !== null) {
            // Episode only (no season)
            details = resolvedEpisodeTitle
                ? `Episode ${displayEpisode} - ${resolvedEpisodeTitle}`
                : `Episode ${displayEpisode}`;
            state = "on MPV";
        } else if (resolvedEpisodeTitle) {
            details = resolvedEpisodeTitle;
            state = "on MPV";
        } else {
            details = "on MPV";
            state = "";
        }
    } else if (data.season !== null && displayEpisode !== null) {
        // Discord already shows badge with season/episode, so just show title
        state = resolvedEpisodeTitle || "";
    } else if (displayEpisode !== null) {
        // Episode only (no season) - show episode info in state
        if (resolvedEpisodeTitle) {
            state = `Episode ${displayEpisode} - ${resolvedEpisodeTitle}`;
        } else {
            state = `Episode ${displayEpisode}`;
        }
    } else if (resolvedEpisodeTitle) {
        // Only have episode title (no episode number) - show title as state
        state = resolvedEpisodeTitle;
    } else if (data.artist !== "N/A") {
        state = `by ${data.artist}`;
    } else {
        state = isPaused ? "Paused" : `Playing - ${data.percent_pos.toFixed(1)}%`;
    }

    // Determine image
    const largeImage = options.showCover && data.cover_image ? data.cover_image : options.mpvIcon;

    // Format large image text for Season/Episode badge
    let largeText = "MPV Media Player";
    if (options.showCover && data.cover_image && data.season !== null && displayEpisode !== null) {
        largeText = `Season ${data.season}, Episode ${displayEpisode}`;
    } else if (isMovie && options.showCover && data.cover_image) {
        largeText = movieYear ? `${fullTitle} (${movieYear})` : fullTitle;
    }

    // Activity name - use clean title or "MPV" based on setting
    const activityName = options.showTitleAsPresence ? cleanTitle : undefined;

    return {
        name: activityName,
        details,
        state: state || undefined,
        largeImageKey: largeImage,
        largeImageText: largeText,
    };
}

/**
 * Update Discord Rich Presence with MPV data
 */
export async function setActivity(data: MpvData): Promise<void> {
    if (!client || !isConnected) {
        const connected = await connect();
        if (!connected) return;
    }

    // Privacy Mode
    if (config.settings.privacyMode) {
        await sendActivity({
            type: ActivityType.Playing,
            details: "Watching something",
            largeImageKey: config.mpvIcon,
            largeImageText: "MPV Media Player",
        });
        logStatus(data, { privacyMode: true });
        return;
    }

    // Check for idle state
    if (data.media_title === "N/A" || data.filename === "N/A" || !data.filename) {
        if (config.settings.hideIdling) {
            await clearActivity();
            return;
        }

        await sendActivity({
            type: ActivityType.Playing,
            details: "Idling...",
            state: "No media playing",
            largeImageKey: config.mpvIcon,
            largeImageText: "MPV Media Player",
        });
        return;
    }

    const isPaused = data.pause;
    const fullTitle = data.series_title !== "N/A" ? data.series_title : data.media_title;

    // Check if title is invalid (just numbers, too short, etc.)
    // Treat as idle to avoid showing meaningless titles like "0"
    const isInvalidTitle = fullTitle === "N/A" || /^[\d.\-_\s]+$/.test(fullTitle) || fullTitle.length < 2;
    if (isInvalidTitle) {
        if (config.settings.hideIdling) {
            await clearActivity();
            return;
        }
        await sendActivity({
            type: ActivityType.Playing,
            details: "Watching something...",
            state: "Unknown media",
            largeImageKey: config.mpvIcon,
            largeImageText: "MPV Media Player",
        });
        return;
    }

    // Filter out internal Stremio navigation pages
    if (isInternalNavigationTitle(fullTitle)) {
        if (config.settings.hideIdling) {
            await clearActivity();
            return;
        }
        await sendActivity({
            type: ActivityType.Playing,
            details: "Watching something...",
            state: "Unknown media",
            largeImageKey: config.mpvIcon,
            largeImageText: "MPV Media Player",
        });
        return;
    }

    const content = buildActivityContent(data, {
        showTitleAsPresence: config.settings.showTitleAsPresence,
        showCover: config.settings.showCover,
        mpvIcon: config.mpvIcon,
    });

    // Calculate timestamps for progress bar
    const now = Date.now();
    const startTimestamp = isPaused ? undefined : Math.floor((now - data.time_pos * 1000) / 1000);
    const endTimestamp = isPaused ? undefined : Math.floor((now + (data.duration - data.time_pos) * 1000) / 1000);

    await sendActivity({
        type: ActivityType.Watching,
        name: content.name,
        details: content.details,
        state: content.state,
        startTimestamp,
        endTimestamp,
        largeImageKey: content.largeImageKey,
        largeImageText: content.largeImageText,
        smallImageKey: isPaused ? Assets.Pause : Assets.Play,
        smallImageText: isPaused ? "Paused" : "Watching",
    });
    logStatus(data);
}
