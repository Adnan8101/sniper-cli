/**
 * Latency profiler.  Run on the VPS:  npm run profile
 *
 * Decomposes the end-to-end claim time into the parts you control and the parts
 * Discord controls, so tuning is driven by measurement instead of guesswork.
 *
 * What each number means:
 *
 *   DNS / TCP / TLS / h2      one-time connection setup. A warm pool pays this
 *                             ZERO times per claim -- it is shown only to prove
 *                             the pool is worth having.
 *   GET /users/@me            round trip for a trivial authenticated read. This
 *                             is your true network + Discord-API floor.
 *   PATCH vanity-url          round trip for the real endpoint, using a code
 *                             that is guaranteed to be rejected. The gap
 *                             between this and the GET is what the vanity
 *                             handler itself costs.
 *
 * If PATCH TTFB comes back around 450ms, then a ~925ms successful claim is
 * Discord's own processing and no client change will reach 300ms round trip.
 * What you optimise then is detect-to-wire, not round trip.
 */
import tls from 'node:tls';
import net from 'node:net';
import http2 from 'node:http2';
import dns from 'node:dns/promises';
import process from 'node:process';
import config, { headers as staticHeaders, vanityPath } from './config.mjs';

const HOSTS = (process.env.PROFILE_HOSTS || 'discord.com,canary.discord.com').split(',');
const WARM_SAMPLES = Number(process.env.PROFILE_SAMPLES || 10);
const PATCH_SAMPLES = Number(process.env.PROFILE_PATCH_SAMPLES || 3);
const COLD_SAMPLES = 3;

const ns = () => process.hrtime.bigint();
const ms = (a, b) => Number(b - a) / 1e6;

function stats(xs) {
    if (!xs.length) return { n: 0 };
    const s = [...xs].sort((a, b) => a - b);
    const p = (q) => s[Math.min(s.length - 1, Math.floor(q * s.length))];
    return {
        n: s.length,
        min: s[0],
        p50: p(0.5),
        p95: p(0.95),
        max: s[s.length - 1],
        mean: s.reduce((a, b) => a + b, 0) / s.length
    };
}

const f = (x) => (x == null ? '   -  ' : x.toFixed(1).padStart(6));

function row(label, st) {
    if (!st.n) { console.log('  ' + label.padEnd(26) + '  (no samples)'); return; }
    console.log(
        '  ' + label.padEnd(26) +
        ' min ' + f(st.min) + '  p50 ' + f(st.p50) +
        '  p95 ' + f(st.p95) + '  max ' + f(st.max) + '   (n=' + st.n + ')'
    );
}

async function timeDns(host) {
    const out = [];
    for (let i = 0; i < COLD_SAMPLES; i++) {
        const t0 = ns();
        try { await dns.resolve4(host); } catch { return { st: stats([]), ips: [] }; }
        out.push(ms(t0, ns()));
    }
    const ips = await dns.resolve4(host);
    return { st: stats(out), ips };
}

function timeConnect(host, ip) {
    return new Promise((resolve) => {
        const t0 = ns();
        let tTcp = null;
        const sock = net.connect({ host: ip || host, port: 443, family: 4 });
        sock.setNoDelay(true);
        sock.once('connect', () => {
            tTcp = ns();
            const tlsSock = tls.connect({
                socket: sock,
                servername: host,
                ALPNProtocols: ['h2'],
                minVersion: 'TLSv1.3'
            });
            tlsSock.once('secureConnect', () => {
                const tTls = ns();
                resolve({ tcp: ms(t0, tTcp), tlsHs: ms(tTcp, tTls), alpn: tlsSock.alpnProtocol });
                tlsSock.destroy();
            });
            tlsSock.once('error', () => resolve(null));
        });
        sock.once('error', () => resolve(null));
        setTimeout(() => { try { sock.destroy(); } catch {} resolve(null); }, 10000).unref();
    });
}

function openSession(host, ip) {
    return new Promise((resolve, reject) => {
        const t0 = ns();
        const session = http2.connect('https://' + host, {
            settings: { enablePush: false },
            createConnection: () => {
                const s = tls.connect({
                    host: ip || host, servername: host, port: 443,
                    ALPNProtocols: ['h2'], minVersion: 'TLSv1.3', family: 4,
                    autoSelectFamily: false
                });
                s.setNoDelay(true);
                return s;
            }
        });
        session.once('connect', () => resolve({ session, setupMs: ms(t0, ns()) }));
        session.once('error', reject);
    });
}

function req(session, host, method, path, body) {
    return new Promise((resolve, reject) => {
        const t0 = ns();
        let tHead = null;
        const h = Object.assign({}, staticHeaders, {
            ':method': method, ':path': path, ':authority': host, ':scheme': 'https'
        });
        if (method === 'PATCH') h['x-context-properties'] = 'eyJsb2NhdGlvbiI6IlNlcnZlciBTZXR0aW5ncyJ9';

        const st = session.request(h);
        const chunks = [];
        st.on('response', (rh) => { tHead = ns(); st.status = rh[':status']; });
        st.on('data', (c) => chunks.push(c));
        st.on('end', () => resolve({
            status: st.status,
            ttfb: tHead ? ms(t0, tHead) : null,
            total: ms(t0, ns()),
            body: Buffer.concat(chunks).toString().slice(0, 200)
        }));
        st.on('error', reject);
        if (body) st.end(body); else st.end();
        setTimeout(() => reject(new Error('timeout')), 20000).unref();
    });
}

