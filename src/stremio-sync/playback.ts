import { config } from "../core/config";
import {
    isMpvPlaybackCurrent,
    isMpvPlaybackRevisionCurrent,
    type MpvData,
    seekStremioResumePosition,
} from "../integrations/mpv";
import { getCanonicalStremioIdentity } from "./identity";
import { logStremioSkipDetail } from "./logging";
import {
    captureStremioPlayback,
    isStremioResumeCurrent,
    readStremioResumePosition,
    type StremioPlaybackSnapshot,
    trySyncStremio,
} from "./sync";

type Playback = {
    snapshot: StremioPlaybackSnapshot;
    key: string;
};

type Job = {
    playback: Playback;
    flush: boolean;
    expiresAt: number;
    retries: number;
};

const MAX_PENDING_FLUSHES = 12;
const SHUTDOWN_TIMEOUT_MS = 4_000;
const FLUSH_TTL_MS = 120_000;
let current: Playback | null = null;
let periodic: Job | null = null;
const flushes: Job[] = [];
let worker: Promise<void> | null = null;
let lastDiagnostic = "";
let rejectedKey: string | null = null;
let retryKey: string | null = null;
let retryAt = 0;
let failures = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let invalidatedEpoch = 0;
let attemptedResumeSession: string | undefined;
let pendingResume: { key: string; revision: number; abort: AbortController } | null = null;

function cancelResume(): void {
    pendingResume?.abort.abort();
    pendingResume = null;
}

function capturePlayback(data: MpvData): Playback {
    const snapshot = captureStremioPlayback(data);
    const context = snapshot.context;
    const key = JSON.stringify([
        context?.sessionId,
        context?.libraryItemId,
        context?.videoId,
        data.mpvPid,
        data.path ?? data.filename,
        data.season,
        data.episode,
    ]);
    return { snapshot, key };
}

export function prepareStremioResume(data: MpvData): void {
    if (config.stremio.enabled && config.stremio.resume && !config.syncDryRun) {
        resumeInProgress(capturePlayback(data));
    }
}

function resumeInProgress({ snapshot, key }: Playback): boolean {
    const { context, data } = snapshot;
    const session = context?.sessionId;
    const revision = data.mpvPlaybackRevision;
    if (
        !config.stremio.resume ||
        config.syncDryRun ||
        !session ||
        revision === undefined ||
        !snapshot.authKey ||
        data.playlistPos !== 0 ||
        !context.selectedForPlayback
    ) {
        cancelResume();
        return false;
    }

    const resumeKey = JSON.stringify([key, context.authGeneration, data.playlistPos]);
    const atStart = !!data.mpvPid && !!data.path && data.time_pos >= 0 && data.time_pos < 5;
    if (pendingResume?.key === resumeKey && pendingResume.revision === revision && atStart) return true;
    cancelResume();
    if (attemptedResumeSession === session || !Number.isFinite(data.duration) || data.duration <= 0) return false;
    if (atStart && !getCanonicalStremioIdentity(context, data)?.videoId) return false;
    attemptedResumeSession = session;
    if (!atStart) return false;

    const attempt = { key: resumeKey, revision, abort: new AbortController() };
    pendingResume = attempt;
    const signal = AbortSignal.any([attempt.abort.signal, AbortSignal.timeout(3_000)]);
    const isAuthorized = () =>
        pendingResume === attempt &&
        !signal.aborted &&
        config.stremio.enabled &&
        config.stremio.resume &&
        !config.syncDryRun &&
        isStremioResumeCurrent(snapshot);

    void readStremioResumePosition(snapshot, signal)
        .then(async (seconds) => {
            if (seconds !== null && isAuthorized() && (await seekStremioResumePosition(data, seconds, isAuthorized))) {
                console.log(`[Stremio] Resumed ${context.libraryItemId} at ${Math.round(seconds)}s`);
            }
        })
        .catch(() => {
            if (!attempt.abort.signal.aborted) console.log("[Stremio] Remote resume unavailable");
        })
        .finally(() => {
            if (pendingResume === attempt) pendingResume = null;
        });
    return true;
}

function enqueueFlush(playback: Playback): void {
    const existing = flushes.findIndex((job) => job.playback.key === playback.key);
    if (existing !== -1) flushes.splice(existing, 1);
    if (flushes.length >= MAX_PENDING_FLUSHES) flushes.shift();
    flushes.push({ playback, flush: true, expiresAt: Date.now() + FLUSH_TTL_MS, retries: 0 });
}

function drain(): void {
    if (worker) return;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    worker = runJobs().finally(() => {
        worker = null;
        if (periodic) {
            drain();
        } else if (flushes.length > 0) {
            const delay = Math.min(retryAt, flushes[0].expiresAt) - Date.now();
            retryTimer = setTimeout(drain, Math.max(0, delay));
            retryTimer.unref();
        }
    });
}

