import * as fs from "node:fs";
import * as path from "node:path";

export type StremioTokens = {
    authKey: string;
    profileId: string;
    sessionId: string;
    generation: string;
    savedAt: string;
};

const CONFIG_DIR = path.resolve(process.env.STREMIO_MPV_CONFIG_DIR || ".config");
const TOKEN_PATH = path.join(CONFIG_DIR, ".stremio_tokens.json");

export function getStremioAuth(): StremioTokens | null {
    try {
        const token = JSON.parse(fs.readFileSync(TOKEN_PATH, "utf-8")) as Record<string, unknown> | null;
        if (
            !token ||
            token.revoked === true ||
            typeof token.authKey !== "string" ||
            !token.authKey.trim() ||
            typeof token.profileId !== "string" ||
            !/^[\w.:-]{1,128}$/.test(token.profileId) ||
            typeof token.sessionId !== "string" ||
            !token.sessionId ||
            typeof token.generation !== "string" ||
            !token.generation ||
            typeof token.savedAt !== "string" ||
            !Number.isFinite(Date.parse(token.savedAt))
        ) {
            return null;
        }
        return {
            authKey: token.authKey.trim(),
            profileId: token.profileId,
            sessionId: token.sessionId,
            generation: token.generation,
            savedAt: token.savedAt,
        };
    } catch {
        return null;
    }
}
