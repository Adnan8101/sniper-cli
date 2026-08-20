/**
 * Interactive control CLI.
 */
import * as readline from 'node:readline/promises';
import config, { redactedConfig } from './config.mjs';
import { log, colors as C } from './logger.mjs';
import { pool } from './h2pool.mjs';
import { getMfaStatus, refreshMfaToken } from './mfa.mjs';
import { getGatewayStatus } from './gateway.mjs';
import { claim, preparedCount } from './claim.mjs';
import { dbReady, fetchLogs } from './store.mjs';
import {
    addTarget, removeTarget, toggleTarget, listTargets, activeCount, targets, guildVanity
} from './targets.mjs';

const yn = (v) => (v ? C.green + 'YES' + C.reset : C.red + 'NO' + C.reset);

function statusColor(s) {
    switch (s) {
        case 'MONITORING': return C.blue + s + C.reset;
        case 'CLAIMED': return C.green + s + C.reset;
        case 'PAUSED': return C.gray + s + C.reset;
        case 'FAILED': return C.red + s + C.reset;
        case 'SUCCESS': return C.green + s + C.reset;
        default: return s;
    }
}

function help() {
    console.log(C.cyan + '\nCommands:' + C.reset);
    console.log('  status                             engine + connection status');
    console.log('  pool                               HTTP/2 connection detail and RTTs');
    console.log('  list                               list targets');
    console.log('  guilds                             guilds we can see, and their vanities');
    console.log('  add <vanity> [guildId]             add a target');
    console.log('  remove <vanity>                    remove a target');
    console.log('  toggle <vanity>                    pause/resume a target');
    console.log('  snipe <vanity>                     fire a claim right now');
    console.log('  mfa                                force an MFA refresh');
    console.log('  logs [n]                           recent log entries');
    console.log('  config                             show config (secrets masked)');
    console.log('  loglevel <trace|debug|info|warn>   change verbosity');
    console.log('  clear | help | exit\n');
}

function cmdStatus() {
    const gw = getGatewayStatus();
    const mfa = getMfaStatus();
    const p = pool.status();
    console.log(C.cyan + '\n=== engine ===' + C.reset);
    console.log('  HTTP/2 pool      ' + yn(p.ready > 0) + '  ' + p.ready + '/' + p.size +
        ' ready to ' + p.host + '  rtt=[' + p.rtts.map(r => (r == null ? '-' : r + 'ms')).join(', ') + ']');
    console.log('  Gateway          ' + yn(gw.connected) +
        (gw.heartbeatLatencyMs != null ? '  heartbeat=' + gw.heartbeatLatencyMs.toFixed(1) + 'ms' : '') +
        (gw.resumable ? '  (resumable)' : ''));
    console.log('  MFA              ' + yn(mfa.ready) + '  status=' + mfa.status +
        '  token=' + (mfa.hasToken ? 'held' : 'none'));
    console.log('  Database         ' + yn(dbReady()));
    console.log('  Claim guild      ' + (config.guildId || C.yellow + 'NOT CONFIGURED' + C.reset));
    console.log('  Targets          ' + activeCount() + ' monitoring / ' + targets.size + ' total' +
        '  (' + preparedCount() + ' requests pre-built)');
    console.log('  Visible guilds   ' + guildVanity.size + ' holding a vanity');
    console.log('  Uptime           ' + Math.floor(process.uptime()) + 's\n');
    if (p.rateLimit.remaining != null) {
        console.log('  rate limit remaining=' + p.rateLimit.remaining +
            ' resetAfter=' + p.rateLimit.resetAfter + 's bucket=' + p.rateLimit.bucket + '\n');
    }
}

function cmdPool() {
    const p = pool.status();
    console.log(C.cyan + '\n=== HTTP/2 pool -> ' + p.host + ' ===' + C.reset);
    pool.conns.forEach((c) => {
        console.log('  #' + c.index +
            '  ' + (c.ready ? C.green + 'READY ' + C.reset : C.red + 'DOWN  ' + C.reset) +
            '  ip=' + (c.ip || 'dns') +
            '  rtt=' + (c.rtt == null ? '-' : c.rtt.toFixed(2) + 'ms') +
            '  ticket=' + (c.tlsTicket ? 'cached' : 'none') +
            '  up=' + (c.openedAt ? Math.floor((Date.now() - c.openedAt) / 1000) + 's' : '-'));
    });
    console.log('');
}

function cmdList() {
    const rows = listTargets();
    if (!rows.length) { console.log(C.gray + 'No targets configured.' + C.reset); return; }
    console.log(C.cyan + '\n' + 'VANITY'.padEnd(24) + 'STATUS'.padEnd(14) +
        'GUILD'.padEnd(22) + 'CLAIMED' + C.reset);
    for (const t of rows) {
        console.log(
            t.vanity.padEnd(24) +
            statusColor(t.status.padEnd(14)) +
            String(t.guildId || '-').padEnd(22) +
            (t.claimedAt ? new Date(t.claimedAt).toLocaleString() : '-')
        );
    }
    console.log('');
}

