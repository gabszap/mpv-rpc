// Periodic bridge health and active Stremio profile checks.

import { bridgeState, checkServer, revokeChangedStremioProfile, syncBridgeConfig } from "./bridge-api.js";
import { log } from "./logging.js";
import { readActiveStremioProfile, sameStremioProfile } from "./profile-auth.js";
import { showBridgeConnectedToast } from "./toasts.js";

// ==================== BRIDGE CONNECTION POLLING ====================
// Polls the bridge health endpoint at a fixed interval.
// Shows a toast only on the offline -> online transition to avoid spam.
// The interval runs for the lifetime of the page.
let bridgePollInterval = null;
let profilePollInterval = null;

let wasBridgeOnline = false;
let lastProfile = null;

function checkLocalProfile() {
    const profile = readActiveStremioProfile();
    if (sameStremioProfile(profile, lastProfile)) return;
    lastProfile = profile;
    void revokeChangedStremioProfile();
}

function onProfileStorageChanged(event) {
    if (event.key === "profile" || event.key === null) checkLocalProfile();
}

async function pollBridge() {
    void revokeChangedStremioProfile();
    const poll = bridgePollInterval;
    const isOnline = await checkServer();
    if (bridgePollInterval !== poll) return;
    log(`[BridgePoll] Tick: isOnline=${isOnline}, wasBridgeOnline=${wasBridgeOnline}`);
    if (isOnline && !wasBridgeOnline) {
        showBridgeConnectedToast();
        void syncBridgeConfig();
    } else if (!isOnline) {
        bridgeState.syncedConfigJson = null;
    }
    wasBridgeOnline = isOnline;
}

export function startBridgePolling() {
    if (bridgePollInterval !== null) return;
    lastProfile = readActiveStremioProfile();
    window.addEventListener("storage", onProfileStorageChanged);
    window.addEventListener("focus", checkLocalProfile);
    profilePollInterval = setInterval(checkLocalProfile, 1000);
    bridgePollInterval = setInterval(pollBridge, 10000);
    void revokeChangedStremioProfile();

    const poll = bridgePollInterval;
    checkServer().then((isOnline) => {
        if (bridgePollInterval === poll) wasBridgeOnline = isOnline;
    });
}

export function stopBridgePolling() {
    window.removeEventListener("storage", onProfileStorageChanged);
    window.removeEventListener("focus", checkLocalProfile);
    clearInterval(profilePollInterval);
    clearInterval(bridgePollInterval);
    profilePollInterval = null;
    bridgePollInterval = null;
    lastProfile = null;
    wasBridgeOnline = false;
}
