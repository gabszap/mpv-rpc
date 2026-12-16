import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { diagnosticMetadata, diagnosticSessionId } from "../../stremio-mpv-bridge/shared/stremio-protocol";
import { config, type StremioLibraryCreation } from "../core/config";
import type { MpvData } from "../integrations/mpv";
import {
    getAuthenticatedStremioProfileId,
    getLibraryItem,
    getLibraryItemForCreation,
    type LibraryItem,
    type LibraryItemState,
    nowTimestamp,
    putLibraryItem,
} from "./api";
import { getStremioAuth, type StremioTokens } from "./auth";
import { alignWatched, markEpisodeWatched } from "./bitset";
import { readStremioPlaybackContext, type StremioPlaybackContext } from "./context";
import { clearStremioHistory, getSessionHistory, type StremioSessionHistory } from "./history";
import {
    type CanonicalStremioIdentity,
    type EpisodePosition,
    getCanonicalEpisodePosition,
    getCanonicalStremioIdentity,
    resetPlaybackContextMismatchLogStateForTests,
} from "./identity";
import { createInitialLibraryItem, isLibraryCreationTarget } from "./library-creation";
import { fetchCinemetaLibraryPreview, fetchVideoIds } from "./meta";
import { getStremioPlaybackSettings } from "./settings";

const SYNC_LOG_PATH = path.join(process.cwd(), ".anime_cache", "stremio_sync_log.txt");
const RESUME_LIBRARY_TIMEOUT_MS = 3_000;
const RESUME_CATALOG_TIMEOUT_MS = 5_000;

export function appendSyncLog(entry: Record<string, unknown>): void {
    if (!config.debug) {
        return;
    }
    try {
        const dir = path.dirname(SYNC_LOG_PATH);
        fs.mkdirSync(dir, { recursive: true });
        const timestamp = nowTimestamp();
        const block = `--- ${timestamp} ---\n${JSON.stringify({ ...entry, timestamp }, null, 2)}\n`;
        fs.appendFileSync(SYNC_LOG_PATH, block, "utf-8");
    } catch {
        // Best effort only — logging should never crash the app
    }
}

export type StremioSyncResult =
    | { status: "skipped"; reason: string; silent?: boolean }
    | { status: "synced"; libraryItemId: string; progressPreserved?: true }
    | { status: "error"; reason: string; retryAfterMs?: number; authRejected?: boolean };

export type StremioPlaybackSnapshot = {
    data: MpvData;
    context: StremioPlaybackContext | null;
    authKey: string | null;
    capturedAt: number;
    authSavedAt?: string;
};

type SyncOptions = {
    snapshot?: StremioPlaybackSnapshot;
    flush?: boolean;
    isCurrent?: () => boolean;
    checkPlayback?: () => Promise<boolean>;
    isPlaybackUnchanged?: () => boolean;
    preserveHigherProgress?: boolean;
    restartFrom?: StremioResumePoint;
    signal?: AbortSignal;
};

export type StremioResumePoint = { seconds: number; mtime?: string };

const lastProgressSyncByLibraryItem = new Map<string, number>();
const lastSyncedProgressByPlaybackIdentity = new Map<string, string>();
const lastProgressIntervalSkipByPlaybackIdentity = new Map<string, string>();
const watchedMarkByLibraryVideoId = new Set<string>();
const loggedWatchedErrors = new Set<string>();
const dryRunContinueWatchingMilestonesByIdentity = new Map<string, Set<number>>();
const dryRunCreationTargets = new Set<string>();
const confirmedMtimeByItem = new Map<string, string | undefined>();
const confirmedCatalogByItem = new Map<string, { watched: string; videoIds: string[] }>();
let verifiedCredential: { key: string; matches: boolean } | null = null;
const MIN_CONTINUE_WATCHING_PERCENT = 1;
const MIN_CONTINUE_WATCHING_SECONDS = 5;
const DRY_RUN_PROGRESS_MILESTONES = [25, 50, 75, 80, 90, 100] as const;

function shouldSyncProgress(videoKey: string, nowMs: number): boolean {
    const lastSyncMs = lastProgressSyncByLibraryItem.get(videoKey);
    if (lastSyncMs !== undefined && nowMs - lastSyncMs < config.stremio.progressIntervalMs) {
        return false;
    }

    return true;
}

type WatchedMarkResult = {
    changed: boolean;
    item: LibraryItem;
    alreadyWatched?: boolean;
};

function canMarkWatched(
    context: StremioPlaybackContext,
    season: number | null,
    episode: number | null,
    videoId: string,
    videoIds: string[] | null,
    percentPos: number,
    syncThreshold: number,
): videoIds is string[] {
    return (
        context.type === "series" &&
        season !== null &&
        episode !== null &&
        videoId.length > 0 &&
        videoIds !== null &&
        videoIds.length > 0 &&
        percentPos >= syncThreshold
    );
}

function getWatchedMarkKey(context: StremioPlaybackContext, videoId: string): string {
    return JSON.stringify([profileItemKey(context), context.sessionId, videoId]);
}

function confirmWatched(
    key: string,
    marked: WatchedMarkResult,
    context: StremioPlaybackContext,
    videoId: string,
    videoIds: string[] | null,
): void {
    if (!marked.changed && !marked.alreadyWatched) return;
    watchedMarkByLibraryVideoId.add(key);
    if (!marked.changed) return;
    const watched = marked.item.state?.watched;
    if (typeof watched === "string" && videoIds) {
        confirmedCatalogByItem.set(profileItemKey(context), { watched, videoIds });
    }
    console.log(
        `[Stremio] Marked as watched: ${context.name || context.libraryItemId} (${context.libraryItemId}, ${videoId})`,
    );
    appendSyncLog({ step: "watched-confirmed", libraryItemId: context.libraryItemId, videoId });
}

