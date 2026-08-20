/**
 * The claim (snipe) hot path.
 *
 * Everything that can be computed ahead of time IS computed ahead of time. At
 * fire time the only work performed is: pick connections, hand a frozen header
 * object and a pre-encoded body Buffer to nghttp2, flush. No JSON.stringify, no
 * object spread, no string building, no console.log, no `await`.
 *
 * `fireSync()` is deliberately not an `async function`. An async function body
 * would not begin executing its first statement until the current synchronous
 * work unwinds; here the socket write must happen inside the same tick as the
 * gateway frame that triggered it.
 */
import http2 from 'node:http2';
import { pool } from './h2pool.mjs';
import config, { headers as staticHeaders, vanityPath, pageHeaders } from './config.mjs';
import { log, colors as C } from './logger.mjs';
import { getMfaToken, onMfaTokenChange, solveMfa } from './mfa.mjs';
import { notifyWebhook } from './webhook.mjs';
import { recordSnipe } from './store.mjs';

const {
    HTTP2_HEADER_METHOD,
    HTTP2_HEADER_PATH,
    HTTP2_HEADER_AUTHORITY,
    HTTP2_HEADER_SCHEME
} = http2.constants;

const NS_PER_MS = 1e6;
const now = () => process.hrtime.bigint();

/** vanity -> prepared request. Rebuilt when the MFA token or config changes. */
const prepared = new Map();

/**
 * Build and freeze everything needed to fire a claim for one vanity.
 * Called at target-registration time, never on the hot path.
 */
export function prepare(vanity, guildId) {
    const gid = guildId || config.guildId;
    const mfa = getMfaToken();

    const h = Object.assign({}, staticHeaders, pageHeaders('/channels/@me'), {
        [HTTP2_HEADER_METHOD]: 'PATCH',
        [HTTP2_HEADER_PATH]: vanityPath(gid),
        [HTTP2_HEADER_AUTHORITY]: config.discordHost,
        [HTTP2_HEADER_SCHEME]: 'https',
        'x-context-properties': 'eyJsb2NhdGlvbiI6IlNlcnZlciBTZXR0aW5ncyJ9',
        'x-debug-options': 'bugReporterEnabled'
    });
    // Only send the MFA header when we actually hold a token. Sending an empty
    // value is strictly worse than omitting the header: it still forces
    // Discord's sensitive-action middleware to attempt a token lookup.
    if (mfa) h['x-discord-mfa-authorization'] = mfa;

    const rec = {
        vanity,
        guildId: gid,
        headers: Object.freeze(h),
        // Pre-encoded so fire time does no JSON work and no UTF-8 conversion.
        body: Buffer.from(JSON.stringify({ code: vanity }), 'utf8'),
        // Pre-formatted log lines, so hot-path logging is one array push.
        logFire: C.magenta + '>> FIRE ' + vanity + C.reset + '\n'
    };
    prepared.set(vanity, rec);
    return rec;
}

export function getPrepared(vanity, guildId) {
    return prepared.get(vanity) || prepare(vanity, guildId);
}

export function unprepare(vanity) { prepared.delete(vanity); }
export function preparedCount() { return prepared.size; }

/** Rebuild every cached request; cheap and rare (MFA refresh, config edit). */
export function rebuildAll() {
    for (const [vanity, rec] of prepared) prepare(vanity, rec.guildId);
}
onMfaTokenChange(rebuildAll);

// ---------------------------------------------------------------------------

function parseBody(text) {
    if (!text) return null;
    try { return JSON.parse(text); } catch { return null; }
}

function isCloudflareBlock(text) {
    return typeof text === 'string' && text.indexOf('1015') !== -1 && text.indexOf('error code') !== -1;
}

/**
 * Fire a prepared claim. Synchronous up to the socket write.
 *
 * @param {object} rec       from prepare()
 * @param {bigint} detectNs  hrtime at the moment the trigger was observed, so
 *                           we can report true detect-to-wire latency
 * @param {string} source    'gateway' | 'manual' | 'api'
 */
export function fireSync(rec, detectNs, source = 'manual') {
    const tFire = now();
    const { promises, conns } = pool.salvo(rec.headers, rec.body);
    const tWire = now();

    if (!promises.length) {
        log.error('No healthy connection -- claim for ' + rec.vanity + ' could not be sent');
        return Promise.resolve({
            success: false, vanity: rec.vanity, error: 'no healthy connection', source
        });
    }

    // Hot-path logging: one push of a pre-built string, drained later.
    log.hot(rec.logFire);

    const detectToWireMs = detectNs ? Number(tWire - detectNs) / NS_PER_MS : null;
    const dispatchMs = Number(tWire - tFire) / NS_PER_MS;

    return settle(rec, promises, conns, { detectToWireMs, dispatchMs, source, tFire });
}

