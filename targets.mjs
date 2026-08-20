/**
 * Target registry.
 *
 * This is the hot path's source of truth and it lives entirely in memory. The
 * database is an asynchronous mirror, never a dependency -- a slow or dropped
 * Mongo connection must not be able to delay or block a claim.
 */
import config from './config.mjs';
import { log } from './logger.mjs';
import { prepare, unprepare } from './claim.mjs';
import { TargetModel, dbReady, setClaimedHook } from './store.mjs';

/** vanity -> target record */
export const targets = new Map();

/** guildId -> the vanity that guild currently holds (as far as we know) */
export const guildVanity = new Map();

/**
 * Guild ids worth scanning gateway frames for: those currently holding a vanity
 * we are targeting. Kept as a Set of strings so the gateway can test frames
 * against it with a plain Buffer.indexOf.
 */
export const trackedGuildIds = new Set();

function recomputeTracked() {
    trackedGuildIds.clear();
    for (const [gid, vanity] of guildVanity) {
        if (vanity && targets.has(vanity)) trackedGuildIds.add(gid);
    }
    // Our own claim guild always matters, so we can log its vanity changes.
    if (config.guildId) trackedGuildIds.add(String(config.guildId));
}

export function noteGuildVanity(guildId, vanity) {
    const gid = String(guildId);
    if (vanity) guildVanity.set(gid, vanity);
    else guildVanity.delete(gid);
    recomputeTracked();
}

export function normalizeVanity(raw) {
    return String(raw || '')
        .replace(/^(https?:\/\/)?(www\.)?(discord\.gg|discord\.com\/invite)\/?/i, '')
        .trim()
        .toLowerCase();
}

export function addTarget({ vanity, guildId }) {
    const v = normalizeVanity(vanity);
    if (!v) throw new Error('vanity is required');
    if (targets.has(v)) throw new Error('target "' + v + '" already exists');

    const rec = {
        vanity: v,
        guildId: guildId || config.guildId,
        status: 'MONITORING',
        claimedAt: null,
        createdAt: new Date()
    };
    targets.set(v, rec);
    // Build the frozen request now so the hot path never has to.
    prepare(v, rec.guildId);
    recomputeTracked();

    if (dbReady()) {
        TargetModel.updateOne({ vanity: v }, { $set: rec }, { upsert: true })
            .catch(e => log.warn('DB upsert failed for ' + v + ': ' + e.message));
    }
    return rec;
}

export function removeTarget(vanityOrId) {
    const v = normalizeVanity(vanityOrId);
    const rec = targets.get(v);
    if (!rec) return null;
    targets.delete(v);
    unprepare(v);
    recomputeTracked();
    if (dbReady()) {
        TargetModel.deleteOne({ vanity: v }).catch(() => {});
    }
    return rec;
}

export function toggleTarget(vanityOrId) {
    const v = normalizeVanity(vanityOrId);
    const rec = targets.get(v);
    if (!rec) return null;
    rec.status = rec.status === 'MONITORING' ? 'PAUSED' : 'MONITORING';
    if (dbReady()) {
        TargetModel.updateOne({ vanity: v }, { $set: { status: rec.status } }).catch(() => {});
    }
    return rec;
}

export function markClaimed(vanity) {
    const rec = targets.get(vanity);
    if (!rec) return;
    rec.status = 'CLAIMED';
    rec.claimedAt = new Date();
    if (dbReady()) {
        TargetModel.updateOne({ vanity }, { $set: { status: 'CLAIMED', claimedAt: rec.claimedAt } })
            .catch(() => {});
    }
}

setClaimedHook((vanity) => markClaimed(vanity));

export function listTargets() {
    return [...targets.values()].sort((a, b) => b.createdAt - a.createdAt);
}

export function activeCount() {
    let n = 0;
    for (const t of targets.values()) if (t.status === 'MONITORING') n++;
    return n;
}

/** Load persisted targets into memory at boot. Best effort. */
export async function hydrateFromDb() {
    if (!dbReady()) {
        // Fall back to whatever is listed in config.json.
        for (const v of config.vanityUrls || []) {
            try { addTarget({ vanity: v }); } catch {}
        }
        return targets.size;
    }
    try {
        const rows = await TargetModel.find().lean();
        for (const r of rows) {
            const v = normalizeVanity(r.vanity);
            if (!v || targets.has(v)) continue;
            const rec = {
                vanity: v,
                guildId: r.guildId || config.guildId,
                status: r.status || 'MONITORING',
                claimedAt: r.claimedAt || null,
                createdAt: r.createdAt || new Date()
            };
            targets.set(v, rec);
            prepare(v, rec.guildId);
        }
        recomputeTracked();
        log.info('Loaded ' + targets.size + ' target(s) from database');
    } catch (e) {
        log.warn('Could not hydrate targets from DB: ' + e.message);
    }
    return targets.size;
}
