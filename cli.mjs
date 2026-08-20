import * as readline from 'node:readline/promises';
import colors from 'colors';
import config from './config.mjs';
import { TargetModel, LogModel, getDbStatus } from './db.mjs';
import { sessionManager } from './sessionManager.mjs';
import { getMfaStatus, refreshMfaToken } from './mfa.mjs';
import { getGatewayStatus } from './gateway.mjs';
import { vanityUpdate } from './vanity.mjs';

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;

function fmtBool(v) {
    return v ? colors.green('YES') : colors.red('NO');
}

function statusColor(s) {
    switch (s) {
        case 'MONITORING': return colors.blue(s);
        case 'CLAIMED': return colors.green(s);
        case 'PAUSED': return colors.gray(s);
        case 'FAILED': return colors.red(s);
        case 'SUCCESS': return colors.green(s);
        default: return s;
    }
}

async function resolveTarget(idOrVanity) {
    if (OBJECT_ID_RE.test(idOrVanity)) {
        const byId = await TargetModel.findById(idOrVanity);
        if (byId) return byId;
    }
    return TargetModel.findOne({ vanity: idOrVanity.toLowerCase() });
}

function cmdHelp() {
    console.log(colors.cyan('\nAvailable commands:'));
    console.log('  status                               Show engine/connection status');
    console.log('  list | targets                       List all vanity targets');
    console.log('  add <vanity> [guildId] [priority]    Add a new target');
    console.log('  remove <vanity|id>                   Remove a target');
    console.log('  toggle <vanity|id>                   Pause/resume monitoring a target');
    console.log('  snipe <vanity>                       Manually attempt to claim a vanity now');
    console.log('  mfa                                  Force an MFA token refresh');
    console.log('  logs [n]                             Show the last n log entries (default 10)');
    console.log('  config                               Show current config (secrets masked)');
    console.log('  clear                                Clear the screen');
    console.log('  help                                 Show this help');
    console.log('  exit | quit                           Shut down the engine and exit\n');
}

async function cmdStatus() {
    let activeTargets = 0;
    let totalTargets = 0;
    if (getDbStatus()) {
        activeTargets = await TargetModel.countDocuments({ status: 'MONITORING' });
        totalTargets = await TargetModel.countDocuments();
    }
    const gw = getGatewayStatus();
    const mfa = getMfaStatus();

    console.log(colors.cyan('\n=== Engine Status ==='));
    console.log(`DB Connected:      ${fmtBool(getDbStatus())}`);
    console.log(`HTTP/2 Session:    ${fmtBool(sessionManager.getStatus().connected)}`);
    console.log(`Gateway Connected: ${fmtBool(gw.connected)}  (${gw.guildsCount} vanity/vanities monitored)`);
    console.log(`MFA Ready:         ${fmtBool(mfa.ready)}  status=${mfa.status}`);
    console.log(`Target Guild:      ${config.guildId || 'Not Configured'}`);
    console.log(`Targets:           ${activeTargets} monitoring / ${totalTargets} total`);
    console.log(`Uptime:            ${Math.floor(process.uptime())}s\n`);
}

async function cmdList() {
    if (!getDbStatus()) {
        console.log(colors.red('DB not connected - cannot list targets.'));
        return;
    }
    const targets = await TargetModel.find().sort({ createdAt: -1 });
    if (!targets.length) {
        console.log(colors.gray('No targets configured.'));
        return;
    }
    const W = { vanity: 22, status: 22, priority: 10, guild: 22 };
    console.log(colors.cyan(
        '\n' + 'VANITY'.padEnd(W.vanity) + 'STATUS'.padEnd(W.status) + 'PRIORITY'.padEnd(W.priority) + 'GUILD'.padEnd(W.guild) + 'CLAIMED'
    ));
    for (const t of targets) {
        const row =
            t.vanity.padEnd(W.vanity) +
            statusColor(t.status.padEnd(W.status)) +
            t.priority.padEnd(W.priority) +
            (t.guildId || '-').padEnd(W.guild) +
            (t.claimedAt ? new Date(t.claimedAt).toLocaleString() : '-');
        console.log(row);
    }
    console.log('');
}

async function cmdAdd(args) {
    const [rawVanity, guildId, priority] = args;
    if (!rawVanity) {
        console.log(colors.yellow('Usage: add <vanity> [guildId] [priority]'));
        return;
    }
    if (!getDbStatus()) {
        console.log(colors.red('DB not connected - cannot add targets.'));
        return;
    }
    const cleanVanity = rawVanity.replace(/^(https?:\/\/)?(discord\.gg\/)?/, '').trim().toLowerCase();
    const existing = await TargetModel.findOne({ vanity: cleanVanity });
    if (existing) {
        console.log(colors.red(`Target "${cleanVanity}" already exists.`));
        return;
    }
    const created = await TargetModel.create({
        vanity: cleanVanity,
        guildId: guildId || config.guildId,
        priority: (priority || 'HIGH').toUpperCase(),
        status: 'MONITORING'
    });
    console.log(colors.green(`Added target: ${created.vanity} (priority=${created.priority})`));
}

