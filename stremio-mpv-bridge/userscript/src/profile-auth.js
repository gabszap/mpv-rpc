export function readActiveStremioProfile() {
    try {
        const profile = JSON.parse(localStorage.getItem("profile") || "null");
        const authKey = profile?.auth?.key;
        const profileId = profile?.auth?.user?._id;
        if (
            typeof authKey !== "string" ||
            !authKey.trim() ||
            authKey.trim() === (typeof profile.masterKey === "string" ? profile.masterKey.trim() : null) ||
            typeof profileId !== "string" ||
            !/^[\w.:-]{1,128}$/.test(profileId)
        ) {
            return null;
        }
        return { authKey: authKey.trim(), profileId };
    } catch {
        return null;
    }
}

export function sameStremioProfile(first, second) {
    return first?.authKey === second?.authKey && first?.profileId === second?.profileId;
}

export async function fingerprintStremioProfile(profile) {
    if (!profile) return null;
    const bytes = new TextEncoder().encode(JSON.stringify([profile.profileId, profile.authKey]));
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
