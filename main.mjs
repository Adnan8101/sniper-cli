/**
 * Entry point.
 *
 * Startup order is deliberate: everything that has to be warm when a vanity
 * drops is brought up and confirmed BEFORE the gateway starts delivering
 * events. Connecting the gateway first would mean the first drop after boot
 * races an unwarmed connection pool.
 */
import config from './config.mjs';
import { log, colors as C } from './logger.mjs';
import { pool } from './h2pool.mjs';
import { connectDB } from './store.mjs';
import { hydrateFromDb, targets } from './targets.mjs';
import { refreshMfaToken, getMfaStatus } from './mfa.mjs';
import { connectGateway, disconnectGateway } from './gateway.mjs';
import { startApiServer } from './server.mjs';
import { startCli } from './cli.mjs';

process.title = 'sniper';

const MFA_BASE_INTERVAL_MS = 250_000;
const MFA_MAX_INTERVAL_MS = 30 * 60_000;
const MFA_GIVE_UP_AFTER = 5;

let mfaTimer = null;

/**
 * Re-schedules itself with exponential backoff. A flat interval would keep
 * retrying a failing solve against Discord's sensitive-action endpoint forever,
 * which is exactly the pattern that gets an account flagged.
 */
function scheduleMfaRefresh(delay = MFA_BASE_INTERVAL_MS) {
    clearTimeout(mfaTimer);
    mfaTimer = setTimeout(async () => {
        await refreshMfaToken();
        const { consecutiveFailures } = getMfaStatus();
        if (consecutiveFailures >= MFA_GIVE_UP_AFTER) {
            log.error('MFA has failed ' + consecutiveFailures + ' times in a row -- pausing automatic ' +
                'retries. Fix the password in config.json, then run "mfa" in the CLI.');
            return;
        }
        const next = Math.min(MFA_BASE_INTERVAL_MS * 2 ** consecutiveFailures, MFA_MAX_INTERVAL_MS);
        if (consecutiveFailures > 0) {
            log.warn('MFA backing off ' + Math.round(next / 1000) + 's after ' + consecutiveFailures + ' failure(s)');
        }
        scheduleMfaRefresh(next);
    }, delay);
    mfaTimer.unref();
}

function preflight() {
    const problems = [];
    if (!config.discordToken) problems.push('discordToken is empty in config.json -- nothing can authenticate');
    if (!config.guildId) problems.push('guildId is empty in config.json -- there is no guild to claim vanities onto');
    if (!config.password) problems.push('password is empty in config.json -- an MFA challenge could not be solved');
    for (const p of problems) log.warn('preflight: ' + p);
    return problems.length === 0;
}

async function main() {
    log.info(C.bold + C.cyan + 'Discord vanity sniper' + C.reset +
        '  node ' + process.version + '  host=' + config.discordHost);
    preflight();

    // 1. API server first, so the frontend can always reach us and show what
    //    is happening -- even while the pool is still warming or failing.
    startApiServer();

    // 2. Connection pool: this is the thing that must never be cold.
    log.info('Warming HTTP/2 pool (' + config.poolSize + ' connections)...');
    await pool.init();
    const p = pool.status();
    if (p.ready === 0) {
        log.error('No HTTP/2 connection could be established to ' + p.host + '. Claims will fail.');
    } else {
        log.info(C.green + p.ready + '/' + p.size + ' connections warm' + C.reset);
    }

    // 3. Persistence (optional, never blocking).
    await connectDB();
    await hydrateFromDb();
    log.info(targets.size + ' target(s) loaded and pre-built');

    // 4. Solve the MFA gate ahead of time so a claim never has to.
    await refreshMfaToken();

    // 5. Only now start receiving events: everything a claim needs is warm.
    
    connectGateway();
    scheduleMfaRefresh();

    log.info(C.green + C.bold + 'Sniper armed.' + C.reset);

    if (process.stdin.isTTY && !process.env.SNIPER_NO_CLI) {
        startCli();
    }
}

let shuttingDown = false;
function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('Received ' + signal + ', shutting down');
    clearTimeout(mfaTimer);
    try { disconnectGateway(); } catch {}
    try { pool.destroy(); } catch {}
    log.flushSync();
    setTimeout(() => process.exit(0), 250).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('uncaughtException', (err) => {
    log.error('Uncaught exception: ' + (err && err.stack ? err.stack : err));
});
process.on('unhandledRejection', (reason) => {
    log.error('Unhandled rejection: ' + (reason && reason.stack ? reason.stack : reason));
});

main().catch((e) => {
    log.error('Fatal startup error: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
