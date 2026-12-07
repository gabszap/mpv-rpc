import { randomInt } from "node:crypto";
import { config, type StremioResumeMode } from "../core/config";
import {
    isMpvPlaybackCurrent,
    isMpvPlaybackRevisionCurrent,
    type MpvData,
    seekStremioResumePosition,
} from "../integrations/mpv";
import { getCanonicalStremioIdentity } from "./identity";
import { logStremioSkipDetail } from "./logging";
import { getStremioPlaybackSettings } from "./settings";
import {
    captureStremioPlayback,
    isStremioResumeCurrent,
    readStremioResumePosition,
    type StremioPlaybackSnapshot,
    type StremioResumePoint,
    trySyncStremio,
} from "./sync";

type Playback = {
    snapshot: StremioPlaybackSnapshot;
    key: string;
    preserveHigherProgress?: boolean;
    restart?: RestartIntent;
};

type RestartIntent = { key: string; point: StremioResumePoint; consumed: boolean };

type Job = {
    playback: Playback;
    flush: boolean;
    expiresAt: number;
    retries: number;
};

const MAX_PENDING_FLUSHES = 12;
const SHUTDOWN_TIMEOUT_MS = 4_000;
const FLUSH_TTL_MS = 120_000;
const MAX_RESUME_OPENING_AGE_MS = 60_000;
const RESUME_CHOICE_TIMEOUT_MS = 30_000;
let current: Playback | null = null;
let periodic: Job | null = null;
const flushes: Job[] = [];
let worker: Promise<void> | null = null;
let workerAbort: AbortController | null = null;
let lastDiagnostic = "";
let rejectedKey: string | null = null;
let retryKey: string | null = null;
let retryAt = 0;
let failures = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let invalidatedEpoch = 0;
let attemptedResumeSession: string | undefined;
export type StremioResumeChoice = "stremio" | "local" | "start";

type ResumeAttempt = {
    snapshot: StremioPlaybackSnapshot;
    key: string;
    mode: Exclude<StremioResumeMode, false>;
    revision: number;
    abort: AbortController;
    offer?: { id: number; point: StremioResumePoint; timer: ReturnType<typeof setTimeout> };
    applying?: boolean;
};

let pendingResume: ResumeAttempt | null = null;
let nextResumeChoiceId = randomInt(10_000_000, 900_000_000);
let lastAppliedResume: { key: string; revision: number } | undefined;
let restartIntent: RestartIntent | undefined;

function cancelResume(attempt = pendingResume): void {
    if (!attempt || pendingResume !== attempt) return;
    pendingResume = null;
    clearTimeout(attempt.offer?.timer);
    attempt.abort.abort();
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
    if (!config.syncDryRun) {
        resumeInProgress(captureStremioPlayback(data));
    }
}

function resumeKey(snapshot: StremioPlaybackSnapshot): string {
    const { context, data } = snapshot;
    return JSON.stringify([
        context?.sessionId,
        context?.authGeneration,
        context?.libraryItemId,
        context?.videoId,
        data.mpvPid,
        data.path,
    ]);
}

function isResumeAuthorized(attempt: ResumeAttempt): boolean {
    const { enabled, resume } = getStremioPlaybackSettings(attempt.snapshot.context);
    return (
        pendingResume === attempt &&
        !attempt.abort.signal.aborted &&
        enabled &&
        resume === attempt.mode &&
        !config.syncDryRun &&
        isStremioResumeCurrent(attempt.snapshot)
    );
}

async function applyResume(attempt: ResumeAttempt, seconds: number): Promise<boolean> {
    attempt.applying = true;
    const beforeSeek = current && resumeKey(current.snapshot) === attempt.key ? current : null;
    if (beforeSeek) current = null;
    const authorized = () => isResumeAuthorized(attempt) && isMpvPlaybackRevisionCurrent(attempt.revision);
    const data = attempt.snapshot.data;
    let applied = false;
    try {
        applied =
            attempt.mode === true
                ? await seekStremioResumePosition(data, seconds, authorized)
                : await seekStremioResumePosition(data, seconds, authorized, "opening-choice");
        if (applied && pendingResume === attempt) {
            lastAppliedResume = { key: attempt.key, revision: attempt.revision };
            if (seconds === 0 && attempt.offer && isResumeAuthorized(attempt)) {
                restartIntent = { key: attempt.key, point: attempt.offer.point, consumed: false };
            }
            console.log(
                seconds === 0 ? "[Stremio] Started from the beginning" : `[Stremio] Resumed at ${Math.round(seconds)}s`,
            );
        }
        return applied;
    } catch {
        return false;
    } finally {
        if (!applied && beforeSeek && !current && authorized()) current = beforeSeek;
        cancelResume(attempt);
    }
}

