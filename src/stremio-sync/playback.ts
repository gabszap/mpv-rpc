import { randomInt } from "node:crypto";
import { config, type StremioResumeMode } from "../core/config";
import {
    isMpvFileRevisionCurrent,
    isMpvPlaybackCurrent,
    isMpvPlaybackRevisionCurrent,
    type MpvData,
    readMpvPlaybackState,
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
const IN_PLACE_SEEK_TOLERANCE_SECONDS = 2.5;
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
    fileRevision?: number;
    lastTimePos: number;
    lastObservedAt: number;
    lastPaused: boolean;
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

function isPositionWithinNormalPlayback(
    attempt: ResumeAttempt,
    timePos: number,
    pause: boolean,
    nowMs: number,
): boolean {
    if (!Number.isFinite(timePos) || timePos < 0) return false;
    const elapsedSeconds = attempt.lastPaused && pause ? 0 : Math.max(0, (nowMs - attempt.lastObservedAt) / 1000);
    return (
        timePos >= attempt.lastTimePos - IN_PLACE_SEEK_TOLERANCE_SECONDS &&
        timePos <= attempt.lastTimePos + elapsedSeconds + IN_PLACE_SEEK_TOLERANCE_SECONDS
    );
}

function syncAttemptPosition(
    attempt: ResumeAttempt,
    revision: number,
    timePos: number,
    pause: boolean,
    nowMs: number,
): void {
    attempt.revision = revision;
    attempt.snapshot.data.mpvPlaybackRevision = revision;
    attempt.lastTimePos = timePos;
    attempt.lastObservedAt = nowMs;
    attempt.lastPaused = pause;
}

async function reconcileAttemptRevision(attempt: ResumeAttempt): Promise<boolean> {
    if (isMpvPlaybackRevisionCurrent(attempt.revision)) return true;
    if (
        attempt.mode === true ||
        attempt.fileRevision === undefined ||
        !isMpvFileRevisionCurrent(attempt.fileRevision)
    ) {
        return false;
    }
    const state = await readMpvPlaybackState();
    if (
        !state ||
        state.fileRevision !== attempt.fileRevision ||
        !isMpvFileRevisionCurrent(attempt.fileRevision) ||
        !isPositionWithinNormalPlayback(attempt, state.timePos, state.pause, Date.now())
    ) {
        return false;
    }
    syncAttemptPosition(attempt, state.playbackRevision, state.timePos, state.pause, Date.now());
    return isMpvPlaybackRevisionCurrent(attempt.revision);
}

export async function chooseStremioResume(id: number, choice: StremioResumeChoice): Promise<boolean> {
    const attempt = pendingResume;
    if (!attempt || attempt.offer?.id !== id || attempt.applying) return false;
    if (!isResumeAuthorized(attempt)) {
        cancelResume(attempt);
        return false;
    }
    if (!(await reconcileAttemptRevision(attempt))) {
        cancelResume(attempt);
        return false;
    }
    if (pendingResume !== attempt || attempt.offer?.id !== id || attempt.applying || !isResumeAuthorized(attempt)) {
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

export function getPendingStremioResumeOfferId(): number | undefined {
    return pendingResume?.offer?.id;
}

function formatResumeTime(seconds: number): string {
    const total = Math.max(0, Math.round(seconds));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor(total / 60) % 60;
    return [hours, minutes, total % 60].map((part) => String(part).padStart(2, "0")).join(":");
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
    const saved = formatResumeTime(point.seconds);
    const local = formatResumeTime(attempt.snapshot.data.time_pos);
    console.log(
        `[Stremio] Saved position: ${saved}. MPV opened at ${local}. Choose within 30 seconds:\n` +
            `  1. Resume from Stremio (${saved})\n` +
            `  2. Keep MPV playback (${local})\n` +
            "  3. Start from the beginning\n" +
            "  Type 1, 2 or 3 and press Enter.",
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
        if (pendingResume.applying) {
            return true;
        }
        if (pendingResume.revision === revision && snapshotCurrent && (mode !== true || atStart)) {
            syncAttemptPosition(pendingResume, revision, data.time_pos, data.pause, snapshot.capturedAt);
            return true;
        }
        // MPV emits an internal `seek` event when attaching filters (e.g. vf/af) or
        // switching tracks without actually moving the timeline. Preserve the active
        // opening choice when the file is unchanged and playback stayed in place.
        const sameFile =
            pendingResume.fileRevision !== undefined &&
            data.mpvFileRevision === pendingResume.fileRevision &&
            isMpvFileRevisionCurrent(pendingResume.fileRevision);
        if (
            mode !== true &&
            sameFile &&
            snapshotCurrent &&
            isPositionWithinNormalPlayback(pendingResume, data.time_pos, data.pause, snapshot.capturedAt)
        ) {
            syncAttemptPosition(pendingResume, revision, data.time_pos, data.pause, snapshot.capturedAt);
            return true;
        }
        if (pendingResume.offer && (pendingResume.revision !== revision || !snapshotCurrent)) {
            console.log("[Stremio] Resume choice cancelled after playback position changed.");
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

    const attempt: ResumeAttempt = {
        snapshot,
        key,
        mode,
        revision,
        fileRevision: data.mpvFileRevision,
        lastTimePos: data.time_pos,
        lastObservedAt: snapshot.capturedAt,
        lastPaused: data.pause,
        abort: new AbortController(),
    };
    pendingResume = attempt;
    const signal = attempt.abort.signal;

    void readStremioResumePosition(snapshot, signal)
        .then(async (point) => {
            if (
                !point ||
                signal.aborted ||
                !isResumeAuthorized(attempt) ||
                !(await reconcileAttemptRevision(attempt))
            ) {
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
            lastDiagnostic = "";
            console.log(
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
    } else if (enabled && previous && previous.key !== key) {
        enqueueFlush(previous);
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
