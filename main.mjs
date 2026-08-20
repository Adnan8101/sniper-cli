import colors from 'colors';
import { connectDB } from './db.mjs';
import { sessionManager } from './sessionManager.mjs';
import { refreshMfaToken, getMfaStatus } from './mfa.mjs';
import { connectWebSocket } from './gateway.mjs';
import { startApiServer } from './server.mjs';
import { startCli } from './cli.mjs';

console.log(colors.cyan("=== Discord Vanity Sniper (Moon Sniper) ==="));
console.log(colors.gray("Connecting to Database & Starting API Server..."));

const MFA_BASE_INTERVAL_MS = 250 * 1000;
const MFA_MAX_INTERVAL_MS = 30 * 60 * 1000; // 30 min cap
const MFA_GIVE_UP_AFTER_FAILURES = 5;

/**
 * Re-schedules itself with exponential backoff on failure instead of a flat
 * setInterval. A flat interval kept retrying a failing MFA solve every 250s
 * indefinitely, which repeatedly hits Discord's sensitive-action endpoint
 * with the same bad credential and risks the account getting flagged for
 * automated abuse. After MFA_GIVE_UP_AFTER_FAILURES in a row, it stops
 * entirely and waits for a manual POST /api/mfa/refresh once the underlying
 * credential/account issue is fixed.
 */
function scheduleMfaRefresh() {
    setTimeout(async () => {
        await refreshMfaToken();
        const { consecutiveFailures } = getMfaStatus();

        if (consecutiveFailures >= MFA_GIVE_UP_AFTER_FAILURES) {
            console.error(colors.red(
                `MFA failed ${consecutiveFailures} times in a row — pausing automatic retries. ` +
                `Fix the credentials/2FA secret, then call POST /api/mfa/refresh manually.`
            ));
            return;
        }

        const delay = Math.min(MFA_BASE_INTERVAL_MS * 2 ** consecutiveFailures, MFA_MAX_INTERVAL_MS);
        if (consecutiveFailures > 0) {
            console.log(colors.yellow(`MFA refresh backing off ${Math.round(delay / 1000)}s after ${consecutiveFailures} failure(s).`));
        }
        scheduleMfaRefresh.delay = delay;
        scheduleMfaRefresh();
    }, scheduleMfaRefresh.delay ?? MFA_BASE_INTERVAL_MS);
}

let cliStarted = false;

async function initialize() {
    try {
        // Connect to MongoDB
        await connectDB();

        // Start API Server for Frontend Connection
        startApiServer(3001);

        // Pre-auth MFA Token
        await refreshMfaToken();
        console.log(colors.green("Startup operations completed, sniper backend active!"));

        // Connect Gateway WebSocket
        connectWebSocket();

        // Set maintenance intervals
        scheduleMfaRefresh();
        setInterval(() => sessionManager.request("HEAD", "/").catch(() => {}), 3600000);

        // Interactive CLI (started once, even if initialize() is later retried)
        if (!cliStarted) {
            cliStarted = true;
            startCli();
        }
    } catch (error) {
        console.error(colors.red("Başlatma hatası:", error));
        setTimeout(initialize, 5000);
    }
}

initialize();
process.title = "moonoffical";
process.on('uncaughtException', (err) => {
    console.error(colors.red('Beklenmeyen hata:', err));
});
process.on('unhandledRejection', (reason) => {
    console.error(colors.red('İşlenmeyen Promise reddi:', reason));
});