async function runJobs(): Promise<void> {
    while (flushes.length > 0 || periodic) {
        const now = Date.now();
        while (flushes[0] && flushes[0].expiresAt <= now) flushes.shift();
        const firstFlush = flushes[0];
        const flushInBackoff = firstFlush?.playback.snapshot.authKey === retryKey && now < retryAt;
        const job = firstFlush && !flushInBackoff ? flushes.shift() : periodic;
        if (!job) return;
        if (job === periodic) periodic = null;
        if (!config.stremio.enabled) continue;
        const { snapshot, key } = job.playback;
        if (!job.flush && current?.key !== key) continue;
        if (snapshot.authKey && snapshot.authKey === rejectedKey) continue;
        if (snapshot.authKey && snapshot.authKey === retryKey && Date.now() < retryAt) continue;

        const epoch = invalidatedEpoch;
        const result = await trySyncStremio(snapshot.data, {
            snapshot,
            flush: job.flush,
            isCurrent: () =>
                config.stremio.enabled && invalidatedEpoch === epoch && (job.flush || current?.key === key),
            checkPlayback: async () => job.flush || !snapshot.data.mpvPid || isMpvPlaybackCurrent(snapshot.data),
            isPlaybackUnchanged: () =>
                job.flush ||
                snapshot.data.mpvPlaybackRevision === undefined ||
                isMpvPlaybackRevisionCurrent(snapshot.data.mpvPlaybackRevision),
        });
        const item = snapshot.context?.libraryItemId;
        if (result.status === "error") {
            if (result.authRejected) rejectedKey = snapshot.authKey;
            if (retryKey !== snapshot.authKey) failures = 0;
            retryKey = snapshot.authKey;
            failures++;
            const delay = Math.min(60_000, 1_000 * 2 ** Math.min(failures, 6)) * (0.8 + Math.random() * 0.4);
            retryAt = Date.now() + Math.max(delay, result.retryAfterMs ?? 0);
            if (
                job.flush &&
                !result.authRejected &&
                job.retries < 2 &&
                retryAt < job.expiresAt &&
                invalidatedEpoch === epoch &&
                !flushes.some((pending) => pending.playback.key === key)
            ) {
                flushes.unshift({ ...job, retries: job.retries + 1 });
            }
            logOnce(
                `${key}:error:${result.reason}`,
                `[Stremio] Sync failed for ${item ?? "unknown"}: ${result.reason}`,
            );
        } else if (result.status === "synced") {
            if (retryKey === snapshot.authKey) {
                retryKey = null;
                failures = 0;
            }
            logOnce(
                `${key}:synced`,
                result.progressPreserved
                    ? `[Stremio] Synced watched history for ${result.libraryItemId} and kept the remote position`
                    : `[Stremio] Synced ${result.libraryItemId} at ${Math.round(snapshot.data.percent_pos)}%`,
            );
        } else if (result.reason === "remote-progress-preserved") {
            logOnce(`${key}:remote-progress-preserved`, `[Stremio] Kept the remote position for ${item}`);
        } else if (!config.syncDryRun && !result.silent) {
            logStremioSkipDetail(result.reason);
        }
    }
}

function logOnce(key: string, message: string): void {
    if (lastDiagnostic === key) return;
    lastDiagnostic = key;
    console.log(message);
}

export function updateStremioPlayback(data: MpvData): void {
    if (!config.stremio.enabled) {
        cancelResume();
        invalidatedEpoch++;
        current = null;
        periodic = null;
        flushes.length = 0;
        return;
    }
    const playback = capturePlayback(data);
    const { snapshot, key } = playback;
    const context = snapshot.context;
    const previous = current;
    const accountChanged = previous && previous.snapshot.authKey !== snapshot.authKey;
    if (
        !accountChanged &&
        !context &&
        previous?.snapshot.context &&
        previous.snapshot.data.mpvPid === data.mpvPid &&
        (previous.snapshot.data.path ?? previous.snapshot.data.filename) === (data.path ?? data.filename)
    ) {
        return;
    }
    if (previous && !accountChanged && previous.key !== key) enqueueFlush(previous);
    if (accountChanged) {
        invalidatedEpoch++;
        flushes.length = 0;
        if (rejectedKey !== snapshot.authKey) rejectedKey = null;
    }
    if (resumeInProgress(playback)) {
        current = null;
        periodic = null;
        drain();
        return;
    }
    current = playback;
    const justPaused = data.pause && previous?.key === key && !previous.snapshot.data.pause;
    if (justPaused) {
        enqueueFlush(current);
    } else {
        periodic = { playback: current, flush: false, expiresAt: Infinity, retries: 0 };
    }
    drain();
}

export function stopStremioPlayback(): void {
    cancelResume();
    if (current && config.stremio.enabled) enqueueFlush(current);
    current = null;
    periodic = null;
    drain();
}

export async function flushStremioPlayback(): Promise<void> {
    stopStremioPlayback();
    const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS;
    while ((worker || retryTimer) && Date.now() < deadline) {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
            const remaining = deadline - Date.now();
            const delay = worker ? remaining : Math.min(remaining, Math.max(10, retryAt - Date.now()));
            await Promise.race([
                worker ?? new Promise<void>(() => {}),
                new Promise<void>((resolve) => {
                    timeout = setTimeout(resolve, delay);
                }),
            ]);
        } finally {
            clearTimeout(timeout);
        }
    }
}