/** Resolve with the first usable response; the rest are drained and ignored. */
async function settle(rec, promises, conns, timing) {
    let winner = null;
    let lastErr = null;

    // Promise.any semantics, but we also want the losers' errors for diagnosis.
    const results = await Promise.allSettled(promises);
    for (const r of results) {
        if (r.status === 'fulfilled') {
            if (!winner || r.value.totalMs < winner.totalMs) winner = r.value;
        } else {
            lastErr = r.reason;
        }
    }

    if (!winner) {
        const msg = lastErr ? (lastErr.message || String(lastErr)) : 'all salvo streams failed';
        log.error('Claim ' + rec.vanity + ' failed: ' + msg);
        const out = { success: false, vanity: rec.vanity, error: msg, ...timingOut(timing) };
        recordSnipe('SNIPE_ERROR', rec.vanity, 'FAILED', { error: msg }, out.elapsedMs);
        return out;
    }

    return interpret(rec, winner, timing, conns.length);
}

function timingOut(t) {
    return {
        detectToWireMs: t.detectToWireMs == null ? null : round(t.detectToWireMs),
        dispatchMs: round(t.dispatchMs),
        elapsedMs: round(Number(now() - t.tFire) / NS_PER_MS),
        source: t.source
    };
}

const round = (n) => Math.round(n * 100) / 100;

async function interpret(rec, resp, timing, salvoCount) {
    const t = timingOut(timing);
    const base = {
        vanity: rec.vanity,
        status: resp.status,
        ttfbMs: resp.ttfbMs == null ? null : round(resp.ttfbMs),
        roundTripMs: round(resp.totalMs),
        salvo: salvoCount,
        conn: resp.conn,
        ...t
    };

    if (isCloudflareBlock(resp.body)) {
        log.error('Cloudflare 1015 on ' + rec.vanity + ' -- you are being rate limited at the edge');
        const out = { success: false, error: 'cloudflare_1015', ...base };
        recordSnipe('SNIPE_ATTEMPT', rec.vanity, 'FAILED', { error: 'cloudflare_1015' }, out.elapsedMs);
        return out;
    }

    const data = parseBody(resp.body);
    if (!data) {
        log.error('Non-JSON response for ' + rec.vanity + ' (status ' + resp.status + '): ' +
            String(resp.body).slice(0, 160));
        const out = { success: false, error: 'non_json_response', raw: String(resp.body).slice(0, 300), ...base };
        recordSnipe('SNIPE_ATTEMPT', rec.vanity, 'FAILED', { error: 'non_json_response' }, out.elapsedMs);
        return out;
    }

    // 429: obey Discord rather than hammering into a longer ban.
    if (resp.status === 429) {
        const retryAfter = Number(data.retry_after || 1);
        log.warn('Rate limited on ' + rec.vanity + ' -- retry_after=' + retryAfter + 's global=' + !!data.global);
        const out = { success: false, error: 'rate_limited', retryAfter, ...base };
        recordSnipe('SNIPE_ATTEMPT', rec.vanity, 'FAILED', { error: 'rate_limited', retryAfter }, out.elapsedMs);
        return out;
    }

    // MFA challenge: solve once and retry immediately. This costs two extra
    // round trips, which is why the token is kept warm in the background.
    if (data.code === 60003 && data.mfa && data.mfa.ticket) {
        log.warn('MFA challenge on claim for ' + rec.vanity + ' -- solving and retrying');
        const token = await solveMfa(data.mfa.ticket, data.mfa.methods || []);
        if (token) {
            const fresh = getPrepared(rec.vanity, rec.guildId);
            return fireSync(fresh, null, timing.source + '+mfa');
        }
        const out = { success: false, error: 'mfa_unsolved', data, ...base };
        recordSnipe('SNIPE_ATTEMPT', rec.vanity, 'FAILED', { error: 'mfa_unsolved' }, out.elapsedMs);
        return out;
    }

    // On success Discord echoes the guild's vanity object: { code, uses }.
    // Note `code` is overloaded -- a string here, a numeric error code above.
    const ok = (resp.status === 200 || resp.status === 204) &&
        (data.code === rec.vanity || data.vanity_url_code === rec.vanity);

    if (ok) {
        log.info(
            C.green + C.bold + '*** CLAIMED ' + rec.vanity + ' ***' + C.reset +
            ' rtt=' + base.roundTripMs + 'ms' +
            (base.detectToWireMs == null ? '' : ' detect->wire=' + base.detectToWireMs + 'ms')
        );
        const out = { success: true, data, ...base };
        notifyWebhook(rec.vanity, data, out);
        recordSnipe('SNIPE_SUCCESS', rec.vanity, 'SUCCESS', data, out.elapsedMs, true);
        return out;
    }

    log.warn('Claim ' + rec.vanity + ' rejected (' + resp.status + '): ' +
        (data.message || JSON.stringify(data)) + ' [' + base.roundTripMs + 'ms]');
    const out = { success: false, data, ...base };
    recordSnipe('SNIPE_ATTEMPT', rec.vanity, 'FAILED', data, out.elapsedMs);
    return out;
}

/** Convenience entry point for manual/API snipes. */
export function claim(vanity, guildId, source = 'manual') {
    return fireSync(getPrepared(vanity, guildId), now(), source);
}
