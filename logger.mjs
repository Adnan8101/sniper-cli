import { appendFile } from 'node:fs';

const C = {
    reset: '\x1b[0m', gray: '\x1b[90m', red: '\x1b[31m', green: '\x1b[32m',
    yellow: '\x1b[33m', blue: '\x1b[34m', magenta: '\x1b[35m', cyan: '\x1b[36m',
    bold: '\x1b[1m'
};

const LEVELS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50 };
const LEVEL_COLOR = {
    trace: C.gray, debug: C.gray, info: C.cyan, warn: C.yellow, error: C.red
};

let cur = LEVELS[process.env.LOG_LEVEL] ?? LEVELS.info;
let lf = process.env.LOG_FILE || null;

const buf = [];
let fq = false;

const subs = new Set();
const RMAX = 500;
const ring = [];

function flush() {
    if (fq) return;
    fq = true;

    setImmediate(drain);
}

function drain() {
    fq = false;
    if (buf.length === 0) return;
    const out = buf.join('');
    buf.length = 0;
    process.stdout.write(out);
    if (lf) {
        appendFile(lf, out.replace(/\x1b\[[0-9;]*m/g, ''), () => { });
    }
}

function ts() {
    const d = new Date();
    return d.toISOString().slice(11, 23);
}

function emit(lv, msg, meta) {
    if (LEVELS[lv] < cur) return;
    const col = LEVEL_COLOR[lv] || '';
    buf.push(
        `${C.gray}${ts()}${C.reset} ${col}${lv.toUpperCase().padEnd(5)}${C.reset} ${msg}\n`
    );
    flush();

    const rec = { t: Date.now(), level: lv, msg: strip(msg), meta };
    ring.push(rec);
    if (ring.length > RMAX) ring.shift();
    if (subs.size) {
        for (const fn of subs) { try { fn(rec); } catch { } }
    }
}

function strip(s) {
    return typeof s === 'string' ? s.replace(/\x1b\[[0-9;]*m/g, '') : s;
}

export const log = {
    trace: (m, meta) => emit('trace', m, meta),
    debug: (m, meta) => emit('debug', m, meta),
    info: (m, meta) => emit('info', m, meta),
    warn: (m, meta) => emit('warn', m, meta),
    error: (m, meta) => emit('error', m, meta),

    hot(s) {
        buf.push(s);
        flush();
    },

    flushSync() {
        if (buf.length === 0) return;
        const out = buf.join('');
        buf.length = 0;
        try { process.stdout.write(out); } catch { }
    },

    setLevel(n) {
        if (LEVELS[n] != null) cur = LEVELS[n];
    },
    setFile(p) { lf = p; },
    recent(n = 100) { return ring.slice(-n); },
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); }
};

export { C as colors };

process.on('exit', () => log.flushSync());
