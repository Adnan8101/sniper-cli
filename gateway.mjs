import WebSocket from 'ws';
import config, { headers as staticHeaders } from './config.mjs';
import { log, colors as C } from './logger.mjs';
import { fireSync, getPrepared } from './claim.mjs';
import { targets, guildVanity, trackedGuildIds, noteGuildVanity } from './targets.mjs';
import { recordEvent } from './store.mjs';

const now = () => process.hrtime.bigint();

const N_OP = Buffer.from('"op":');
const N_S = Buffer.from('"s":');
const N_GUILD_UPDATE = Buffer.from('"t":"GUILD_UPDATE"');
const N_READY = Buffer.from('"t":"READY"');
const N_RESUMED = Buffer.from('"t":"RESUMED"');
const N_VANITY = Buffer.from('"vanity_url_code":');

const FATAL_CLOSE = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

let ws = null;
let connected = false;
let heartbeatTimer = null;
let lastSequence = null;
let sessionId = null;
let resumeUrl = null;
let awaitingAck = false;
let reconnectTimer = null;
let backoff = 1000;
let lastAckLatency = null;
let identifiedAt = null;
let closing = false;

export function getGatewayStatus() {
    return {
        connected,
        guildsCount: guildVanity.size,
        sessionId: sessionId ? sessionId.slice(0, 8) + '...' : null,
        resumable: !!sessionId,
        heartbeatLatencyMs: lastAckLatency,
        upSince: identifiedAt
    };
}

function intAfter(buf, needle) {
    const i = buf.indexOf(needle);
    if (i === -1) return null;
    let p = i + needle.length;
    let n = 0;
    let seen = false;
    while (p < buf.length) {
        const c = buf[p];
        if (c >= 0x30 && c <= 0x39) { n = n * 10 + (c - 0x30); seen = true; p++; }
        else break;
    }
    return seen ? n : null;
}

function vanityFrom(buf) {
    const i = buf.indexOf(N_VANITY);
    if (i === -1) return undefined;
    let p = i + N_VANITY.length;
    while (p < buf.length && buf[p] === 0x20) p++;
    if (buf[p] === 0x6e) return null;
    if (buf[p] !== 0x22) return undefined;
    p++;
    const end = buf.indexOf(0x22, p);
    if (end === -1) return undefined;
    return buf.toString('utf8', p, end);
}

export function connectGateway() {
    if (!config.discordToken) {
        log.warn('No Discord token configured -- gateway idle');
        return;
    }
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    closing = false;

    if (ws) {
        try { ws.removeAllListeners(); ws.terminate(); } catch { }
        ws = null;
    }

    const cr = !!(sessionId && lastSequence !== null);
    const base = cr && resumeUrl ? resumeUrl : (config.gatewayUrl || 'wss://gateway.discord.gg');
    const url = base + (base.indexOf('?') === -1 ? '?' : '&') + 'v=10&encoding=json';

    log.info('Gateway connecting' + (cr ? ' (RESUME)' : ' (IDENTIFY)') + ' -> ' + base);

    ws = new WebSocket(url, {
        headers: {
            'User-Agent': staticHeaders['user-agent'],
            'Origin': 'https://' + config.discordHost
        },
        handshakeTimeout: 15000,

        perMessageDeflate: false,

        skipUTF8Validation: true
    });

    ws.on('open', () => {
        connected = true;
        backoff = 1000;
        log.info(C.green + 'Gateway socket open' + C.reset);
    });

    ws.on('message', onMessage);

    ws.on('close', (code, reason) => {
        connected = false;
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
        const text = reason ? reason.toString() : '';
        if (FATAL_CLOSE.has(code)) {
            log.error('Gateway closed FATALLY (' + code + ' ' + text + ') -- session cannot be resumed');
            sessionId = null;
            lastSequence = null;
            if (code === 4004) {
                log.error('4004 = authentication failed. The Discord token is invalid.');
                return;
            }
        } else {
            log.warn('Gateway closed (' + code + ' ' + text + ') -- will reconnect' +
                (sessionId ? ' and resume' : ''));
        }
        if (!closing) scheduleReconnect();
    });

    ws.on('error', (err) => {
        connected = false;
        log.warn('Gateway error: ' + (err.message || err));
        try { ws.terminate(); } catch { }
    });
}

function scheduleReconnect() {
    if (reconnectTimer) return;
    const delay = backoff;
    backoff = Math.min(backoff * 2, 30000);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectGateway();
    }, delay);
}

function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify(obj)); } catch (e) { log.warn('Gateway send failed: ' + e.message); }
    }
}

function identify() {
    send({
        op: 2,
        d: {
            token: config.discordToken,
            capabilities: 30717,
            properties: {
                os: config.os || 'Windows',
                browser: config.browser || 'Firefox',
                device: config.device || ''
            },
            compress: false,
            presence: { status: 'online', since: 0, activities: [], afk: false }
        }
    });
}

function resume() {
    send({ op: 6, d: { token: config.discordToken, session_id: sessionId, seq: lastSequence } });
}