export async function chooseStremioResume(id: number, choice: StremioResumeChoice): Promise<boolean> {
    const attempt = pendingResume;
    if (!attempt || attempt.offer?.id !== id || attempt.applying) return false;
    if (!isResumeAuthorized(attempt) || !isMpvPlaybackRevisionCurrent(attempt.revision)) {
        cancelResume(attempt);
        return false;
    }
    clearTimeout(attempt.offer.timer);
    if (choice === "local") {
        cancelResume(attempt);
        console.log("[Stremio] Kept MPV playback");
        return true;
    }
    return applyResume(attempt, choice === "start" ? 0 : attempt.offer.point.seconds);
}

function offerResume(attempt: ResumeAttempt, point: StremioResumePoint): void {
    const id = ++nextResumeChoiceId;
    const timer = setTimeout(() => {
        if (pendingResume !== attempt) return;
        cancelResume(attempt);
        console.log("[Stremio] Resume choice expired. Keeping MPV playback.");
    }, RESUME_CHOICE_TIMEOUT_MS);
    timer.unref();
    attempt.offer = { id, point, timer };
    const local = Math.round(attempt.snapshot.data.time_pos);
    console.log(
        `[Stremio] Saved position: ${Math.round(point.seconds)}s. MPV opened at ${local}s. Choose within 30 seconds:\n` +
            `  resume ${id} stremio  Resume from Stremio\n` +
            `  resume ${id} local    Keep MPV playback\n` +
            `  resume ${id} start    Start from the beginning`,
    );
}

