import type { LibraryItem } from "./api";
import { alignWatched } from "./bitset";
import type { StremioPlaybackContext } from "./context";

type RemoteProgress = {
    videoId: string | null;
    offsetMs: number;
    durationMs: number;
};

type WatchedHistory = {
    raw: string | null;
    videoIds: string[];
    encodedVideoIds: string[];
    watchedVideoIds: Set<string>;
};

type HistorySnapshot = {
    observedAt: number;
    version: number | null;
    progress: RemoteProgress | null;
    watched: WatchedHistory | null;
    source: "remote" | "confirmed-write";
};

function readProgress(item: LibraryItem): RemoteProgress | null {
    const state = item.state;
    if (!state) return null;
    const { video_id: videoId = null, timeOffset: offsetMs = 0, duration: durationMs = 0 } = state;
    if (
        (videoId !== null && typeof videoId !== "string") ||
        typeof offsetMs !== "number" ||
        !Number.isSafeInteger(offsetMs) ||
        offsetMs < 0 ||
        typeof durationMs !== "number" ||
        !Number.isSafeInteger(durationMs) ||
        durationMs < 0
    )
        return null;
    return { videoId, offsetMs, durationMs };
}

function sameProgress(left: RemoteProgress | null, right: RemoteProgress | null): boolean {
    return (
        left?.videoId === right?.videoId && left?.offsetMs === right?.offsetMs && left?.durationMs === right?.durationMs
    );
}

function readWatched(
    item: LibraryItem,
    videoIds: string[] | null,
    previous: WatchedHistory | null,
): WatchedHistory | null {
    if (!item.state || !videoIds?.length || new Set(videoIds).size !== videoIds.length) return null;
    const raw = item.state.watched ?? null;
    if (raw !== null && typeof raw !== "string") return null;
    const previousVideoIds = previous?.raw === raw ? previous.encodedVideoIds : undefined;
    try {
        const flags = raw ? alignWatched(raw, videoIds, previousVideoIds) : [];
        return {
            raw,
            videoIds,
            encodedVideoIds: previousVideoIds ?? videoIds,
            watchedVideoIds: new Set(videoIds.filter((_, index) => flags[index])),
        };
    } catch {
        return null;
    }
}

function readVersion(item: LibraryItem | null): number | null {
    const version = item?._mtime ? Date.parse(item._mtime) : NaN;
    return Number.isFinite(version) ? version : null;
}

export class StremioSessionHistory {
    private latest: HistorySnapshot | undefined;
    private knownWatched: WatchedHistory | null = null;
    private pendingWrite: LibraryItem | undefined;
    private readonly unmarked = new Set<string>();
    private readonly observedVideos = new Set<string>();
    private readonly watchedProbes = new Map<string, number>();
    private readonly nextReadByVideo = new Map<string, number>();
    private hadItem = false;
    private progressConflict = false;

    hasObservedVideo(videoId: string): boolean {
        return this.observedVideos.has(videoId);
    }

    observe(item: LibraryItem | null, videoId: string, videoIds: string[] | null): HistorySnapshot["source"] | null {
        const version = readVersion(item);
        if (item && this.latest?.version != null && (version === null || version < this.latest.version)) return null;
        this.observedVideos.add(videoId);
        const pending = this.pendingWrite;
        this.pendingWrite = undefined;
        const ownWrite =
            !!item &&
            !!pending &&
            item._mtime === pending._mtime &&
            item.removed === pending.removed &&
            item.temp === pending.temp &&
            sameProgress(readProgress(item), readProgress(pending)) &&
            item.state?.lastWatched === pending.state?.lastWatched &&
            item.state?.watched === pending.state?.watched;
        const source = ownWrite ? "confirmed-write" : "remote";
        this.update(item, videoIds, source);
        return source;
    }

    private update(item: LibraryItem | null, videoIds: string[] | null, source: HistorySnapshot["source"]): void {
        const progress = item ? readProgress(item) : null;
        const watched = item ? readWatched(item, videoIds, this.knownWatched) : null;
        if (source === "remote" && this.latest && !sameProgress(this.latest.progress, progress)) {
            this.progressConflict = true;
        }
        if (item) this.hadItem = true;
        if (watched) {
            if (source === "remote" && this.knownWatched) {
                for (const id of watched.videoIds) {
                    if (this.knownWatched.watchedVideoIds.has(id) && !watched.watchedVideoIds.has(id)) {
                        this.unmarked.add(id);
                    }
                }
            }
            this.knownWatched = watched;
        }
        this.latest = { observedAt: Date.now(), version: readVersion(item), progress, watched, source };
    }

    describe(): Record<string, unknown> {
        return {
            observedAt: this.latest?.observedAt,
            version: this.latest?.version,
            source: this.latest?.source,
            watchedCount: this.latest?.watched?.watchedVideoIds.size,
            remoteProgressChanged: this.progressConflict,
        };
    }

    canCreate(): boolean {
        return !this.hadItem;
    }

    canWriteProgress(): boolean {
        return !this.progressConflict && this.latest?.progress != null;
    }

    canMarkWatched(videoId: string): boolean {
        return this.latest?.watched?.videoIds.includes(videoId) === true && !this.unmarked.has(videoId);
    }

    watchedCatalog(): string[] | undefined {
        return this.latest?.watched?.encodedVideoIds;
    }

    canRead(videoId: string, now: number): boolean {
        return (this.nextReadByVideo.get(videoId) ?? 0) <= now;
    }

    deferRead(videoId: string, nextReadAt: number): void {
        this.nextReadByVideo.set(videoId, nextReadAt);
    }

    shouldProbeWatched(videoId: string, now: number, interval: number): boolean {
        if (this.unmarked.has(videoId) || now - (this.watchedProbes.get(videoId) ?? -Infinity) < interval) return false;
        this.watchedProbes.set(videoId, now);
        return true;
    }

    beginWrite(item: LibraryItem): void {
        this.pendingWrite = item;
    }

    confirmWrite(item: LibraryItem, videoIds: string[] | null): void {
        this.pendingWrite = undefined;
        this.update(item, videoIds, "confirmed-write");
    }
}

const MAX_HISTORY_SESSIONS = 16;
const histories = new Map<string, StremioSessionHistory>();

export function getSessionHistory(context: StremioPlaybackContext): StremioSessionHistory {
    const key = JSON.stringify([
        context.profileScope,
        context.authGeneration,
        context.sessionId,
        context.libraryItemId,
    ]);
    const previous = histories.get(key);
    if (previous) return previous;
    if (histories.size === MAX_HISTORY_SESSIONS) {
        const oldest = histories.keys().next().value;
        if (oldest !== undefined) histories.delete(oldest);
    }
    const history = new StremioSessionHistory();
    histories.set(key, history);
    return history;
}

export function clearStremioHistory(): void {
    histories.clear();
}
