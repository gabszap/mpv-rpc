// Periodic bridge health and active Stremio profile checks.

import { checkServer, revokeChangedStremioProfile } from "./bridge-api.js";
import { log } from "./logging.js";
import { showBridgeConnectedToast } from "./toasts.js";

// ==================== BRIDGE CONNECTION POLLING ====================
// Polls the bridge health endpoint at a fixed interval.
// Shows a toast only on the offline -> online transition to avoid spam.
// The interval runs for the lifetime of the page.
let bridgePollInterval = null;

let wasBridgeOnline = false;
function onProfileStorageChanged(event) {
    if (event.key === "profile" || event.key === null) void revokeChangedStremioProfile();
}

export function startBridgePolling() {
    if (bridgePollInterval) return; // already running
    window.addEventListener("storage", onProfileStorageChanged);
    void revokeChangedStremioProfile();

    // Seed the initial state BEFORE starting the interval to avoid a race
    // where the first tick fires before we know the true online state.
    checkServer().then((isOnline) => {
        wasBridgeOnline = isOnline;
        log(`[BridgePoll] Initial seed: isOnline=${isOnline}, wasBridgeOnline=${wasBridgeOnline}`);

        bridgePollInterval = setInterval(async () => {
            void revokeChangedStremioProfile();
            const isOnline = await checkServer();
            log(`[BridgePoll] Tick: isOnline=${isOnline}, wasBridgeOnline=${wasBridgeOnline}`);
            if (isOnline && !wasBridgeOnline) {
                // Transition: offline -> online
                log("[BridgePoll] Detected offline -> online transition, showing toast");
                showBridgeConnectedToast();
            }
            wasBridgeOnline = isOnline;
        }, 10000);
    });
}

export function stopBridgePolling() {
    window.removeEventListener("storage", onProfileStorageChanged);
    if (bridgePollInterval) {
        clearInterval(bridgePollInterval);
        bridgePollInterval = null;
    }
}
