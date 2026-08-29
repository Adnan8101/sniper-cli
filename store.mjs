import mongoose from 'mongoose';
import config from './config.mjs';
import { log, colors as C } from './logger.mjs';

let conn = false;
export function dbReady() { return conn && mongoose.connection.readyState === 1; }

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

let onHit = () => {};
export function setClaimedHook(fn) { onHit = fn; }

const hist = [];
const HMAX = 500;

export function recentHistory(n = 50) { return hist.slice(-n).reverse(); }

function add(e) {
    hist.push(e);
    if (hist.length > HMAX) hist.shift();
}

export function recordSnipe(type, vanity, status, details, elapsedTime, claimed = false) {
    const e = { type, vanity, status, details, elapsedTime, timestamp: new Date() };
    add(e);
    if (claimed) { try { onHit(vanity); } catch {} }
    if (!dbReady()) return;
    LogModel.create(e).catch(() => {});
    if (claimed) {
        TargetModel.updateOne({ vanity }, { $set: { status: 'CLAIMED', claimedAt: new Date() } })
            .catch(() => {});
    }
}

export function recordEvent(type, status, details) {
    const e = { type, vanity: '', status, details, elapsedTime: 0, timestamp: new Date() };
    add(e);
    if (!dbReady()) return;
    LogModel.create(e).catch(() => {});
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
        conn = true;
        mongoose.connection.on('disconnected', () => {
            conn = false;
            log.warn('MongoDB disconnected -- continuing without persistence');
        });
        mongoose.connection.on('reconnected', () => {
            conn = true;
            log.info('MongoDB reconnected');
        });
        log.info(C.green + 'MongoDB connected' + C.reset);
        return true;
    } catch (err) {
        conn = false;
        log.warn('MongoDB unavailable (' + err.message + ') -- continuing without persistence');
        return false;
    }
}
