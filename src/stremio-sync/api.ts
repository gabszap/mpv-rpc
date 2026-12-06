import * as fs from "node:fs";
import * as path from "node:path";
import axios from "axios";
import { config } from "../core/config";

const STREMIO_API_BASE_URL = "https://api.strem.io/api";
const STREMIO_API_TIMEOUT_MS = 10_000;
const API_LOG_PATH = path.join(process.cwd(), ".anime_cache", "stremio_api_log.txt");

export function nowTimestamp(): string {
    return new Date().toISOString();
}

function appendApiLog(entry: Record<string, unknown>): void {
    if (!config.debug) {
        return;
    }
    try {
        const dir = path.dirname(API_LOG_PATH);
        fs.mkdirSync(dir, { recursive: true });
        const timestamp = nowTimestamp();
        const block = `--- ${timestamp} ---\n${JSON.stringify({ ...entry, timestamp }, null, 2)}\n`;
        fs.appendFileSync(API_LOG_PATH, block, "utf-8");
    } catch {
        // Best effort only — logging should never crash the app
    }
}

function redactAuthKey(payload: Record<string, unknown>): Record<string, unknown> {
    if ("authKey" in payload) {
        return { ...payload, authKey: "***REDACTED***" };
    }
    return payload;
}

export type LibraryItemState = Record<string, unknown>;

export type LibraryItem = {
    _id: string;
    _mtime?: string;
    state?: LibraryItemState;
    [key: string]: unknown;
};

type StremioApiResponse = {
    error?: unknown;
    result?: unknown;
};

