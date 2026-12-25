import { afterEach, expect, it, vi } from "vitest";
import {
    fingerprintStremioProfile,
    readActiveStremioProfile,
} from "../stremio-mpv-bridge/userscript/src/profile-auth.js";

afterEach(() => vi.unstubAllGlobals());

it("takes the active sub-profile credential and leaves the master key alone", () => {
    vi.stubGlobal("localStorage", {
        getItem: () =>
            JSON.stringify({
                auth: { key: "child-token", user: { _id: "child-profile", parent_id: "master-profile" } },
                masterKey: "master-token",
            }),
    });
    expect(readActiveStremioProfile()).toEqual({ authKey: "child-token", profileId: "child-profile" });
});

it.each([
    { auth: null, masterKey: "master-token" },
    { auth: { key: "anonymous-token", user: {} } },
    {
        auth: { key: "master-token", user: { _id: "child-profile", parent_id: "master-profile" } },
        masterKey: "master-token",
    },
])("returns no writable profile when active credential identity is missing or ambiguous", (profile) => {
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify(profile) });
    expect(readActiveStremioProfile()).toBeNull();
});

it("revokes a playback registered by another tab after the browser changes profiles", async () => {
    let browserProfile = { auth: { key: "token-a", user: { _id: "profile-a" } } };
    const playback = {
        sessionId: "test-session",
        fingerprint: await fingerprintStremioProfile({ authKey: "token-a", profileId: "profile-a" }),
    };
    const monitorId = "3b76e172-9ba7-4c29-821b-7013fd833d10";
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify(browserProfile) });
    const settings = new Map<string, string | number>([
        ["configVersion", 2],
        ["mpv-rpc-profile-monitor", monitorId],
    ]);
    vi.stubGlobal("GM_getValue", (key: string, defaultValue: unknown) => settings.get(key) ?? defaultValue);
    const request = vi.fn(
        (options: {
            url: string;
            data: string;
            onload: (response: { status: number; responseText: string }) => void;
        }) => {
            const body = JSON.parse(options.data);
            const result = options.url.endsWith("/profile")
                ? { sessionId: body.fingerprint === playback.fingerprint ? null : playback.sessionId }
                : { success: true };
            options.onload({ status: 200, responseText: JSON.stringify(result) });
        },
    );
    vi.stubGlobal("GM_xmlhttpRequest", request);
    const { revokeChangedStremioProfile } = await import("../stremio-mpv-bridge/userscript/src/bridge-api.js");

    await revokeChangedStremioProfile();
    expect(request).toHaveBeenCalledTimes(1);
    browserProfile = { auth: { key: "token-b", user: { _id: "profile-b" } } };
    await revokeChangedStremioProfile();
    const newFingerprint = await fingerprintStremioProfile({ authKey: "token-b", profileId: "profile-b" });
    expect(request).toHaveBeenCalledWith(
        expect.objectContaining({
            url: "http://localhost:9632/playback/revoke-auth",
            data: JSON.stringify({ sessionId: "test-session", monitorId, fingerprint: newFingerprint }),
        }),
    );
});

it("checks again when logout happens during an in-flight profile check", async () => {
    let signedIn = true;
    const monitorId = "3b76e172-9ba7-4c29-821b-7013fd833d10";
    vi.stubGlobal("localStorage", {
        getItem: () => (signedIn ? JSON.stringify({ auth: { key: "token-a", user: { _id: "profile-a" } } }) : null),
    });
    vi.stubGlobal("GM_getValue", (key: string, fallback: unknown) =>
        key === "mpv-rpc-profile-monitor" ? monitorId : key === "configVersion" ? 2 : fallback,
    );
    type Response = { status: number; responseText: string };
    let finishCheck!: (value: Response) => void;
    const request = vi.fn((options: { url: string; data: string; onload: (value: Response) => void }) => {
        if (JSON.parse(options.data).fingerprint !== null) {
            finishCheck = options.onload;
        } else {
            options.onload({ status: 200, responseText: '{"sessionId":"test-session","success":true}' });
        }
    });
    vi.stubGlobal("GM_xmlhttpRequest", request);
    const { revokeChangedStremioProfile } = await import("../stremio-mpv-bridge/userscript/src/bridge-api.js");

    const first = revokeChangedStremioProfile();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    signedIn = false;
    const logout = revokeChangedStremioProfile();
    finishCheck({ status: 200, responseText: '{"sessionId":null}' });
    await Promise.all([first, logout]);

    expect(request).toHaveBeenCalledWith(
        expect.objectContaining({
            url: "http://localhost:9632/playback/revoke-auth",
            data: JSON.stringify({ sessionId: "test-session", monitorId, fingerprint: null }),
        }),
    );
});