function cloneLibraryItemWithWatchedMark(
    item: LibraryItem,
    context: StremioPlaybackContext,
    season: number | null,
    episode: number | null,
    videoId: string,
    videoIds: string[] | null,
    now: Date,
    syncThreshold: number,
    percentPos: number,
    previousVideoIds?: string[],
): WatchedMarkResult {
    if (!canMarkWatched(context, season, episode, videoId, videoIds, percentPos, syncThreshold)) {
        return { changed: false, item };
    }

    const existingState =
        typeof item.state === "object" && item.state !== null && !Array.isArray(item.state) ? item.state : {};

    try {
        const existingWatched = existingState.watched;
        const hasExistingWatched = typeof existingWatched === "string" && existingWatched.length > 0;

        const knownCatalog = confirmedCatalogByItem.get(profileItemKey(context));

        const result = markEpisodeWatched(
            hasExistingWatched ? existingWatched : null,
            videoIds.length,
            videoId,
            videoIds,
            previousVideoIds ?? (knownCatalog?.watched === existingWatched ? knownCatalog?.videoIds : undefined),
        );
        if (!result.changed) {
            return { changed: false, item, alreadyWatched: true };
        }

        const nextState: LibraryItemState = {
            ...existingState,
            watched: result.watched,
        };
        if (typeof existingState.flagged_watched === "number") {
            nextState.flagged_watched = 1;
        }
        if (typeof existingState.times_watched === "number") {
            nextState.times_watched = existingState.times_watched + 1;
        }
        if (
            typeof existingState.flaggedWatched === "number" &&
            (!existingState.video_id || existingState.video_id === videoId)
        ) {
            nextState.flaggedWatched = 1;
        }
        if (typeof existingState.timesWatched === "number") {
            nextState.timesWatched = Math.min(existingState.timesWatched + 1, 0xffffffff);
        }

        return {
            changed: true,
            item: {
                ...item,
                _mtime: now.toISOString(),
                state: nextState,
            },
        };
    } catch (error) {
        const reason = error instanceof Error ? error.message : "unknown";
        appendSyncLog({
            step: "watched-error",
            reason,
            timestamp: nowTimestamp(),
        });
        const errorKey = JSON.stringify([profileItemKey(context), context.sessionId, videoId, reason]);
        if (!loggedWatchedErrors.has(errorKey)) {
            loggedWatchedErrors.add(errorKey);
            console.warn(`[Stremio] Could not mark ${videoId} as watched for ${context.libraryItemId}: ${reason}`);
        }
        return { changed: false, item };
    }
}

function cloneLibraryItemWithProgress(
    item: LibraryItem,
    data: MpvData,
    context: StremioPlaybackContext,
    season: number | null,
    episode: number | null,
    videoId: string,
    videoIds: string[] | null,
    now: Date,
    syncThreshold: number,
    previousVideoIds?: string[],
): WatchedMarkResult {
    const existingState =
        typeof item.state === "object" && item.state !== null && !Array.isArray(item.state) ? item.state : {};

    const nextState: LibraryItemState = {
        ...existingState,
        timeOffset: Math.max(0, Math.floor(data.time_pos * 1000)),
        duration: Math.max(0, Math.floor(data.duration * 1000)),
        video_id: videoId,
        lastWatched: now.toISOString(),
    };

    if (context.type === "series" && season !== null && episode !== null) {
        nextState.season = season;
        nextState.episode = episode;
    }

    const itemWithProgress: LibraryItem = {
        ...item,
        _mtime: now.toISOString(),
        state: nextState,
    };

    return cloneLibraryItemWithWatchedMark(
        itemWithProgress,
        context,
        season,
        episode,
        videoId,
        videoIds,
        now,
        syncThreshold,
        data.percent_pos,
        previousVideoIds,
    );
}

function hasValidPlaybackProgress(data: MpvData): boolean {
    return (
        Number.isFinite(data.time_pos) &&
        data.time_pos >= 0 &&
        Number.isFinite(data.duration) &&
        data.duration > 0 &&
        Number.isFinite(data.percent_pos) &&
        data.percent_pos >= 0
    );
}

function hasUsefulContinueWatchingProgress(data: MpvData): boolean {
    return data.time_pos >= MIN_CONTINUE_WATCHING_SECONDS && data.percent_pos >= MIN_CONTINUE_WATCHING_PERCENT;
}

function getUsefulDryRunTitle(data: MpvData, canonicalIdentity: CanonicalStremioIdentity | null): string | null {
    const title = canonicalIdentity?.context.name || data.series_title;
    const normalizedTitle = title.trim().toLowerCase();

    if (!normalizedTitle || normalizedTitle === "n/a" || normalizedTitle === "unknown") {
        return null;
    }

    return title;
}

function normalizeDryRunIdentityTitle(title: string): string {
    return title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .replace(/\s+/g, " ");
}

function getDryRunContinueWatchingIdentityKey(title: string, position: EpisodePosition): string {
    return `${normalizeDryRunIdentityTitle(title)}|S${position.season}|E${position.episode}`;
}

function getBoundedDryRunPercent(roundedPercent: number): number {
    if (!Number.isFinite(roundedPercent)) {
        return roundedPercent;
    }

    return Math.min(100, Math.max(0, roundedPercent));
}

function getContextValueFingerprint(value: string | number | null | undefined): string {
    if (value === null || value === undefined || value === "") {
        return "-";
    }

    return String(value);
}

function getSyncedPlaybackIdentityKey(identity: CanonicalStremioIdentity, data: MpvData): string {
    const { context } = identity;

    return [
        getContextValueFingerprint(data.filename),
        getContextValueFingerprint(context.libraryItemId),
        getContextValueFingerprint(context.seriesId),
        getContextValueFingerprint(context.imdbId),
        getContextValueFingerprint(context.type),
        getContextValueFingerprint(context.name),
        getContextValueFingerprint(context.season),
        getContextValueFingerprint(context.episode),
        getContextValueFingerprint(context.savedAtMs),
        getContextValueFingerprint(identity.season),
        getContextValueFingerprint(identity.episode),
        getContextValueFingerprint(identity.videoId),
    ].join("|");
}

