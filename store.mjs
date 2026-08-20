/**
 * Persistence. Strictly optional and strictly asynchronous.
 *
 * Nothing in here may ever be awaited from the claim path. Writes are
 * fire-and-forget; if Mongo is slow, unreachable, or not configured at all, the
 * sniper carries on at full speed and simply keeps its history in memory.
 */
import mongoose from 'mongoose';
import config from './config.mjs';
import { log, colors as C } from './logger.mjs';

let connected = false;
export function dbReady() { return connected && mongoose.connection.readyState === 1; }

const targetSchema = new mongoose.Schema({
    vanity: { type: String, required: true, unique: true, trim: true, lowercase: true },
    guildId: { type: String, default: '' },
    status: { type: String, enum: ['MONITORING', 'CLAIMED', 'PAUSED', 'FAILED'], default: 'MONITORING' },
    claimedAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now }
});

const logSchema = new mongoose.Schema({
    type: { type: String, required: true },
    vanity: { type: String, default: '' },
    details: { type: mongoose.Schema.Types.Mixed },
    status: { type: String, enum: ['SUCCESS', 'FAILED', 'PENDING', 'INFO'], default: 'INFO' },
    elapsedTime: { type: Number, default: 0 },
    timestamp: { type: Date, default: Date.now, index: true }
});

export const TargetModel = mongoose.model('Target', targetSchema);
export const LogModel = mongoose.model('Log', logSchema);

/**
 * Hook fired when a claim succeeds. targets.mjs registers here so claim.mjs
 * never has to import targets.mjs, which would close an import cycle
 * (targets -> claim -> targets).
 */
let onClaimed = () => {};
export function setClaimedHook(fn) { onClaimed = fn; }

/** In-memory history, always available even with no database. */
const history = [];
const HISTORY_MAX = 500;

export function recentHistory(n = 50) { return history.slice(-n).reverse(); }

function push(entry) {
    history.push(entry);
    if (history.length > HISTORY_MAX) history.shift();
}

/** Record a snipe outcome. Never blocks, never throws. */
export function recordSnipe(type, vanity, status, details, elapsedTime, claimed = false) {
    const entry = { type, vanity, status, details, elapsedTime, timestamp: new Date() };
    push(entry);
    if (claimed) { try { onClaimed(vanity); } catch {} }
    if (!dbReady()) return;
    LogModel.create(entry).catch(() => {});
    if (claimed) {
        TargetModel.updateOne({ vanity }, { $set: { status: 'CLAIMED', claimedAt: new Date() } })
            .catch(() => {});
    }
}

export function recordEvent(type, status, details) {
    const entry = { type, vanity: '', status, details, elapsedTime: 0, timestamp: new Date() };
    push(entry);
    if (!dbReady()) return;
    LogModel.create(entry).catch(() => {});
}

export async function fetchLogs(limit = 50) {
    if (!dbReady()) return recentHistory(limit);
    try {
        return await LogModel.find().sort({ timestamp: -1 }).limit(limit).lean();
    } catch {
        return recentHistory(limit);
    }
}

export async function connectDB() {
    const uri = config.mongodbUri;
    if (!uri || uri.indexOf('<db_username>') !== -1) {
        log.warn('mongodbUri not configured in config.json -- running without persistence ' +
            '(in-memory history only). Everything else works normally.');
        return false;
    }
    try {
        await mongoose.connect(uri, {
            serverSelectionTimeoutMS: 5000,
            maxPoolSize: 5
        });
        connected = true;
        mongoose.connection.on('disconnected', () => {
            connected = false;
            log.warn('MongoDB disconnected -- continuing without persistence');
        });
        mongoose.connection.on('reconnected', () => {
            connected = true;
            log.info('MongoDB reconnected');
        });
        log.info(C.green + 'MongoDB connected' + C.reset);
        return true;
    } catch (err) {
        connected = false;
        log.warn('MongoDB unavailable (' + err.message + ') -- continuing without persistence');
        return false;
    }
}