function cmdGuilds() {
    if (!guildVanity.size) { console.log(C.gray + 'No guild vanities known yet.' + C.reset); return; }
    console.log(C.cyan + '\n' + 'GUILD ID'.padEnd(22) + 'VANITY'.padEnd(24) + 'TARGETED' + C.reset);
    for (const [gid, v] of guildVanity) {
        console.log(gid.padEnd(22) + v.padEnd(24) + (targets.has(v) ? C.green + 'yes' + C.reset : '-'));
    }
    console.log('');
}

async function cmdSnipe(args) {
    const [vanity] = args;
    if (!vanity) { console.log(C.yellow + 'Usage: snipe <vanity>' + C.reset); return; }
    const r = await claim(vanity, undefined, 'cli');
    if (r.success) {
        console.log(C.green + 'CLAIMED ' + r.vanity + C.reset +
            '  roundTrip=' + r.roundTripMs + 'ms  ttfb=' + r.ttfbMs + 'ms  dispatch=' + r.dispatchMs + 'ms');
    } else {
        console.log(C.red + 'FAILED ' + (r.vanity || '') + C.reset + '  ' +
            (r.error || (r.data && r.data.message) || 'unknown') +
            '  roundTrip=' + (r.roundTripMs == null ? '-' : r.roundTripMs + 'ms') +
            '  dispatch=' + (r.dispatchMs == null ? '-' : r.dispatchMs + 'ms'));
    }
}

async function cmdLogs(args) {
    const n = Number(args[0]) || 10;
    const rows = await fetchLogs(n);
    if (!rows.length) { console.log(C.gray + 'No logs yet.' + C.reset); return; }
    console.log(C.cyan + '\nLast ' + rows.length + ' entries:' + C.reset);
    for (const l of rows) {
        console.log('[' + new Date(l.timestamp).toLocaleTimeString() + '] ' +
            String(l.type).padEnd(15) + ' ' + statusColor(l.status) + '  ' +
            (l.vanity || '') + (l.elapsedTime ? ' (' + l.elapsedTime + 'ms)' : ''));
    }
    console.log('');
}

function cmdConfig() {
    const c = redactedConfig();
    console.log(C.cyan + '\n=== config ===' + C.reset);
    for (const [k, v] of Object.entries(c)) console.log('  ' + k.padEnd(16) + String(v));
    console.log('');
}

export async function startCli() {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    console.log(C.green + '\nSniper ready. Type "help" for commands.' + C.reset);
    help();

    for (;;) {
        let line;
        try { line = await rl.question(C.magenta + 'sniper> ' + C.reset); }
        catch { break; }

        const parts = line.trim().split(/\s+/).filter(Boolean);
        if (!parts.length) continue;
        const cmd = parts[0].toLowerCase();
        const args = parts.slice(1);

        try {
            switch (cmd) {
                case 'help': help(); break;
                case 'status': cmdStatus(); break;
                case 'pool': cmdPool(); break;
                case 'list': case 'targets': cmdList(); break;
                case 'guilds': cmdGuilds(); break;
                case 'add': {
                    if (!args[0]) { console.log(C.yellow + 'Usage: add <vanity> [guildId]' + C.reset); break; }
                    const rec = addTarget({ vanity: args[0], guildId: args[1] });
                    console.log(C.green + 'Added ' + rec.vanity + C.reset);
                    break;
                }
                case 'remove': {
                    const rec = removeTarget(args[0]);
                    console.log(rec ? C.green + 'Removed ' + rec.vanity + C.reset
                        : C.red + 'No such target' + C.reset);
                    break;
                }
                case 'toggle': {
                    const rec = toggleTarget(args[0]);
                    console.log(rec ? rec.vanity + ' is now ' + rec.status : C.red + 'No such target' + C.reset);
                    break;
                }
                case 'snipe': await cmdSnipe(args); break;
                case 'mfa': {
                    const okd = await refreshMfaToken();
                    console.log(okd ? C.green + 'MFA refreshed' + C.reset : C.red + 'MFA refresh failed' + C.reset);
                    break;
                }
                case 'logs': await cmdLogs(args); break;
                case 'config': cmdConfig(); break;
                case 'loglevel': log.setLevel(args[0]); console.log('log level = ' + args[0]); break;
                case 'clear': console.clear(); break;
                case 'exit': case 'quit':
                    console.log(C.yellow + 'Shutting down...' + C.reset);
                    rl.close();
                    process.emit('SIGINT');
                    return;
                default:
                    console.log(C.red + 'Unknown command: ' + cmd + C.reset + ' (try "help")');
            }
        } catch (e) {
            console.log(C.red + 'Command error: ' + e.message + C.reset);
        }
    }
    rl.close();
}