function getSyncedProgressKey(data: MpvData): string {
    const timeOffsetMs = Math.max(0, Math.floor(data.time_pos * 1000));
    const durationMs = Math.max(0, Math.floor(data.duration * 1000));
    const roundedPercent = Math.round(data.percent_pos);

    return `${timeOffsetMs}:${durationMs}:${roundedPercent}`;
}

function hasAlreadySyncedProgress(playbackIdentityKey: string, progressKey: string): boolean {
    return lastSyncedProgressByPlaybackIdentity.get(playbackIdentityKey) === progressKey;
}

function rememberSyncedProgress(playbackIdentityKey: string, progressKey: string): void {
    lastSyncedProgressByPlaybackIdentity.set(playbackIdentityKey, progressKey);
    lastProgressIntervalSkipByPlaybackIdentity.delete(playbackIdentityKey);
}

function hasAlreadySkippedProgressInterval(playbackIdentityKey: string, progressKey: string): boolean {
    return lastProgressIntervalSkipByPlaybackIdentity.get(playbackIdentityKey) === progressKey;
}

function rememberProgressIntervalSkip(playbackIdentityKey: string, progressKey: string): void {
    lastProgressIntervalSkipByPlaybackIdentity.set(playbackIdentityKey, progressKey);
}

function getReachedDryRunMilestone(roundedPercent: number): number | null {
    const boundedPercent = getBoundedDryRunPercent(roundedPercent);
    if (!Number.isFinite(boundedPercent)) {
        return null;
    }

    for (let i = DRY_RUN_PROGRESS_MILESTONES.length - 1; i >= 0; i -= 1) {
        const milestone = DRY_RUN_PROGRESS_MILESTONES[i];
        if (milestone === undefined) {
            continue;
        }

        if (boundedPercent >= milestone) {
            return milestone;
        }
    }

    return null;
}

function getReachedDryRunMilestones(roundedPercent: number): number[] {
    const boundedPercent = getBoundedDryRunPercent(roundedPercent);
    if (!Number.isFinite(boundedPercent)) {
        return [];
    }

    return DRY_RUN_PROGRESS_MILESTONES.filter((milestone) => boundedPercent >= milestone);
}

async function tryMarkWatchedWithoutProgressWrite(
    authoritativeContext: StremioPlaybackContext,
    season: number | null,
    episode: number | null,
    videoId: string,
    data: MpvData,
    authKey: string,
    now: Date,
    options: SyncOptions,
    history: StremioSessionHistory | undefined,
): Promise<StremioSyncResult | null> {
    if (
        authoritativeContext.type !== "series" ||
        season === null ||
        episode === null ||
        data.percent_pos < config.stremio.syncThreshold
    ) {
        return null;
    }

    const signal = options.signal ? ([options.signal] as const) : [];
    const videoIds = await readWatchedVideoIds(authoritativeContext, options.signal);
    if (!videoIds || videoIds.length === 0) {
        return null;
    }
    if (history && (await options.checkPlayback?.()) === false) return null;
    if (!matchesBoundProfile(getStremioAuth(), authKey, authoritativeContext)) return null;
    const libraryItem = await getLibraryItem(authoritativeContext.libraryItemId, authKey, ...signal);
    appendSyncLog({
        step: "watched-library-item-fetch",
        found: libraryItem !== null,
        libraryItemId: authoritativeContext.libraryItemId,
    });
    if (!libraryItem || libraryItem._id !== authoritativeContext.libraryItemId) {
        return null;
    }
    const { libraryCreation: policy } = getStremioPlaybackSettings(authoritativeContext);
    if ((history || (policy && policy !== "off")) && isManuallyRemoved(libraryItem)) return null;
    if (history) {
        if (!isHistoryReadCurrent(options, authKey, authoritativeContext)) return null;
        if (!observeLibraryHistory(history, authoritativeContext, libraryItem, videoId, videoIds)) return null;
        if (!history.canMarkWatched(videoId)) return null;
    }

    const marked = cloneLibraryItemWithWatchedMark(
        libraryItem,
        authoritativeContext,
        season,
        episode,
        videoId,
        videoIds,
        now,
        config.stremio.syncThreshold,
        data.percent_pos,
        history?.watchedCatalog(),
    );
    if (marked.changed) {
        if (!history && (await options.checkPlayback?.()) === false) return null;
        if (!isWriteCurrent(options, authKey, authoritativeContext, libraryItem)) return null;
        if (history && (!config.stremio.history || options.isPlaybackUnchanged?.() === false)) return null;
        history?.beginWrite(marked.item);
        await putLibraryItem(marked.item, authKey, ...signal);
        history?.confirmWrite(marked.item, videoIds);
        rememberConfirmedMtime(authoritativeContext, marked.item);
    }
    confirmWatched(getWatchedMarkKey(authoritativeContext, videoId), marked, authoritativeContext, videoId, videoIds);
    if (!marked.changed) return null;
    appendSyncLog({
        step: "watched-put",
        result: "success",
        libraryItemId: authoritativeContext.libraryItemId,
    });

    return { status: "synced", libraryItemId: authoritativeContext.libraryItemId };
}

async function readWatchedVideoIds(context: StremioPlaybackContext, signal?: AbortSignal): Promise<string[] | null> {
    if (context.catalogVideoIds) return context.catalogVideoIds;
    if (context.imdbId && context.libraryItemId === context.imdbId) {
        return signal ? fetchVideoIds(context.imdbId, signal) : fetchVideoIds(context.imdbId);
    }
    return null;
}

