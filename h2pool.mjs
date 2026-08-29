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

function probeIp(host, ip) {
    return new Promise((resolve) => {
        const t0 = now();
        let sock;
        const done = (ms) => { try { sock && sock.destroy(); } catch {} resolve(ms); };
        try {
            sock = tls.connect({
                host: ip, servername: host, port: 443,
                ALPNProtocols: ['h2'], rejectUnauthorized: true,
                minVersion: 'TLSv1.3', family: 4, autoSelectFamily: false
            });
        } catch { return done(Infinity); }
        sock.setNoDelay(true);
        sock.once('secureConnect', () => done(msSince(t0)));
        sock.once('error', () => done(Infinity));
        setTimeout(() => done(Infinity), 4000).unref();
    });
}

async function rankIps(host, ips) {
    const scored = await Promise.all(ips.map(async (ip) => ({ ip, ms: await probeIp(host, ip) })));
    scored.sort((a, b) => a.ms - b.ms);
    return scored.filter(s => s.ms !== Infinity).map(s => s.ip);
}

class Conn {
    constructor(pool, index, ip) {
        this.pool = pool;
        this.index = index;
        this.ip = ip;
        this.session = null;
        this.ready = false;
        this.tlsTicket = null;
        this.pingTimer = null;
        this.reconnectTimer = null;
        this.backoff = 250;
        this.rtt = null;
        this.openedAt = null;
        this.destroyed = false;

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

                createConnection: () => {
                    const sock = tls.connect({

                        host: this.ip || host,
                        servername: host,
                        port: 443,
                        ALPNProtocols: ['h2'],
                        rejectUnauthorized: true,

                        minVersion: 'TLSv1.3',
                        session: this.tlsTicket || undefined,
                        family: 4,

                        autoSelectFamily: false
                    });
                    sock.setNoDelay(true);
                    sock.on('session', (s) => { this.tlsTicket = s; });
                    return sock;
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

    warmHpack() {
        try {
            const h = Object.assign({}, staticHeaders, pageHeaders('/channels/@me'), {
                [HTTP2_HEADER_METHOD]: 'GET',
                [HTTP2_HEADER_PATH]: '/api/' + config.apiVersion + '/users/@me',
                [HTTP2_HEADER_AUTHORITY]: this.pool.host,
                [HTTP2_HEADER_SCHEME]: 'https'
            });
            const ck = this.pool.cookieHeader();
            if (ck) h.cookie = ck;
            const req = this.session.request(h);
            req.on('response', (rh) => {
                if (rh[':status'] === 401) {
                    log.warn('[pool#' + this.index + '] warm-up got 401 -- the Discord token looks invalid or expired');
                }
            });
            req.on('error', () => {});
            req.resume();
            req.end();
        } catch {  }
    }

    startPing() {
        clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => {
            if (!this.session || this.session.destroyed || !this.ready) return;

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

    logAttemptFailure(msg) {
        this.failedAttempts++;
        const n = this.failedAttempts;
        if (n <= 3 || n % 10 === 0) {
            log.warn('[pool#' + this.index + '] ' + msg +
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
        const d = this.backoff;
        this.backoff = Math.min(this.backoff * 2, 15000);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
        }, d);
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

        this.cookies = new Map();

        this.started = null;
    }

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

        if (ips.length > 1) {
            const ranked = await rankIps(this.host, ips);
            if (ranked.length) {
                log.info('IP rank (fastest first): ' + ranked.join(', '));
                ips = ranked;
            }
        }

        const size = Math.max(1, config.poolSize | 0);
        for (let i = 0; i < size; i++) {

            const ip = ips.length ? ips[i % ips.length] : null;
            this.conns.push(new Conn(this, i, ip));
        }
        await this.waitReady(10000);
    }

    readyConns() {
        const out = [];
        for (const c of this.conns) {
            if (c.ready && c.session && !c.session.destroyed && !c.session.closed) out.push(c);
        }
        out.sort((a, b) => (a.rtt == null ? 1e9 : a.rtt) - (b.rtt == null ? 1e9 : b.rtt));
        return out;
    }

    waitReady(ms = 8000) {
        if (this.readyConns().length) return Promise.resolve(true);
        return new Promise((resolve) => {
            const start = Date.now();
            const iv = setInterval(() => {
                if (this.readyConns().length) { clearInterval(iv); resolve(true); }
                else if (Date.now() - start > ms) { clearInterval(iv); resolve(false); }
            }, 5);
            iv.unref();
        });
    }

    absorbCookies(sc) {
        if (!sc) return;
        const ls = Array.isArray(sc) ? sc : [sc];
        for (const e of ls) {
            const kv = e.split(';')[0];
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

    dispatchOn(conn, ph, body) {
        const t0 = now();
        let tHeaders = null;

        const ck = this.cookieHeader();
        const oh = ck ? Object.assign({}, ph, { cookie: ck }) : ph;
        const st = conn.session.request(oh, { endStream: false });
        if (body) st.end(body); else st.end();

        return new Promise((resolve, reject) => {
            const ch = [];
            let status = 0;
            let rh = null;

            st.on('response', (h) => {
                tHeaders = now();
                status = h[':status'];
                rh = h;
                this.captureRateLimit(h);
                this.absorbCookies(h['set-cookie']);
            });
            st.on('data', (c) => ch.push(c));
            st.on('end', () => {
                resolve({
                    status,
                    headers: rh,
                    body: ch.length === 1 ? ch[0].toString() : Buffer.concat(ch).toString(),
                    conn: conn.index,
                    ttfbMs: tHeaders ? Number(tHeaders - t0) / NS_PER_MS : null,
                    totalMs: Number(now() - t0) / NS_PER_MS
                });
            });
            st.on('error', (err) => {
                conn.ready = false;
                conn.scheduleReconnect();
                reject(err);
            });
            st.setTimeout(15000, () => {
                try { st.close(http2.constants.NGHTTP2_CANCEL); } catch {}
                reject(new Error('stream timeout'));
            });
        });
    }

    salvo(ph, body, cnt) {
        const n0 = cnt == null ? config.salvoSize : cnt;
        const conns = this.readyConns();
        if (!conns.length) return { promises: [], conns: [] };
        const n = Math.min(Math.max(1, n0), conns.length);
        const promises = [];
        for (let i = 0; i < n; i++) {
            try {
                promises.push(this.dispatchOn(conns[i], ph, body));
            } catch (e) {
                promises.push(Promise.reject(e));
            }
        }
        return { promises, conns: conns.slice(0, n) };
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
