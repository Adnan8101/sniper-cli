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

let minLevel = LEVELS[process.env.LOG_LEVEL] ?? LEVELS.info;
let logFile = process.env.LOG_FILE || null;

const pending = [];
let flushScheduled = false;

const listeners = new Set();
const RING_MAX = 500;
const ring = [];

function scheduleFlush() {
    if (flushScheduled) return;
    flushScheduled = true;

    setImmediate(drain);
}

function drain() {
    flushScheduled = false;
    if (pending.length === 0) return;
    const batch = pending.join('');
    pending.length = 0;
    process.stdout.write(batch);
    if (logFile) {
        appendFile(logFile, batch.replace(/\x1b\[[0-9;]*m/g, ''), () => { });
    }
}

function ts() {
    const d = new Date();
    return d.toISOString().slice(11, 23);
}

function emit(level, msg, meta) {
    if (LEVELS[level] < minLevel) return;
    const color = LEVEL_COLOR[level] || '';
    pending.push(
        `${C.gray}${ts()}${C.reset} ${color}${level.toUpperCase().padEnd(5)}${C.reset} ${msg}\n`
    );
    scheduleFlush();

    const record = { t: Date.now(), level, msg: stripAnsi(msg), meta };
    ring.push(record);
    if (ring.length > RING_MAX) ring.shift();
    if (listeners.size) {
        for (const fn of listeners) { try { fn(record); } catch { } }
    }
}

function stripAnsi(s) {
    return typeof s === 'string' ? s.replace(/\x1b\[[0-9;]*m/g, '') : s;
}

export const log = {
    trace: (m, meta) => emit('trace', m, meta),
    debug: (m, meta) => emit('debug', m, meta),
    info: (m, meta) => emit('info', m, meta),
    warn: (m, meta) => emit('warn', m, meta),
    error: (m, meta) => emit('error', m, meta),

    hot(str) {
        pending.push(str);
        scheduleFlush();
    },

    flushSync() {
        if (pending.length === 0) return;
        const batch = pending.join('');
        pending.length = 0;
        try { process.stdout.write(batch); } catch { }
    },

    setLevel(name) {
        if (LEVELS[name] != null) minLevel = LEVELS[name];
    },
    setFile(path) { logFile = path; },
    recent(n = 100) { return ring.slice(-n); },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
};

export { C as colors };

process.on('exit', () => log.flushSync());