function isHistoryReadCurrent(options: SyncOptions, authKey: string, context: StremioPlaybackContext): boolean {
    return (
        config.stremio.history && options.isPlaybackUnchanged?.() !== false && isWriteCurrent(options, authKey, context)
    );
}

function observeLibraryHistory(
    history: StremioSessionHistory,
    context: StremioPlaybackContext,
    item: LibraryItem | null,
    videoId: string,
    videoIds: string[] | null,
): boolean {
    if (item && (item._id !== context.libraryItemId || item.type !== context.type || !item.state)) return false;
    const source = history.observe(item, videoId, videoIds);
    if (item && source === "confirmed-write") rememberConfirmedMtime(context, item);
    appendSyncLog({
        step: "history-read",
        libraryItemId: context.libraryItemId,
        videoId,
        observed: source !== null,
        ...history.describe(),
    });
    return source !== null;
}

function profileItemKey(context: StremioPlaybackContext): string {
    return JSON.stringify([context.profileScope, context.libraryItemId]);
}

function rememberConfirmedMtime(context: StremioPlaybackContext, item: LibraryItem): void {
    confirmedMtimeByItem.set(profileItemKey(context), item._mtime);
}

function matchesBoundProfile(auth: StremioTokens | null, authKey: string, context: StremioPlaybackContext): boolean {
    if (!auth || auth.authKey !== authKey || !context.profileScope || auth.generation !== context.authGeneration) {
        return false;
    }
    const scope = createHash("sha256").update(auth.profileId).digest("hex");
    return (
        scope === context.profileScope &&
        (!context.sessionId || context.accountId === createHash("sha256").update(authKey).digest("hex"))
    );
}

async function verifyCredential(auth: StremioTokens, signal?: AbortSignal): Promise<boolean> {
    const key = createHash("sha256")
        .update(JSON.stringify([auth.profileId, auth.authKey]))
        .digest("hex");
    if (verifiedCredential?.key === key) return verifiedCredential.matches;
    const matches = (await getAuthenticatedStremioProfileId(auth.authKey, signal)) === auth.profileId;
    verifiedCredential = { key, matches };
    return matches;
}

function isWriteCurrent(
    options: SyncOptions,
    authKey: string,
    context: StremioPlaybackContext,
    item?: LibraryItem,
): boolean {
    if (
        options.signal?.aborted ||
        options.isCurrent?.() === false ||
        !matchesBoundProfile(getStremioAuth(), authKey, context)
    )
        return false;
    const snapshot = options.snapshot;
    if (!options.flush && snapshot?.context?.sessionId) {
        const active = readStremioPlaybackContext(snapshot.data);
        if (active?.sessionId !== snapshot.context.sessionId || active.videoId !== snapshot.context.videoId)
            return false;
    }
    if (!options.snapshot || !item?._mtime) return true;
    const modifiedAt = Date.parse(item._mtime);
    return (
        !Number.isFinite(modifiedAt) ||
        modifiedAt < options.snapshot.capturedAt ||
        item._mtime === confirmedMtimeByItem.get(profileItemKey(context))
    );
}

function isLibraryCreationCurrent(
    policy: Exclude<StremioLibraryCreation, "off">,
    context: StremioPlaybackContext,
    authKey: string,
    options: SyncOptions,
): boolean {
    return (
        !config.syncDryRun &&
        getStremioPlaybackSettings(context).libraryCreation === policy &&
        options.isPlaybackUnchanged?.() !== false &&
        getStremioAuth()?.sessionId === context.sessionId &&
        isWriteCurrent(options, authKey, context)
    );
}

function syncFailure(error: unknown): StremioSyncResult {
    const reason = error instanceof Error ? error.message : String(error);
    const status = error instanceof Error && "status" in error ? error.status : undefined;
    const delay = error instanceof Error && "retryAfterMs" in error ? error.retryAfterMs : undefined;
    appendSyncLog({ step: "error", reason, status });
    return {
        status: "error",
        reason,
        ...(typeof delay === "number" ? { retryAfterMs: delay } : {}),
        ...(status === 401 || status === 403 ? { authRejected: true } : {}),
    };
}

type DryRunContinueWatchingLog = {
    episodeLabel: string;
    identityKey: string;
    reachedMilestone: number | null;
    roundedPercent: number;
    seasonLabel: string;
    title: string;
};

type PendingDryRunContinueWatchingLog = DryRunContinueWatchingLog & {
    displayPercent: number;
};

function formatDryRunContinueWatchingLog(
    data: MpvData,
    canonicalIdentity: CanonicalStremioIdentity | null,
    position: EpisodePosition,
): DryRunContinueWatchingLog | null {
    if (position.season === null || position.episode === null || position.season < 1 || position.episode < 1) {
        return null;
    }

    const title = getUsefulDryRunTitle(data, canonicalIdentity);
    if (!title) {
        return null;
    }

    const season = String(position.season).padStart(2, "0");
    const episode = String(position.episode).padStart(2, "0");
    const roundedPercent = Math.round(data.percent_pos);

    return {
        episodeLabel: episode,
        identityKey: getDryRunContinueWatchingIdentityKey(title, position),
        reachedMilestone: getReachedDryRunMilestone(roundedPercent),
        roundedPercent: getBoundedDryRunPercent(roundedPercent),
        seasonLabel: season,
        title,
    };
}

function selectPendingDryRunContinueWatchingLog(
    log: DryRunContinueWatchingLog,
): PendingDryRunContinueWatchingLog | null {
    const loggedMilestones = dryRunContinueWatchingMilestonesByIdentity.get(log.identityKey);
    if (!loggedMilestones) {
        return { ...log, displayPercent: log.roundedPercent };
    }

    if (log.reachedMilestone === null || loggedMilestones.has(log.reachedMilestone)) {
        return null;
    }

    return { ...log, displayPercent: log.reachedMilestone };
}