const sleep = (n) => new Promise(r => setTimeout(r, n));

async function profileHost(host) {
    console.log('\n\x1b[1m=== ' + host + ' ===\x1b[0m');

    const { st: dnsSt, ips } = await timeDns(host);
    row('DNS resolve4', dnsSt);
    if (ips.length) console.log('  ' + 'A records'.padEnd(26) + ' ' + ips.join(', '));
    const ip = ips[0] || null;

    const tcp = [], tlsHs = [];
    for (let i = 0; i < COLD_SAMPLES; i++) {
        const r = await timeConnect(host, ip);
        if (r) { tcp.push(r.tcp); tlsHs.push(r.tlsHs); }
        await sleep(120);
    }
    row('TCP handshake (cold)', stats(tcp));
    row('TLS 1.3 handshake (cold)', stats(tlsHs));

    let session, setupMs;
    try {
        ({ session, setupMs } = await openSession(host, ip));
    } catch (e) {
        console.log('  \x1b[31mCould not open HTTP/2 session: ' + e.message + '\x1b[0m');
        return null;
    }
    console.log('  ' + 'h2 session setup total'.padEnd(26) + ' ' + f(setupMs) + ' ms  (paid once, never per claim)');

    // Warm-up request primes HPACK; excluded from the samples.
    try { await req(session, host, 'GET', '/api/' + config.apiVersion + '/users/@me'); } catch {}

    const getTtfb = [], getTotal = [];
    let authOk = true;
    for (let i = 0; i < WARM_SAMPLES; i++) {
        try {
            const r = await req(session, host, 'GET', '/api/' + config.apiVersion + '/users/@me');
            if (r.status === 401) { authOk = false; break; }
            getTtfb.push(r.ttfb); getTotal.push(r.total);
        } catch {}
        await sleep(150);
    }

    if (!authOk) {
        console.log('  \x1b[31m401 Unauthorized -- the Discord token is invalid/expired. ' +
            'Fix it before trusting any timings below.\x1b[0m');
        session.destroy();
        return null;
    }

    row('GET /users/@me  TTFB', stats(getTtfb));
    row('GET /users/@me  total', stats(getTotal));

    let patchSt = stats([]);
    if (config.guildId && PATCH_SAMPLES > 0) {
        const patchTtfb = [];
        // A code that cannot succeed, so we measure the endpoint without ever
        // taking a vanity. Kept to a few samples: this endpoint is rate limited.
        const junk = 'zz' + Math.random().toString(36).slice(2, 10);
        for (let i = 0; i < PATCH_SAMPLES; i++) {
            try {
                const r = await req(session, host, 'PATCH', vanityPath(config.guildId),
                    JSON.stringify({ code: junk }));
                if (r.status === 429) { console.log('  \x1b[33mrate limited during PATCH probe, stopping\x1b[0m'); break; }
                patchTtfb.push(r.ttfb);
                if (i === 0) console.log('  ' + 'PATCH first response'.padEnd(26) + ' ' + r.status + ' ' + r.body.slice(0, 90));
            } catch (e) { /* ignore */ }
            await sleep(1200);
        }
        patchSt = stats(patchTtfb);
        row('PATCH vanity-url TTFB', patchSt);
    } else {
        console.log('  (skipping PATCH probe: no guildId configured)');
    }

    session.destroy();
    return { host, get: stats(getTtfb), patch: patchSt, setupMs };
}

(async () => {
    console.log('\x1b[1m\x1b[36mSniper latency profile\x1b[0m');
    console.log('node ' + process.version + '  hosts: ' + HOSTS.join(', '));
    if (!config.discordToken) {
        console.log('\x1b[31mNo Discord token configured -- set DISCORD_TOKEN in .env first.\x1b[0m');
        process.exit(1);
    }

    const results = [];
    for (const h of HOSTS) {
        const r = await profileHost(h.trim());
        if (r) results.push(r);
    }

    console.log('\n\x1b[1m=== verdict ===\x1b[0m');
    if (!results.length) { console.log('No usable results.'); process.exit(1); }

    const best = results.reduce((a, b) => (a.get.p50 <= b.get.p50 ? a : b));
    console.log('Fastest host by GET p50: \x1b[32m' + best.host + '\x1b[0m (' + best.get.p50.toFixed(1) + 'ms)');
    console.log('  -> set "discordHost": "' + best.host + '" in config.json');

    for (const r of results) {
        if (!r.patch.n) continue;
        const overhead = r.patch.p50 - r.get.p50;
        console.log('\n' + r.host + ':');
        console.log('  network + API floor      ~' + r.get.p50.toFixed(0) + 'ms   (GET p50)');
        console.log('  vanity handler overhead  ~' + overhead.toFixed(0) + 'ms   (PATCH p50 - GET p50)');
        console.log('  rejected-claim round trip ~' + r.patch.p50.toFixed(0) + 'ms');
        console.log('  A SUCCESSFUL claim costs more than this, because Discord also writes the');
        console.log('  guild record and fans out GUILD_UPDATE. That part is not yours to optimise.');
    }

    console.log('\nThe number you actually control is detect-to-wire, reported as');
    console.log('detectToWireMs on every gateway-triggered claim. Target: under 1ms.');
    process.exit(0);
})();