function startHeartbeat(ms) {
    clearInterval(heartbeatTimer);
    awaitingAck = false;
    let sentAt = 0n;

    const beat = () => {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        if (awaitingAck) {

            log.error('Heartbeat not ACKed -- connection is dead, forcing reconnect');
            awaitingAck = false;
            try { ws.terminate(); } catch { }
            return;
        }
        awaitingAck = true;
        sentAt = now();
        send({ op: 1, d: lastSequence });
    };

    const fd = Math.floor(ms * Math.random());
    setTimeout(() => {
        beat();
        heartbeatTimer = setInterval(beat, ms);
        heartbeatTimer.unref();
    }, fd).unref();

    onAck = () => {
        awaitingAck = false;
        lastAckLatency = Number(now() - sentAt) / 1e6;
    };
}

let onAck = () => { };

function onMessage(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);

    const op = intAfter(buf, N_OP);

    if (op === 0) {
        const s = intAfter(buf, N_S);
        if (s !== null) lastSequence = s;

        if (buf.indexOf(N_GUILD_UPDATE) !== -1) {
            onGuildUpdate(buf);
            return;
        }
        if (buf.indexOf(N_READY) !== -1) { onReady(buf); return; }
        if (buf.indexOf(N_RESUMED) !== -1) {
            log.info(C.green + 'Gateway RESUMED' + C.reset + ' at seq ' + lastSequence);
            return;
        }

        return;
    }

    switch (op) {
        case 11:
            onAck();
            return;
        case 10: {
            let pl;
            try { pl = JSON.parse(buf.toString()); } catch { return; }
            const interval = pl.d.heartbeat_interval;
            log.info('Gateway hello, heartbeat every ' + interval + 'ms');
            startHeartbeat(interval);
            if (sessionId && lastSequence !== null) resume(); else identify();
            return;
        }
        case 1:
            send({ op: 1, d: lastSequence });
            return;
        case 7:
            log.warn('Gateway asked us to reconnect (op 7)');
            try { ws.close(4000, 'reconnect'); } catch { }
            return;
        case 9: {
            let pl = false;
            try { pl = JSON.parse(buf.toString()).d; } catch { }
            log.warn('Invalid session (op 9), resumable=' + pl);
            if (!pl) { sessionId = null; lastSequence = null; }

            setTimeout(() => {
                if (sessionId && lastSequence !== null) resume(); else identify();
            }, 1000 + Math.random() * 4000).unref();
            return;
        }
        default:
            return;
    }
}

function onGuildUpdate(buf) {
    const tDetect = now();
    const nv = vanityFrom(buf);

    let hg = null;
    for (const gid of trackedGuildIds) {
        if (buf.indexOf(gid) !== -1) { hg = gid; break; }
    }

    const own = hg !== null && hg === String(config.guildId);

    if (hg && !own) {
        const known = guildVanity.get(hg);
        if (known && known !== nv) {
            const target = targets.get(known);
            if (target && target.status === 'MONITORING' && !onCooldown(known)) {
                markFired(known);

                fireSync(getPrepared(known, config.guildId), tDetect, 'gateway');
            }
        }
        noteGuildVanity(hg, nv === undefined ? null : nv);
    }

    setImmediate(() => {
        let pl;
        try { pl = JSON.parse(buf.toString()); } catch { return; }
        const d = pl.d || {};
        const gid = String(d.guild_id || d.id || '');
        if (!gid) return;
        const v = d.vanity_url_code == null ? null : d.vanity_url_code;
        if (gid === String(config.guildId)) {
            log.info('Our claim guild vanity is now: ' + (v || '(none)'));
        }
        noteGuildVanity(gid, v);
    });
}

function onReady(buf) {
    let pl;
    try { pl = JSON.parse(buf.toString()); } catch (e) {
        log.error('Failed to parse READY: ' + e.message);
        return;
    }
    const d = pl.d || {};
    sessionId = d.session_id || null;
    resumeUrl = d.resume_gateway_url || null;
    identifiedAt = new Date();

    let wv = 0;
    for (const g of d.guilds || []) {
        if (g.vanity_url_code) { noteGuildVanity(String(g.id), g.vanity_url_code); wv++; }
    }
    log.info(C.green + 'Gateway READY' + C.reset + ' as ' +
        ((d.user && d.user.username) || 'unknown') +
        ' -- ' + (d.guilds || []).length + ' guilds, ' + wv + ' with a vanity');
    recordEvent('GATEWAY_READY', 'SUCCESS', { guilds: (d.guilds || []).length, withVanity: wv });
}

const lastFired = new Map();
const COOLDOWN_MAX_ENTRIES = 1000;

function onCooldown(vanity) {
    const t = lastFired.get(vanity);
    return t !== undefined && (Date.now() - t) < config.snipeCooldownMs;
}

function markFired(vanity) {
    if (lastFired.size >= COOLDOWN_MAX_ENTRIES) {

        lastFired.delete(lastFired.keys().next().value);
    }
    lastFired.set(vanity, Date.now());
}

export const __internals = { intAfter, vanityFrom, onMessage, onGuildUpdate, N_OP, N_S, N_GUILD_UPDATE, N_VANITY };

export function disconnectGateway() {
    closing = true;
    clearInterval(heartbeatTimer);
    clearTimeout(reconnectTimer);
    if (ws) { try { ws.close(1000, 'shutdown'); } catch { } }
}