function parseLibraryItem(rawResult: unknown, expectedId: string): LibraryItem | null {
    if (rawResult === null || rawResult === undefined) {
        return null;
    }

    if (Array.isArray(rawResult)) {
        if (rawResult.length === 0) return null;
        const matches = rawResult.filter((item: unknown) => isRecord(item) && item._id === expectedId);
        if (matches.length !== 1) throw new Error("Stremio datastore did not return exactly one requested item.");
        return parseLibraryItem(matches[0], expectedId);
    }

    if (!isRecord(rawResult)) {
        throw new Error("Stremio API returned an invalid library item result.");
    }

    const resultObject = rawResult;

    if (Array.isArray(resultObject.items)) {
        return parseLibraryItem(resultObject.items, expectedId);
    }

    if (typeof resultObject.item === "object" && resultObject.item !== null) {
        return parseLibraryItem(resultObject.item, expectedId);
    }

    if (Object.keys(resultObject).length === 0) {
        return null;
    }

    if (resultObject._id !== expectedId || (resultObject.state !== undefined && !isRecord(resultObject.state))) {
        throw new Error("Stremio API returned a mismatched or invalid library item.");
    }

    return resultObject as LibraryItem;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function retryAfterMs(value: unknown): number | undefined {
    if (typeof value !== "string" && typeof value !== "number") return undefined;
    const seconds = Number(value);
    const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(String(value)) - Date.now();
    return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

async function requestStremio(
    method: "datastoreGet" | "datastorePut" | "getUser",
    payload: Record<string, unknown>,
    signal?: AbortSignal,
): Promise<unknown> {
    appendApiLog({ direction: "request", method, payload: redactAuthKey(payload) });

    const deadline = AbortSignal.timeout(STREMIO_API_TIMEOUT_MS);
    const response = await axios.post<StremioApiResponse>(`${STREMIO_API_BASE_URL}/${method}`, payload, {
        validateStatus: () => true,
        timeout: STREMIO_API_TIMEOUT_MS,
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });

    if (response.status < 200 || response.status >= 300) {
        appendApiLog({ direction: "response", method, status: response.status, error: "non-2xx status" });
        throw Object.assign(new Error(`Stremio API ${method} failed with HTTP ${response.status}.`), {
            status: response.status,
            retryAfterMs: retryAfterMs(response.headers?.["retry-after"]),
        });
    }

    if (isRecord(response.data) && response.data.error) {
        const apiCode = isRecord(response.data.error) ? response.data.error.code : undefined;
        appendApiLog({ direction: "response", method, status: response.status, error: "API error", apiCode });
        throw Object.assign(new Error(`Stremio API ${method} returned an error.`), {
            status: apiCode === 1 ? 401 : undefined,
        });
    }

    if (!isRecord(response.data) || !("result" in response.data)) {
        appendApiLog({ direction: "response", method, status: response.status, error: "no result field" });
        throw new Error(`Stremio API ${method} returned no result field.`);
    }

    appendApiLog({
        direction: "response",
        method,
        status: response.status,
        resultSummary: summarizeResult(response.data.result),
    });

    return response.data.result;
}

export async function getAuthenticatedStremioProfileId(authKey: string, signal?: AbortSignal): Promise<string> {
    const result = await requestStremio("getUser", { type: "GetUser", authKey }, signal);
    if (!isRecord(result) || typeof result._id !== "string" || !result._id) {
        throw new Error("Stremio did not return the authenticated profile ID.");
    }
    return result._id;
}

function summarizeResult(result: unknown): string {
    if (Array.isArray(result)) {
        return `array(${result.length})`;
    }
    if (result === null || result === undefined) {
        return String(result);
    }
    return typeof result;
}

export async function getLibraryItem(
    libraryItemId: string,
    authKey: string,
    signal?: AbortSignal,
): Promise<LibraryItem | null> {
    return readLibraryItem(libraryItemId, authKey, signal, false);
}

export async function getLibraryItemForCreation(
    libraryItemId: string,
    authKey: string,
    signal?: AbortSignal,
): Promise<LibraryItem | null> {
    return readLibraryItem(libraryItemId, authKey, signal, true);
}

async function readLibraryItem(
    libraryItemId: string,
    authKey: string,
    signal: AbortSignal | undefined,
    requireExplicitAbsence: boolean,
): Promise<LibraryItem | null> {
    if (!libraryItemId.trim()) {
        throw new Error("Stremio library item id must be a non-empty string.");
    }

    if (!authKey.trim()) {
        throw new Error("Stremio auth key must be a non-empty string.");
    }

    const result = await requestStremio(
        "datastoreGet",
        {
            authKey,
            collection: "libraryItem",
            ids: [libraryItemId],
            ...(requireExplicitAbsence ? { all: false } : {}),
        },
        signal,
    );

    if (requireExplicitAbsence && (!Array.isArray(result) || result.length > 1)) {
        throw new Error("Stremio datastore did not return an explicit result for the requested item.");
    }
    const parsed = parseLibraryItem(result, libraryItemId);
    if (
        requireExplicitAbsence &&
        parsed &&
        (typeof parsed.removed !== "boolean" || typeof parsed.temp !== "boolean" || !parsed.state)
    ) {
        throw new Error("Stremio datastore returned an incomplete library item.");
    }
    appendApiLog({ direction: "parsed", method: "datastoreGet", libraryItemId, found: parsed !== null });
    return parsed;
}

function extractKeyFields(item: LibraryItem): Record<string, unknown> {
    const state =
        typeof item.state === "object" && item.state !== null && !Array.isArray(item.state)
            ? (item.state as Record<string, unknown>)
            : {};
    return {
        _id: item._id,
        _mtime: item._mtime,
        "state.timeOffset": state.timeOffset,
        "state.duration": state.duration,
        "state.season": state.season,
        "state.episode": state.episode,
        "state.lastWatched": state.lastWatched,
        "state.video_id": state.video_id,
    };
}

export async function putLibraryItem(item: LibraryItem, authKey: string, signal?: AbortSignal): Promise<void> {
    if (!item._id.trim()) {
        throw new Error("Stremio library item must include a non-empty _id.");
    }

    if (!authKey.trim()) {
        throw new Error("Stremio auth key must be a non-empty string.");
    }

    appendApiLog({ direction: "put", method: "datastorePut", itemKeyFields: extractKeyFields(item) });

    const result = await requestStremio(
        "datastorePut",
        {
            authKey,
            collection: "libraryItem",
            changes: [item],
        },
        signal,
    );
    if (!isRecord(result) || result.success !== true) {
        throw new Error("Stremio datastore did not return a successful write acknowledgement.");
    }
}