function resumeInProgress(snapshot: StremioPlaybackSnapshot): boolean {
    const { context, data } = snapshot;
    const session = context?.sessionId;
    const revision = data.mpvPlaybackRevision;
    const { enabled, resume: mode } = getStremioPlaybackSettings(context);
    if (
        !enabled ||
        !mode ||
        config.syncDryRun ||
        !session ||
        revision === undefined ||
        !snapshot.authKey ||
        !data.mpvPid ||
        !data.path ||
        data.playlistPos !== 0 ||
        !context.selectedForPlayback
    ) {
        cancelResume();
        return false;
    }

    const key = resumeKey(snapshot);
    const snapshotCurrent = isMpvPlaybackRevisionCurrent(revision);
    if (
        lastAppliedResume?.key === key &&
        (lastAppliedResume.revision === revision || !snapshotCurrent || data.mpvSeeking)
    ) {
        return true;
    }
    const atStart = data.time_pos >= 0 && data.time_pos < 5;
    if (pendingResume?.key === key && isResumeAuthorized(pendingResume)) {
        if (
            pendingResume.applying ||
            (pendingResume.revision === revision && snapshotCurrent && (mode !== true || atStart))
        ) {
            return true;
        }
    }
    cancelResume();
    if (attemptedResumeSession === session || !Number.isFinite(data.duration) || data.duration <= 0) return false;
    const age = snapshot.capturedAt - Date.parse(snapshot.authSavedAt ?? "");
    const eligible = mode === true ? atStart : age >= 0 && age <= MAX_RESUME_OPENING_AGE_MS;
    if (eligible && (!snapshotCurrent || data.mpvSeeking || !getCanonicalStremioIdentity(context, data)?.videoId))
        return false;
    attemptedResumeSession = session;
    if (!eligible) return false;

    const attempt: ResumeAttempt = { snapshot, key, mode, revision, abort: new AbortController() };
    pendingResume = attempt;
    const signal = AbortSignal.any([attempt.abort.signal, AbortSignal.timeout(3_000)]);

    void readStremioResumePosition(snapshot, signal)
        .then((point) => {
            if (!point || signal.aborted || !isResumeAuthorized(attempt) || !isMpvPlaybackRevisionCurrent(revision)) {
                cancelResume(attempt);
            } else if (mode === "ask") {
                offerResume(attempt, point);
            } else {
                return applyResume(attempt, point.seconds);
            }
        })
        .catch(() => {
            if (!attempt.abort.signal.aborted) console.log("[Stremio] Remote resume unavailable");
            cancelResume(attempt);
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
    const abort = new AbortController();
    workerAbort = abort;
    worker = runJobs(abort.signal).finally(() => {
        worker = null;
        workerAbort = null;
        if (periodic) {
            drain();
        } else if (flushes.length > 0) {
            const delay = Math.min(retryAt, flushes[0].expiresAt) - Date.now();
            retryTimer = setTimeout(drain, Math.max(0, delay));
            retryTimer.unref();
        }
    });
}

async function runJobs(signal: AbortSignal): Promise<void> {
    while (!signal.aborted && (flushes.length > 0 || periodic)) {
        const now = Date.now();
        while (
            flushes[0] &&
            (flushes[0].expiresAt <= now || !getStremioPlaybackSettings(flushes[0].playback.snapshot.context).enabled)
        ) {
            flushes.shift();
        }
        const firstFlush = flushes[0];
        const flushInBackoff = firstFlush?.playback.snapshot.authKey === retryKey && now < retryAt;
        const job = firstFlush && !flushInBackoff ? flushes.shift() : periodic;
        if (!job) return;
        if (job === periodic) periodic = null;
        const { snapshot, key, preserveHigherProgress, restart } = job.playback;
        if (!getStremioPlaybackSettings(snapshot.context).enabled) continue;
        if (!job.flush && current?.key !== key) continue;
        if (snapshot.authKey && snapshot.authKey === rejectedKey) continue;
        if (snapshot.authKey && snapshot.authKey === retryKey && Date.now() < retryAt) continue;

        const epoch = invalidatedEpoch;
        const result = await trySyncStremio(snapshot.data, {
            snapshot,
            flush: job.flush,
            signal,
            preserveHigherProgress,
            restartFrom: restart?.consumed === false ? restart.point : undefined,
            isCurrent: () =>
                getStremioPlaybackSettings(snapshot.context).enabled &&
                invalidatedEpoch === epoch &&
                (job.flush || current?.key === key),
            checkPlayback: async () => job.flush || !snapshot.data.mpvPid || isMpvPlaybackCurrent(snapshot.data),
            isPlaybackUnchanged: () =>
                job.flush ||
                snapshot.data.mpvPlaybackRevision === undefined ||
                isMpvPlaybackRevisionCurrent(snapshot.data.mpvPlaybackRevision),
        });
        if (signal.aborted) return;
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
            if (restart && !result.progressPreserved) restart.consumed = true;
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
    const playback = capturePlayback(data);
    const { snapshot, key } = playback;
    const context = snapshot.context;
    const { enabled, resume: mode } = getStremioPlaybackSettings(context);
    const previous = current;
    const accountChanged = previous && previous.snapshot.authKey !== snapshot.authKey;
    if (
        !accountChanged &&
        !context &&
        previous?.snapshot.context &&
        getStremioPlaybackSettings(previous.snapshot.context).enabled &&
        previous.snapshot.data.mpvPid === data.mpvPid &&
        (previous.snapshot.data.path ?? previous.snapshot.data.filename) === (data.path ?? data.filename)
    ) {
        return;
    }
    if (accountChanged) {
        invalidatedEpoch++;
        flushes.length = 0;
        workerAbort?.abort();
        if (rejectedKey !== snapshot.authKey) rejectedKey = null;
    } else if (previous && previous.key !== key) {
        const previousContext = previous.snapshot.context;
        const previousSettings = getStremioPlaybackSettings(previousContext);
        const sameOpening =
            previous.snapshot.data.mpvPid === data.mpvPid && previousContext?.sessionId === context?.sessionId;
        if (previousSettings.enabled && (sameOpening || previousSettings.flushOnExit)) enqueueFlush(previous);
    }
    if (!enabled) {
        cancelResume();
        restartIntent = undefined;
        current = null;
        periodic = null;
        if (flushes.length) drain();
        return;
    }
    const waitingForResume = resumeInProgress(snapshot);
    const openingKey = resumeKey(snapshot);
    if (restartIntent?.key !== openingKey || data.playlistPos !== 0) restartIntent = undefined;
    if ((mode === "ask" || mode === "always") && context?.selectedForPlayback && data.playlistPos === 0) {
        playback.preserveHigherProgress = true;
        playback.restart = restartIntent;
    }
    if (waitingForResume) {
        current = pendingResume && pendingResume.mode !== true && !pendingResume.applying ? playback : null;
        periodic = null;
        drain();
        return;
    }
    if (lastAppliedResume?.key === openingKey) lastAppliedResume = undefined;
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
    restartIntent = undefined;
    if (current) {
        const { enabled, flushOnExit } = getStremioPlaybackSettings(current.snapshot.context);
        if (enabled && flushOnExit) enqueueFlush(current);
    }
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
    if (worker || retryTimer) {
        invalidatedEpoch++;
        periodic = null;
        flushes.length = 0;
        clearTimeout(retryTimer);
        retryTimer = undefined;
        workerAbort?.abort();
        console.log("[Stremio] Shutdown deadline reached before progress sync could be confirmed");
    }
}
