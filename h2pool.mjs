/**
 * Pool of pre-warmed HTTP/2 connections to Discord.
 *
 * Design goals, in order:
 *   1. At the instant a vanity drops, the bytes must already have somewhere to
 *      go -- no DNS, no TCP handshake, no TLS handshake, no `await`.
 *   2. The dispatch call itself must be synchronous. An `await` before the
 *      socket write yields to the microtask queue and lets other work run
 *      first; on the snipe path that is pure lost time.
 *   3. A single stalled socket must not cost us the claim, hence N connections
 *      and a salvo across several of them.
 */
import tls from 'node:tls';
import http2 from 'node:http2';
import dns from 'node:dns/promises';
import { log, colors as C } from './logger.mjs';
import config, { headers as staticHeaders, pageHeaders } from './config.mjs';

const {
    HTTP2_HEADER_METHOD,
    HTTP2_HEADER_PATH,
    HTTP2_HEADER_AUTHORITY,
    HTTP2_HEADER_SCHEME
} = http2.constants;

const NS_PER_MS = 1e6;
const now = () => process.hrtime.bigint();
const msSince = (t) => Number(now() - t) / NS_PER_MS;

/** One managed HTTP/2 connection. */
class Conn {
    constructor(pool, index, ip) {
        this.pool = pool;
        this.index = index;
        this.ip = ip;
        this.session = null;
        this.ready = false;
        this.tlsTicket = null;      // reused so reconnects skip a full handshake
        this.pingTimer = null;
        this.reconnectTimer = null;
        this.backoff = 250;
        this.rtt = null;            // last measured h2 PING round trip, ms
        this.openedAt = null;
        this.destroyed = false;
        // Failed reconnect attempts are logged with decreasing frequency so a
        // persistently bad host (wrong hostname, DNS outage, no network) does
        // not flood the terminal with an identical line every few hundred ms
        // forever. The first few attempts log immediately; after that, only
        // every 10th attempt logs, with a running count.
        this.failedAttempts = 0;
        this.connect();
    }

    connect() {
        if (this.destroyed) return;
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        this.teardownSession();

        const host = this.pool.host;
        const t0 = now();

        try {
            this.session = http2.connect('https://' + host, {
                settings: {
                    enablePush: false,
                    initialWindowSize: 1048576
                },
                maxSessionMemory: 32,
                // Node forbids touching session.socket afterwards
                // (ERR_HTTP2_NO_SOCKET_MANIPULATION), so socket tuning has to
                // happen here, before http2 takes ownership of it.
                createConnection: () => {
                    const socket = tls.connect({
                        // Connect straight to a resolved A record so the hot
                        // path never waits on a DNS lookup, but keep SNI and
                        // cert validation pinned to the real hostname.
                        host: this.ip || host,
                        servername: host,
                        port: 443,
                        ALPNProtocols: ['h2'],
                        rejectUnauthorized: true,
                        // TLS 1.3 is a 1-RTT handshake (0-RTT when resuming a
                        // ticket), versus 2-RTT for TLS 1.2.
                        minVersion: 'TLSv1.3',
                        session: this.tlsTicket || undefined,
                        family: 4,
                        // Happy Eyeballs races A/AAAA and can *add* latency
                        // when we already know exactly which IP we want.
                        autoSelectFamily: false
                    });
                    socket.setNoDelay(true);        // Nagle would add up to 40ms
                    socket.on('session', (s) => { this.tlsTicket = s; });
                    return socket;
                }
            });
        } catch (e) {
            this.logAttemptFailure(e.message);
            return this.scheduleReconnect();
        }

        this.session.on('connect', () => {
            this.ready = true;
            this.openedAt = Date.now();
            this.backoff = 250;
            if (this.failedAttempts > 0) {
                log.info('[pool#' + this.index + '] recovered after ' + this.failedAttempts + ' failed attempt(s)');
            }
            this.failedAttempts = 0;
            log.info(
                C.green + '[pool#' + this.index + ']' + C.reset +
                ' up via ' + (this.ip || host) + ' in ' + msSince(t0).toFixed(1) + 'ms'
            );
            this.startPing();
            this.warmHpack();
        });

        this.session.on('error', (err) => {
            this.ready = false;
            if (err.code === 'ECONNRESET' || err.code === 'ERR_HTTP2_GOAWAY_SESSION') {
                log.debug('[pool#' + this.index + '] session reset (' + err.code + '), reconnecting');
            } else {
                this.logAttemptFailure((err.code || '') + ' ' + err.message);
            }
            this.scheduleReconnect();
        });

        this.session.on('goaway', () => {
            this.ready = false;
            this.scheduleReconnect();
        });

        this.session.on('close', () => {
            this.ready = false;
            this.scheduleReconnect();
        });
    }

