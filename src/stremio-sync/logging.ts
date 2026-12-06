import { config } from "../core/config";

export function formatStremioSkipReason(reason: string): string {
    if (reason === "missing-auth") {
        return "active Stremio authentication is unavailable; reopen the item using the current userscript.";
    }
    if (reason === "unscoped-profile" || reason === "profile-credential-mismatch" || reason === "account-changed") {
        return "the playback profile could not be verified; reopen the item from the active Stremio profile.";
    }

    if (reason === "missing-or-invalid-context") {
        return "playback context not found, stale, or invalid; open the stream through the Stremio bridge again.";
    }

    if (reason === "invalid-playback-progress") {
        return "MPV did not report valid time/duration yet.";
    }

    if (reason === "progress-too-low") {
        return "playback is still near the start; waiting for at least 5 seconds and 1% before writing Continue Watching so a 0% offset is not saved.";
    }

    if (reason === "playback-context-mismatch") {
        return "current MPV title/season/episode does not match saved .config/.stremio-mpv-config.json context.";
    }

    if (reason === "missing-video-id") {
        return "saved context has no safe video_id for Continue Watching.";
    }

    if (reason === "progress-interval") {
        return `waiting for progress interval (${config.stremio.progressIntervalMs}ms)`;
    }

    if (reason === "library-item-not-found") {
        return "Stremio returned no library item and this playback is not eligible for library creation.";
    }

    if (reason === "library-creation-metadata-unavailable") {
        return "the catalog did not confirm the item's metadata and selected video for library creation.";
    }

    if (reason === "library-item-manually-removed") {
        return "the item was removed from the Stremio library.";
    }

    return reason;
}

export function logStremioSkipDetail(reason: string): void {
    if (!config.debug) {
        return;
    }

    console.debug?.(`[Stremio][debug] Skip detail: ${formatStremioSkipReason(reason)}`);
}