async function cmdRemove(args) {
    const [idOrVanity] = args;
    if (!idOrVanity) {
        console.log(colors.yellow('Usage: remove <vanity|id>'));
        return;
    }
    if (!getDbStatus()) {
        console.log(colors.red('DB not connected - cannot remove targets.'));
        return;
    }
    const target = await resolveTarget(idOrVanity);
    if (!target) {
        console.log(colors.red(`No target found matching "${idOrVanity}".`));
        return;
    }
    await TargetModel.findByIdAndDelete(target._id);
    console.log(colors.green(`Removed target: ${target.vanity}`));
}

async function cmdToggle(args) {
    const [idOrVanity] = args;
    if (!idOrVanity) {
        console.log(colors.yellow('Usage: toggle <vanity|id>'));
        return;
    }
    if (!getDbStatus()) {
        console.log(colors.red('DB not connected - cannot toggle targets.'));
        return;
    }
    const target = await resolveTarget(idOrVanity);
    if (!target) {
        console.log(colors.red(`No target found matching "${idOrVanity}".`));
        return;
    }
    target.status = target.status === 'MONITORING' ? 'PAUSED' : 'MONITORING';
    target.updatedAt = new Date();
    await target.save();
    console.log(colors.green(`${target.vanity} is now ${target.status}`));
}

async function cmdSnipe(args) {
    const [vanity] = args;
    if (!vanity) {
        console.log(colors.yellow('Usage: snipe <vanity>'));
        return;
    }
    console.log(colors.cyan(`Firing manual snipe for "${vanity}"...`));
    const result = await vanityUpdate(vanity);
    if (result.success) {
        console.log(colors.green(`SUCCESS - claimed "${result.vanity}" in ${result.elapsedTime}ms`));
    } else {
        console.log(colors.red(`FAILED: ${JSON.stringify(result)}`));
    }
}

async function cmdMfa() {
    console.log(colors.cyan('Refreshing MFA token...'));
    const success = await refreshMfaToken();
    console.log(success ? colors.green('MFA refreshed successfully.') : colors.red('MFA refresh failed.'));
    const status = getMfaStatus();
    console.log(`status=${status.status} ready=${status.ready} consecutiveFailures=${status.consecutiveFailures}`);
}

async function cmdLogs(args) {
    const n = parseInt(args[0], 10) || 10;
    if (!getDbStatus()) {
        console.log(colors.red('DB not connected - cannot show logs.'));
        return;
    }
    const logs = await LogModel.find().sort({ timestamp: -1 }).limit(n);
    if (!logs.length) {
        console.log(colors.gray('No logs yet.'));
        return;
    }
    console.log(colors.cyan(`\nLast ${logs.length} log(s):`));
    for (const l of logs) {
        const ts = new Date(l.timestamp).toLocaleString();
        const elapsed = l.elapsedTime ? `(${l.elapsedTime}ms)` : '';
        console.log(`[${ts}] ${l.type.padEnd(16)} ${statusColor(l.status)}  ${l.vanity || ''} ${elapsed}`);
    }
    console.log('');
}

function cmdConfig() {
    console.log(colors.cyan('\n=== Current Config ==='));
    console.log(`discordHost: ${config.discordHost}`);
    console.log(`guildId:     ${config.guildId || '(not set)'}`);
    console.log(`webhook:     ${config.webhook && config.webhook !== 'WEBHOOK URL' ? '(configured)' : '(not set)'}`);
    console.log(`gatewayUrl:  ${config.gatewayUrl}`);
    console.log(`hasToken:    ${!!config.discordToken && config.discordToken !== 'USER TOKEN'}`);
    console.log(`hasPassword: ${!!config.password && config.password !== 'USER PASSWORD'}\n`);
}

export async function startCli() {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

    console.log(colors.green('\nSniper engine is up. Type "help" for commands.'));
    cmdHelp();

    while (true) {
        let line;
        try {
            line = await rl.question(colors.magenta('sniper> '));
        } catch {
            break;
        }

        const [cmdRaw, ...args] = line.trim().split(/\s+/).filter(Boolean);
        if (!cmdRaw) continue;
        const cmd = cmdRaw.toLowerCase();

        try {
            switch (cmd) {
                case 'help':
                    cmdHelp();
                    break;
                case 'status':
                    await cmdStatus();
                    break;
                case 'list':
                case 'targets':
                    await cmdList();
                    break;
                case 'add':
                    await cmdAdd(args);
                    break;
                case 'remove':
                    await cmdRemove(args);
                    break;
                case 'toggle':
                    await cmdToggle(args);
                    break;
                case 'snipe':
                    await cmdSnipe(args);
                    break;
                case 'mfa':
                    await cmdMfa();
                    break;
                case 'logs':
                    await cmdLogs(args);
                    break;
                case 'config':
                    cmdConfig();
                    break;
                case 'clear':
                    console.clear();
                    break;
                case 'exit':
                case 'quit':
                    console.log(colors.yellow('Shutting down...'));
                    rl.close();
                    process.exit(0);
                    break;
                default:
                    console.log(colors.red(`Unknown command: "${cmd}". Type "help" for a list.`));
            }
        } catch (e) {
            console.log(colors.red(`Command error: ${e.message}`));
        }
    }

    rl.close();
}