    /**
     * Prime the HPACK dynamic table. After one request carrying the exact
     * header set we will reuse, subsequent HEADERS frames reference table
     * indices instead of re-sending literal strings, so the fire-time frame
     * drops to a handful of bytes on the wire.
     */
    warmHpack() {
        try {
            const warmHeaders = Object.assign({}, staticHeaders, pageHeaders('/channels/@me'), {
                [HTTP2_HEADER_METHOD]: 'GET',
                [HTTP2_HEADER_PATH]: '/api/' + config.apiVersion + '/users/@me',
                [HTTP2_HEADER_AUTHORITY]: this.pool.host,
                [HTTP2_HEADER_SCHEME]: 'https'
            });
            const cookie = this.pool.cookieHeader();
            if (cookie) warmHeaders.cookie = cookie;
            const req = this.session.request(warmHeaders);
            req.on('response', (h) => {
                if (h[':status'] === 401) {
                    log.warn('[pool#' + this.index + '] warm-up got 401 -- the Discord token looks invalid or expired');
                }
            });
            req.on('error', () => {});
            req.resume();   // drain; we do not care about the body
            req.end();
        } catch { /* warm-up is best effort */ }
    }

    startPing() {
        clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => {
            if (!this.session || this.session.destroyed || !this.ready) return;
            // An unanswered PING is how we learn the path is dead *before* a
            // vanity drops, rather than discovering it mid-claim.
            const sent = now();
            let answered = false;
            try {
                this.session.ping((err) => {
                    answered = true;
                    if (err) { this.ready = false; return this.scheduleReconnect(); }
                    this.rtt = msSince(sent);
                });
            } catch {
                this.ready = false;
                return this.scheduleReconnect();
            }
            const t = setTimeout(() => {
                if (!answered) {
                    log.warn('[pool#' + this.index + '] PING timed out -- treating connection as dead');
                    this.ready = false;
                    this.scheduleReconnect();
                }
            }, config.pingTimeoutMs);
            t.unref();
        }, config.pingIntervalMs);
        this.pingTimer.unref();
    }

    /**
     * Log a connection failure with decreasing frequency: every attempt for
     * the first 3, then every 10th after that. Prevents an unreachable host
     * from producing an endless identical warning every backoff cycle.
     */
    logAttemptFailure(message) {
        this.failedAttempts++;
        const n = this.failedAttempts;
        if (n <= 3 || n % 10 === 0) {
            log.warn('[pool#' + this.index + '] ' + message +
                (n > 1 ? ' (attempt ' + n + ', still failing)' : ''));
        }
    }

    teardownSession() {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
        this.ready = false;
        if (this.session && !this.session.destroyed) {
            try { this.session.destroy(); } catch {}
        }
        this.session = null;
    }

    scheduleReconnect() {
        if (this.destroyed || this.reconnectTimer) return;
        const delay = this.backoff;
        this.backoff = Math.min(this.backoff * 2, 15000);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
        }, delay);
        this.reconnectTimer.unref();
    }

    destroy() {
        this.destroyed = true;
        clearTimeout(this.reconnectTimer);
        this.teardownSession();
    }
}

