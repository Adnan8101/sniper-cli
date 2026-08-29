#!/usr/bin/env node
import config from './config.mjs';
import { log, colors as C } from './logger.mjs';
import { pool } from './h2pool.mjs';
import { connectDB } from './store.mjs';
import { hydrateFromDb, targets, addTarget, normalizeVanity } from './targets.mjs';
import { refreshMfaToken, getMfaStatus } from './mfa.mjs';
import { connectGateway, disconnectGateway } from './gateway.mjs';
import { snipeLoop } from './claim.mjs';
import { startApiServer } from './server.mjs';
import { startCli } from './cli.mjs';

process.title = 'sniper';

const varg = process.argv[2] && !process.argv[2].startsWith('-')
    ? normalizeVanity(process.argv[2])
    : null;

const MFA_BASE_INTERVAL_MS = 250_000;
const MFA_MAX_INTERVAL_MS = 30 * 60_000;
const MFA_GIVE_UP_AFTER = 5;

let mfaTimer = null;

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
    const probs = [];
    if (!config.discordToken) probs.push('discordToken is empty in config.json -- nothing can authenticate');
    if (!config.guildId) probs.push('guildId is empty in config.json -- there is no guild to claim vanities onto');
    if (!config.password) probs.push('password is empty in config.json -- an MFA challenge could not be solved');
    for (const p of probs) log.warn('preflight: ' + p);
    return probs.length === 0;
}

async function main() {
    log.info(C.bold + C.cyan + 'Discord vanity sniper' + C.reset +
        '  node ' + process.version + '  host=' + config.discordHost);
    preflight();

    startApiServer();

    log.info('Warming HTTP/2 pool (' + config.poolSize + ' connections)...');
    await pool.init();
    const p = pool.status();
    if (p.ready === 0) {
        log.error('No HTTP/2 connection could be established to ' + p.host + '. Claims will fail.');
    } else {
        log.info(C.green + p.ready + '/' + p.size + ' connections warm' + C.reset);
    }

    await connectDB();
    await hydrateFromDb();
    log.info(targets.size + ' target(s) loaded and pre-built');

    await refreshMfaToken();

    connectGateway();
    scheduleMfaRefresh();

    log.info(C.green + C.bold + 'Sniper armed.' + C.reset);

    if (varg) {
        await runVanityLoop(varg);
        return;
    }

    if (process.stdin.isTTY && !process.env.SNIPER_NO_CLI) {
        startCli();
    }
}

async function runVanityLoop(vanity) {
    try { addTarget({ vanity }); } catch { }

    log.info(C.magenta + C.bold + 'Locked onto "' + vanity + '" -- firing continuously until claimed.' + C.reset);

    let att = 0;
    const stTimer = setInterval(() => {
        log.info(C.gray + att + ' attempt(s) so far, still trying "' + vanity + '"...' + C.reset);
    }, 5000);
    stTimer.unref();

    const res = await snipeLoop(vanity, config.guildId, {
        onAttempt: (r, n) => {
            att = n;
            if (!r.success && r.error && r.error !== 'rate_limited') {
                log.debug('attempt ' + n + ' -> ' + r.error);
            }
        }
    });
    clearInterval(stTimer);

    if (res.success) {
        log.info(C.green + C.bold + '*** CLAIMED ' + res.vanity + ' *** after ' +
            res.attempts + ' attempt(s) in ' + res.loopMs + 'ms' + C.reset);
    } else {
        log.error('Gave up on "' + vanity + '" after ' + res.attempts +
            ' attempt(s): ' + (res.error || 'unknown'));
    }

    shutdown('DONE');
}

let shuttingDown = false;
function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('Received ' + signal + ', shutting down');
    clearTimeout(mfaTimer);
    try { disconnectGateway(); } catch { }
    try { pool.destroy(); } catch { }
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