function formatPendingDryRunContinueWatchingMessage(log: PendingDryRunContinueWatchingLog): string {
    return `[Stremio][dry-run] Would write continue-watching: ${log.title} S${log.seasonLabel}E${log.episodeLabel} ${log.displayPercent}%`;
}

function rememberDryRunContinueWatchingLog(log: PendingDryRunContinueWatchingLog): void {
    const loggedMilestones = dryRunContinueWatchingMilestonesByIdentity.get(log.identityKey) ?? new Set<number>();

    if (log.reachedMilestone === null) {
        dryRunContinueWatchingMilestonesByIdentity.set(log.identityKey, loggedMilestones);
        return;
    }

    for (const milestone of getReachedDryRunMilestones(log.roundedPercent)) {
        loggedMilestones.add(milestone);
    }

    dryRunContinueWatchingMilestonesByIdentity.set(log.identityKey, loggedMilestones);
}

export function captureStremioPlayback(data: MpvData): StremioPlaybackSnapshot {
    const auth = config.syncDryRun ? null : getStremioAuth();
    return {
        data: { ...data },
        context: readStremioPlaybackContext(data),
        authKey: auth?.authKey ?? null,
        authSavedAt: auth?.savedAt,
        capturedAt: Date.now(),
    };
}

export function isStremioResumeCurrent(snapshot: StremioPlaybackSnapshot): boolean {
    const { authKey, context, data } = snapshot;
    const active = getStremioAuth();
    if (!active || !authKey || !context?.sessionId || active.sessionId !== context.sessionId) return false;
    if (!matchesBoundProfile(active, authKey, context)) return false;

    const current = readStremioPlaybackContext(data);
    return (
        current?.sessionId === context.sessionId &&
        current.libraryItemId === context.libraryItemId &&
        current.videoId === context.videoId &&
        current.authGeneration === context.authGeneration
    );
}

function isStremioResumeDurationCompatible(remoteSeconds: number, localSeconds: number): boolean {
    return (
        Number.isFinite(localSeconds) &&
        localSeconds > 0 &&
        Math.abs(remoteSeconds - localSeconds) <= Math.min(10, Math.max(2, localSeconds * 0.01))
    );
}

export async function readStremioResumePosition(
    snapshot: StremioPlaybackSnapshot,
    signal: AbortSignal = new AbortController().signal,
): Promise<StremioResumePoint | null> {
    if (config.syncDryRun || signal.aborted || !isStremioResumeCurrent(snapshot)) return null;
    const identity = getCanonicalStremioIdentity(snapshot.context, snapshot.data);
    const auth = getStremioAuth();
    if (!auth || !identity?.videoId || !identity.context.type || auth.authKey !== snapshot.authKey) return null;
    const { context, videoId } = identity;
    const librarySignal = AbortSignal.any([signal, AbortSignal.timeout(RESUME_LIBRARY_TIMEOUT_MS)]);
    if (!(await verifyCredential(auth, librarySignal)) || librarySignal.aborted || !isStremioResumeCurrent(snapshot))
        return null;

    const item = await getLibraryItem(context.libraryItemId, auth.authKey, librarySignal);
    if (librarySignal.aborted || !isStremioResumeCurrent(snapshot)) return null;
    const catalogSignal = AbortSignal.any([signal, AbortSignal.timeout(RESUME_CATALOG_TIMEOUT_MS)]);
    let historyVideoIds: string[] | null = null;
    if (config.stremio.history) {
        const history = getSessionHistory(context);
        if (!history.hasObservedVideo(videoId)) {
            historyVideoIds = context.catalogVideoIds ?? null;
            if (!historyVideoIds && item?.state?.watched && context.type === "series") {
                historyVideoIds = await readWatchedVideoIds(context, catalogSignal);
            }
            if (signal.aborted || !isStremioResumeCurrent(snapshot)) return null;
            if (config.stremio.history) observeLibraryHistory(history, context, item, videoId, historyVideoIds);
        }
    }
    if (!item || item._id !== context.libraryItemId || item.type !== context.type || isManuallyRemoved(item))
        return null;
    const state = item.state;
    if (!state || state.video_id !== videoId) return null;
    const { timeOffset, duration, watched } = state;
    if (typeof timeOffset !== "number" || !Number.isFinite(timeOffset) || timeOffset < 5_000) return null;
    if (typeof duration !== "number" || !Number.isFinite(duration) || timeOffset >= duration * 0.95) return null;
    if (!isStremioResumeDurationCompatible(duration / 1000, snapshot.data.duration)) return null;
    if (timeOffset / 1000 >= snapshot.data.duration) return null;

    if (context.type === "series" && typeof watched === "string" && watched) {
        const videoIds = historyVideoIds ?? (await readWatchedVideoIds(context, catalogSignal));
        if (signal.aborted || !isStremioResumeCurrent(snapshot)) return null;
        const index = videoIds?.indexOf(videoId) ?? -1;
        if (!videoIds || index < 0 || catalogSignal.aborted) {
            appendSyncLog({
                step: "resume",
                result: "skipped",
                reason: catalogSignal.aborted ? "catalog-timeout" : "catalog-unavailable",
                diagnosticId: context.diagnosticId,
                videoId,
            });
            return null;
        }
        try {
            if (alignWatched(watched, videoIds)[index]) return null;
        } catch {
            return null;
        }
    } else if (
        state.flaggedWatched === 1 ||
        state.flaggedWatched === true ||
        state.flagged_watched === 1 ||
        state.flagged_watched === true
    ) {
        return null;
    }

    return { seconds: timeOffset / 1000, mtime: item._mtime };
}

function isManuallyRemoved(item: LibraryItem): boolean {
    return item.removed === true && item.temp !== true;
}