export class H2Pool {
    constructor() {
        this.host = config.discordHost;
        this.conns = [];
        this.rr = 0;
        this.rateLimit = { remaining: null, resetAfter: null, bucket: null, globalUntil: 0 };
        // Shared across every connection in the pool, mirroring the old single-
        // session client's cookie jar. Discord's Cloudflare-fronted API relies on
        // continuity cookies (fraud/session scoring, __dcfduid, etc.) across a
        // request sequence such as login -> mfa probe -> mfa finish -> claim;
        // losing them (or scattering the sequence across connections that each
        // hold a different set) is a real behavioral regression versus a single
        // persistent session, so the jar -- not any one connection -- owns them.
        this.cookies = new Map();
        // Connecting is NOT a constructor side effect: importing this module
        // must stay free so tooling (bench, tests) can pull in the modules that
        // depend on it without opening sockets to Discord.
        this.started = null;
    }

    /** Idempotent. Call once at startup. */
    init() {
        if (!this.started) this.started = this.start();
        return this.started;
    }

    async start() {
        let ips = [];
        try {
            ips = await dns.resolve4(this.host);
            log.info('Resolved ' + this.host + ' -> ' + ips.join(', '));
        } catch (e) {
            log.warn('DNS resolve4(' + this.host + ') failed (' + e.message + '); falling back to hostname connect');
        }

        const size = Math.max(1, config.poolSize | 0);
        for (let i = 0; i < size; i++) {
            // Spread connections across distinct edge IPs where available, so a
            // single bad edge server cannot take the whole pool down.
            const ip = ips.length ? ips[i % ips.length] : null;
            this.conns.push(new Conn(this, i, ip));
        }
        await this.waitReady(10000);
    }

    /** Connections currently usable, best (lowest measured RTT) first. */
    readyConns() {
        const out = [];
        for (const c of this.conns) {
            if (c.ready && c.session && !c.session.destroyed && !c.session.closed) out.push(c);
        }
        out.sort((a, b) => (a.rtt == null ? 1e9 : a.rtt) - (b.rtt == null ? 1e9 : b.rtt));
        return out;
    }

    waitReady(timeoutMs = 8000) {
        if (this.readyConns().length) return Promise.resolve(true);
        return new Promise((resolve) => {
            const start = Date.now();
            const iv = setInterval(() => {
                if (this.readyConns().length) { clearInterval(iv); resolve(true); }
                else if (Date.now() - start > timeoutMs) { clearInterval(iv); resolve(false); }
            }, 5);
            iv.unref();
        });
    }

    absorbCookies(setCookie) {
        if (!setCookie) return;
        const list = Array.isArray(setCookie) ? setCookie : [setCookie];
        for (const entry of list) {
            const kv = entry.split(';')[0];
            const i = kv.indexOf('=');
            if (i > 0) this.cookies.set(kv.slice(0, i).trim(), kv.slice(i + 1));
        }
    }

    cookieHeader() {
        if (!this.cookies.size) return '';
        return [...this.cookies].map(([k, v]) => k + '=' + v).join('; ');
    }

    captureRateLimit(h) {
        if (!h) return;
        if (h['x-ratelimit-remaining'] !== undefined) {
            this.rateLimit.remaining = Number(h['x-ratelimit-remaining']);
        }
        if (h['x-ratelimit-reset-after'] !== undefined) {
            this.rateLimit.resetAfter = Number(h['x-ratelimit-reset-after']);
        }
        if (h['x-ratelimit-bucket'] !== undefined) {
            this.rateLimit.bucket = h['x-ratelimit-bucket'];
        }
        if (h['x-ratelimit-global'] !== undefined) {
            const retry = Number(h['retry-after'] || 1);
            this.rateLimit.globalUntil = Date.now() + retry * 1000;
            log.error('GLOBAL rate limit hit -- backing off ' + retry + 's');
        }
    }