function logDryRunLibraryCreation(data: MpvData, identity: CanonicalStremioIdentity | null): void {
    const { libraryCreation: mode } = getStremioPlaybackSettings(identity?.context);
    if (
        !mode ||
        mode === "off" ||
        !identity?.videoId ||
        !isLibraryCreationTarget(identity.context) ||
        !hasValidPlaybackProgress(data) ||
        !hasUsefulContinueWatchingProgress(data) ||
        data.time_pos > data.duration
    ) {
        return;
    }
    const { libraryItemId, profileScope } = identity.context;
    const key = JSON.stringify([profileScope, libraryItemId, identity.videoId, mode]);
    if (dryRunCreationTargets.has(key)) return;
    dryRunCreationTargets.add(key);
    console.log(`[Stremio][dry-run] If absent, create ${libraryItemId} (${identity.videoId}) with ${mode}`);
}

export async function trySyncStremio(data: MpvData, options: SyncOptions = {}): Promise<StremioSyncResult> {
    const signal = options.signal ? ([options.signal] as const) : [];
    if (options.signal?.aborted) return { status: "skipped", reason: "sync-cancelled", silent: true };
    data = options.snapshot?.data ?? data;
    const context = options.snapshot ? options.snapshot.context : readStremioPlaybackContext(data);
    const canonicalIdentity = getCanonicalStremioIdentity(context, data);
    const dryRunPosition = getCanonicalEpisodePosition(context, data);
    if (!config.stremio.history) clearStremioHistory();

    if (config.syncDryRun) {
        const dryRunLog = formatDryRunContinueWatchingLog(data, canonicalIdentity, dryRunPosition);
        const pendingDryRunLog = dryRunLog ? selectPendingDryRunContinueWatchingLog(dryRunLog) : null;
        if (pendingDryRunLog) {
            console.log(formatPendingDryRunContinueWatchingMessage(pendingDryRunLog));
            rememberDryRunContinueWatchingLog(pendingDryRunLog);
        }
        logDryRunLibraryCreation(data, canonicalIdentity);
        return { status: "skipped", reason: "dry-run" };
    }

    const auth = getStremioAuth();
    const authKey = options.snapshot ? options.snapshot.authKey : auth?.authKey;
    if (!authKey || !auth) {
        appendSyncLog({ step: "auth", result: "skipped", reason: "missing-auth" });
        return { status: "skipped", reason: "missing-auth" };
    }

    if (!context) {
        appendSyncLog({ step: "context", result: "skipped", reason: "missing-or-invalid-context" });
        return { status: "skipped", reason: "missing-or-invalid-context" };
    }
    if (!context.profileScope) return { status: "skipped", reason: "unscoped-profile" };
    if (!matchesBoundProfile(auth, authKey, context)) {
        return { status: "skipped", reason: "account-changed" };
    }

    appendSyncLog({
        step: "context",
        season: context.season,
        episode: context.episode,
        ...diagnosticMetadata(context),
        diagnosticId: diagnosticSessionId(context.diagnosticId),
        profileBound: Boolean(context.profileScope),
        type: context.type,
    });

    if (!hasValidPlaybackProgress(data)) {
        appendSyncLog({
            step: "progress-validation",
            result: "skipped",
            reason: "invalid-playback-progress",
            time_pos: data.time_pos,
            duration: data.duration,
            percent_pos: data.percent_pos,
        });
        return { status: "skipped", reason: "invalid-playback-progress" };
    }

    if (!hasUsefulContinueWatchingProgress(data)) {
        if (
            config.stremio.history &&
            !options.flush &&
            canonicalIdentity?.context.sessionId &&
            canonicalIdentity.videoId
        ) {
            const { context: target, videoId } = canonicalIdentity;
            const history = getSessionHistory(target);
            if (!history.hasObservedVideo(videoId)) {
                try {
                    if (!(await verifyCredential(auth, options.signal))) {
                        return { status: "skipped", reason: "profile-credential-mismatch" };
                    }
                    const videoIds =
                        target.type === "series" ? await readWatchedVideoIds(target, options.signal) : null;
                    if ((await options.checkPlayback?.()) !== false && isHistoryReadCurrent(options, authKey, target)) {
                        const item = await getLibraryItem(target.libraryItemId, authKey, ...signal);
                        if (!isHistoryReadCurrent(options, authKey, target)) {
                            return { status: "skipped", reason: "playback-or-remote-state-changed" };
                        }
                        if (!observeLibraryHistory(history, target, item, videoId, videoIds)) {
                            return { status: "error", reason: "history-observation-unavailable" };
                        }
                    }
                } catch (error) {
                    return syncFailure(error);
                }
            }
        }
        appendSyncLog({
            step: "progress-useful",
            result: "skipped",
            reason: "progress-too-low",
            time_pos: data.time_pos,
            percent_pos: data.percent_pos,
        });
        return { status: "skipped", reason: "progress-too-low" };
    }

    appendSyncLog({
        step: "progress",
        time_pos: data.time_pos,
        duration: data.duration,
        percent_pos: data.percent_pos,
    });

    const contextMatch = canonicalIdentity !== null;
    appendSyncLog({ step: "context-match", matched: contextMatch });
    if (!contextMatch) {
        return { status: "skipped", reason: "playback-context-mismatch" };
    }

    const authoritativeContext = canonicalIdentity.context;
    const videoId = canonicalIdentity.videoId;
    appendSyncLog({
        step: "verified-identity",
        diagnosticId: diagnosticSessionId(authoritativeContext.diagnosticId),
        ...diagnosticMetadata({ ...authoritativeContext, videoId }),
        season: canonicalIdentity.season,
        episode: canonicalIdentity.episode,
    });
    if (!videoId) {
        return { status: "skipped", reason: "missing-video-id" };
    }

    const watchedMarkKey = getWatchedMarkKey(authoritativeContext, videoId);
    const history =
        config.stremio.history && authoritativeContext.sessionId ? getSessionHistory(authoritativeContext) : undefined;
    const playbackIdentityKey = JSON.stringify([watchedMarkKey, getSyncedPlaybackIdentityKey(canonicalIdentity, data)]);
    const progressKey = getSyncedProgressKey(data);
    if (hasAlreadySyncedProgress(playbackIdentityKey, progressKey)) {
        appendSyncLog({
            step: "unchanged-progress",
            result: "skipped",
            libraryItemId: authoritativeContext.libraryItemId,
            progressKey,
        });
        return { status: "skipped", reason: "unchanged-progress", silent: true };
    }

    try {
        if (!(await verifyCredential(auth, options.signal))) {
            appendSyncLog({
                step: "auth",
                result: "skipped",
                reason: "profile-credential-mismatch",
                sessionId: context.sessionId,
            });
            return { status: "skipped", reason: "profile-credential-mismatch" };
        }
    } catch (error) {
        return syncFailure(error);
    }
    if (!matchesBoundProfile(getStremioAuth(), authKey, context) || options.isCurrent?.() === false) {
        return { status: "skipped", reason: "account-changed" };
    }

    const now = new Date();
    const nowMs = now.getTime();
    const nextHistoryReadAt = nowMs + config.stremio.progressIntervalMs;
    if (!options.flush && history && !history.canRead(videoId, nowMs)) {
        return { status: "skipped", reason: "progress-interval", silent: true };
    }
    const shouldSync = options.flush || shouldSyncProgress(watchedMarkKey, nowMs);
    appendSyncLog({ step: "throttle", shouldSync, libraryItemId: authoritativeContext.libraryItemId });
    if (!shouldSync) {
        try {
            const watchedResult =
                watchedMarkByLibraryVideoId.has(watchedMarkKey) ||
                (history &&
                    (data.percent_pos < config.stremio.syncThreshold ||
                        !history.shouldProbeWatched(videoId, nowMs, config.stremio.progressIntervalMs)))
                    ? null
                    : await tryMarkWatchedWithoutProgressWrite(
                          authoritativeContext,
                          canonicalIdentity.season,
                          canonicalIdentity.episode,
                          videoId,
                          data,
                          authKey,
                          now,
                          options,
                          history,
                      );
            if (watchedResult) {
                rememberProgressIntervalSkip(playbackIdentityKey, progressKey);
                return watchedResult;
            }
        } catch (error) {
            return syncFailure(error);
        }

        if (hasAlreadySkippedProgressInterval(playbackIdentityKey, progressKey)) {
            return { status: "skipped", reason: "progress-interval", silent: true };
        }

        rememberProgressIntervalSkip(playbackIdentityKey, progressKey);
        return { status: "skipped", reason: "progress-interval" };
    }

    try {
        let videoIds: string[] | null = null;
        if (
            authoritativeContext.type === "series" &&
            (history ||
                (!watchedMarkByLibraryVideoId.has(watchedMarkKey) && data.percent_pos >= config.stremio.syncThreshold))
        ) {
            videoIds = await readWatchedVideoIds(authoritativeContext, options.signal);
        }
        if (history && (await options.checkPlayback?.()) === false) {
            return { status: "skipped", reason: "playback-or-remote-state-changed" };
        }
        if (!matchesBoundProfile(getStremioAuth(), authKey, authoritativeContext)) {
            return { status: "skipped", reason: "account-changed" };
        }
        let libraryItem = await getLibraryItem(authoritativeContext.libraryItemId, authKey, ...signal);
        appendSyncLog({
            step: "library-item-fetch",
            found: libraryItem !== null,
            libraryItemId: authoritativeContext.libraryItemId,
        });
        const { libraryCreation: policy } = getStremioPlaybackSettings(authoritativeContext);
        let createdWith: Exclude<StremioLibraryCreation, "off"> | undefined;
        if (history) {
            if (!isHistoryReadCurrent(options, authKey, authoritativeContext)) {
                return { status: "skipped", reason: "playback-or-remote-state-changed" };
            }
            if (!observeLibraryHistory(history, authoritativeContext, libraryItem, videoId, videoIds)) {
                history.deferRead(videoId, nextHistoryReadAt);
                return { status: "skipped", reason: "history-observation-unavailable" };
            }
        }
        if (!libraryItem) {
            if (
                (policy !== "continue-watching" && policy !== "add-to-library") ||
                history?.canCreate() === false ||
                !isLibraryCreationTarget(authoritativeContext) ||
                data.time_pos > data.duration
            ) {
                history?.deferRead(videoId, nextHistoryReadAt);
                return { status: "skipped", reason: "library-item-not-found" };
            }
            if (!isLibraryCreationCurrent(policy, authoritativeContext, authKey, options)) {
                return { status: "skipped", reason: "playback-or-remote-state-changed" };
            }
            const preview = await fetchCinemetaLibraryPreview(
                authoritativeContext.libraryItemId,
                authoritativeContext.type,
                videoId,
                ...signal,
            );
            if (!preview) {
                history?.deferRead(videoId, nextHistoryReadAt);
                return { status: "skipped", reason: "library-creation-metadata-unavailable" };
            }
            if (
                (await options.checkPlayback?.()) === false ||
                !isLibraryCreationCurrent(policy, authoritativeContext, authKey, options)
            ) {
                return { status: "skipped", reason: "playback-or-remote-state-changed" };
            }
            if (await getLibraryItemForCreation(authoritativeContext.libraryItemId, authKey, ...signal)) {
                return { status: "skipped", reason: "library-item-appeared", silent: true };
            }
            libraryItem = createInitialLibraryItem(authoritativeContext, preview, policy, now);
            createdWith = policy;
        }
        if (libraryItem._id !== authoritativeContext.libraryItemId) {
            return { status: "error", reason: "datastore-item-mismatch" };
        }
        if ((history || (policy && policy !== "off")) && isManuallyRemoved(libraryItem)) {
            history?.deferRead(videoId, nextHistoryReadAt);
            return { status: "skipped", reason: "library-item-manually-removed" };
        }

        const originalMtime = libraryItem._mtime;
        const originalTimeOffset = libraryItem.state?.timeOffset;
        const restartMatchesRemote =
            typeof originalMtime === "string" &&
            originalMtime.trim() !== "" &&
            options.restartFrom?.mtime === originalMtime &&
            typeof originalTimeOffset === "number" &&
            options.restartFrom.seconds === originalTimeOffset / 1000;
        const preserveHigherProgress =
            options.preserveHigherProgress &&
            libraryItem.state?.video_id === videoId &&
            typeof originalTimeOffset === "number" &&
            Number.isFinite(originalTimeOffset) &&
            originalTimeOffset > Math.floor(data.time_pos * 1000) &&
            !restartMatchesRemote;
        const watchedVideoIds = !history || createdWith || history.canMarkWatched(videoId) ? videoIds : null;
        const writeProgress = !preserveHigherProgress && (!history || createdWith || history.canWriteProgress());
        const marked = writeProgress
            ? cloneLibraryItemWithProgress(
                  libraryItem,
                  data,
                  authoritativeContext,
                  canonicalIdentity.season,
                  canonicalIdentity.episode,
                  videoId,
                  watchedVideoIds,
                  now,
                  config.stremio.syncThreshold,
                  history?.watchedCatalog(),
              )
            : cloneLibraryItemWithWatchedMark(
                  libraryItem,
                  authoritativeContext,
                  canonicalIdentity.season,
                  canonicalIdentity.episode,
                  videoId,
                  watchedVideoIds,
                  now,
                  config.stremio.syncThreshold,
                  data.percent_pos,
                  history?.watchedCatalog(),
              );
        const updatedItem = marked.item;
        if (!writeProgress && !marked.changed) {
            confirmWatched(watchedMarkKey, marked, authoritativeContext, videoId, watchedVideoIds);
            history?.deferRead(videoId, nextHistoryReadAt);
            if (!history && preserveHigherProgress) lastProgressSyncByLibraryItem.set(watchedMarkKey, nowMs);
            return { status: "skipped", reason: "remote-progress-preserved" };
        }

        appendSyncLog({
            step: "clone",
            originalMtime,
            newMtime: updatedItem._mtime,
            originalTimeOffset,
            newTimeOffset: (updatedItem.state as Record<string, unknown>).timeOffset,
            newDuration: (updatedItem.state as Record<string, unknown>).duration,
            newSeason: (updatedItem.state as Record<string, unknown>).season,
            newEpisode: (updatedItem.state as Record<string, unknown>).episode,
        });

        if (
            createdWith
                ? !isLibraryCreationCurrent(createdWith, authoritativeContext, authKey, options)
                : (!history && (await options.checkPlayback?.()) === false) ||
                  !isWriteCurrent(options, authKey, authoritativeContext, libraryItem)
        ) {
            return { status: "skipped", reason: "playback-or-remote-state-changed" };
        }
        if (history && !isHistoryReadCurrent(options, authKey, authoritativeContext)) {
            return { status: "skipped", reason: "history-observation-unavailable" };
        }
        history?.beginWrite(updatedItem);
        await putLibraryItem(updatedItem, authKey, ...signal);
        let confirmedItem = updatedItem;
        if (createdWith) {
            if (!matchesBoundProfile(getStremioAuth(), authKey, authoritativeContext)) {
                return { status: "skipped", reason: "account-changed" };
            }
            const created = await getLibraryItemForCreation(authoritativeContext.libraryItemId, authKey, ...signal);
            if (
                !created ||
                created.removed !== updatedItem.removed ||
                created.temp !== updatedItem.temp ||
                created.state?.video_id !== updatedItem.state?.video_id ||
                created.state?.timeOffset !== updatedItem.state?.timeOffset ||
                (marked.changed &&
                    (created.state?.watched !== updatedItem.state?.watched ||
                        created.state?.timesWatched !== updatedItem.state?.timesWatched))
            ) {
                return { status: "error", reason: "library-creation-not-confirmed" };
            }
            confirmedItem = created;
            appendSyncLog({ step: "library-created", libraryItemId: created._id, policy: createdWith });
        }
        history?.confirmWrite(confirmedItem, videoIds);
        rememberConfirmedMtime(authoritativeContext, confirmedItem);
        confirmWatched(watchedMarkKey, marked, authoritativeContext, videoId, watchedVideoIds);
        lastProgressSyncByLibraryItem.set(watchedMarkKey, nowMs);
        if (writeProgress) rememberSyncedProgress(playbackIdentityKey, progressKey);

        appendSyncLog({ step: "put", result: "success", libraryItemId: authoritativeContext.libraryItemId });
        return {
            status: "synced",
            libraryItemId: authoritativeContext.libraryItemId,
            ...(!writeProgress ? { progressPreserved: true } : {}),
        };
    } catch (error) {
        return syncFailure(error);
    }
}

export function resetStremioSyncStateForTests(): void {
    clearStremioHistory();
    lastProgressSyncByLibraryItem.clear();
    lastSyncedProgressByPlaybackIdentity.clear();
    lastProgressIntervalSkipByPlaybackIdentity.clear();
    watchedMarkByLibraryVideoId.clear();
    loggedWatchedErrors.clear();
    dryRunContinueWatchingMilestonesByIdentity.clear();
    dryRunCreationTargets.clear();
    confirmedMtimeByItem.clear();
    confirmedCatalogByItem.clear();
    verifiedCredential = null;
    resetPlaybackContextMismatchLogStateForTests();
}