    /**
     * Dispatch a request on one connection. SYNCHRONOUS up to the socket write:
     * the HEADERS + DATA + END_STREAM frames are queued in this same tick, and
     * only then is a promise returned for the response.
     *
     * `prebuiltHeaders` is a frozen object created once per target, so nothing
     * is allocated or spread here.
     */
    dispatchOn(conn, prebuiltHeaders, body) {
        const t0 = now();
        let tHeaders = null;
        // Frozen prepared-claim headers (from claim.mjs) must not be mutated --
        // clone before adding the cookie jar's current contents.
        const cookie = this.cookieHeader();
        const outHeaders = cookie ? Object.assign({}, prebuiltHeaders, { cookie }) : prebuiltHeaders;
        const stream = conn.session.request(outHeaders, { endStream: false });
        if (body) stream.end(body); else stream.end();

        return new Promise((resolve, reject) => {
            const chunks = [];
            let status = 0;
            let respHeaders = null;

            stream.on('response', (h) => {
                tHeaders = now();
                status = h[':status'];
                respHeaders = h;
                this.captureRateLimit(h);
                this.absorbCookies(h['set-cookie']);
            });
            stream.on('data', (c) => chunks.push(c));
            stream.on('end', () => {
                resolve({
                    status,
                    headers: respHeaders,
                    body: chunks.length === 1 ? chunks[0].toString() : Buffer.concat(chunks).toString(),
                    conn: conn.index,
                    ttfbMs: tHeaders ? Number(tHeaders - t0) / NS_PER_MS : null,
                    totalMs: Number(now() - t0) / NS_PER_MS
                });
            });
            stream.on('error', (err) => {
                conn.ready = false;
                conn.scheduleReconnect();
                reject(err);
            });
            stream.setTimeout(15000, () => {
                try { stream.close(http2.constants.NGHTTP2_CANCEL); } catch {}
                reject(new Error('stream timeout'));
            });
        });
    }

    /**
     * Fire the same request down `count` connections at once. The caller
     * settles on whichever answers first. Losing duplicates are still counted
     * by Discord's rate limiter, so salvoSize is a deliberate tradeoff.
     */
    salvo(prebuiltHeaders, body, count) {
        const n0 = count == null ? config.salvoSize : count;
        const conns = this.readyConns();
        if (!conns.length) return { promises: [], conns: [] };
        const n = Math.min(Math.max(1, n0), conns.length);
        const promises = [];
        for (let i = 0; i < n; i++) {
            try {
                promises.push(this.dispatchOn(conns[i], prebuiltHeaders, body));
            } catch (e) {
                promises.push(Promise.reject(e));
            }
        }
        return { promises, conns: conns.slice(0, n) };
    }

    /** Convenience wrapper for non-hot-path calls (MFA, login, probes). */
    async request(method, path, extraHeaders, body) {
        await this.init();
        if (!this.readyConns().length) await this.waitReady(6000);
        const conns = this.readyConns();
        if (!conns.length) throw new Error('No healthy HTTP/2 connection to Discord');

        const h = Object.assign({}, staticHeaders, extraHeaders || {}, {
            [HTTP2_HEADER_METHOD]: method,
            [HTTP2_HEADER_PATH]: path,
            [HTTP2_HEADER_AUTHORITY]: this.host,
            [HTTP2_HEADER_SCHEME]: 'https'
        });
        const conn = conns[this.rr++ % conns.length];
        return this.dispatchOn(conn, h, body || null);
    }

    status() {
        return {
            host: this.host,
            size: this.conns.length,
            ready: this.readyConns().length,
            rtts: this.conns.map(c => (c.rtt == null ? null : Number(c.rtt.toFixed(2)))),
            rateLimit: this.rateLimit
        };
    }

    destroy() { for (const c of this.conns) c.destroy(); }
}

export const pool = new H2Pool();
