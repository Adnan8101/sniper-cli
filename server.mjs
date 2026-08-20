/**
 * HTTP API for the frontend.
 *
 * Route shapes are unchanged from the previous backend so the Next.js app keeps
 * working as-is. Targets are keyed by their vanity, which is exposed as both
 * `_id` and `id` for compatibility with the existing frontend types.
 */
import express from 'express';
import cors from 'cors';
import config, { updateConfig, redactedConfig } from './config.mjs';
import { log } from './logger.mjs';
import { pool } from './h2pool.mjs';
import { getMfaStatus, refreshMfaToken } from './mfa.mjs';
import { getGatewayStatus, connectGateway } from './gateway.mjs';
import { claim } from './claim.mjs';
import { dbReady, fetchLogs } from './store.mjs';
import {
    addTarget, removeTarget, toggleTarget, listTargets, activeCount,
    targets, guildVanity, normalizeVanity
} from './targets.mjs';

const app = express();
app.use(cors());
app.use(express.json({ limit: '256kb' }));

function serializeTarget(t) {
    return {
        _id: t.vanity,
        id: t.vanity,
        vanity: t.vanity,
        guildId: t.guildId,
        status: t.status,
        claimedAt: t.claimedAt,
        createdAt: t.createdAt,
        updatedAt: t.claimedAt || t.createdAt
    };
}

const ok = (res, extra) => res.json(Object.assign({ success: true }, extra));
const fail = (res, code, error) => res.status(code).json({ success: false, error });

app.get('/api/status', (req, res) => {
    const gw = getGatewayStatus();
    const mfa = getMfaStatus();
    const p = pool.status();
    ok(res, {
        status: {
            http2Connected: p.ready > 0,
            gatewayConnected: gw.connected,
            mfaReady: mfa.ready,
            mfaStatus: mfa.status,
            dbConnected: dbReady(),
            monitoredGuildsCount: gw.guildsCount,
            activeTargetsCount: activeCount(),
            totalTargetsCount: targets.size,
            targetGuildId: config.guildId || 'Not Configured',
            uptime: process.uptime(),
            // extras beyond the original contract
            pool: p,
            gateway: gw
        }
    });
});

app.get('/api/pool', (req, res) => ok(res, { pool: pool.status() }));

app.get('/api/targets', (req, res) => {
    ok(res, { targets: listTargets().map(serializeTarget) });
});

app.post('/api/targets', (req, res) => {
    try {
        const rec = addTarget({ vanity: req.body.vanity, guildId: req.body.guildId });
        ok(res, { target: serializeTarget(rec) });
    } catch (e) {
        fail(res, 400, e.message);
    }
});

app.put('/api/targets/:id', (req, res) => {
    const rec = targets.get(normalizeVanity(req.params.id));
    if (!rec) return fail(res, 404, 'target not found');
    if (req.body.status) rec.status = req.body.status;
    if (req.body.guildId) rec.guildId = req.body.guildId;
    ok(res, { target: serializeTarget(rec) });
});

app.delete('/api/targets/:id', (req, res) => {
    const rec = removeTarget(req.params.id);
    if (!rec) return fail(res, 404, 'target not found');
    ok(res);
});

app.post('/api/targets/:id/toggle', (req, res) => {
    const rec = toggleTarget(req.params.id);
    if (!rec) return fail(res, 404, 'target not found');
    ok(res, { target: serializeTarget(rec) });
});

app.get('/api/logs', async (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 50, 500);
    const logs = await fetchLogs(limit);
    ok(res, { logs: logs.map((l, i) => Object.assign({ _id: String(l._id || i) }, l)) });
});

/** Live log stream (server-sent events) for the terminal viewer. */
app.get('/api/logs/stream', (req, res) => {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
    });
    for (const r of log.recent(50)) res.write('data: ' + JSON.stringify(r) + '\n\n');
    const unsubscribe = log.subscribe((rec) => {
        try { res.write('data: ' + JSON.stringify(rec) + '\n\n'); } catch {}
    });
    req.on('close', unsubscribe);
});

app.get('/api/config', (req, res) => ok(res, { config: redactedConfig() }));

app.post('/api/config', (req, res) => {
    try {
        const before = config.discordToken;
        const updated = updateConfig(req.body || {});
        if (req.body && req.body.discordToken && req.body.discordToken !== before) {
            connectGateway();
        }
        ok(res, { config: redactedConfig(updated) });
    } catch (e) {
        fail(res, 500, e.message);
    }
});

app.get('/api/guilds', (req, res) => {
    ok(res, { guilds: [...guildVanity.entries()].map(([id, vanity]) => ({ id, vanity })) });
});

app.post('/api/mfa/refresh', async (req, res) => {
    try {
        const success = await refreshMfaToken();
        ok(res, { refreshed: success, mfaStatus: getMfaStatus() });
    } catch (e) {
        fail(res, 500, e.message);
    }
});

app.post('/api/snipe/manual', async (req, res) => {
    const vanity = normalizeVanity(req.body && req.body.vanity);
    if (!vanity) return fail(res, 400, 'vanity is required');
    try {
        const result = await claim(vanity, req.body.guildId, 'api');
        ok(res, { result });
    } catch (e) {
        fail(res, 500, e.message);
    }
});

app.use((err, req, res, next) => {
    log.error('API error on ' + req.method + ' ' + req.path + ': ' + err.message);
    if (!res.headersSent) fail(res, 500, err.message);
});

export function startApiServer(port = config.port || 3001) {
    const server = app.listen(port, () => log.info('API listening on http://127.0.0.1:' + port));
    server.on('error', (e) => log.error('API server error: ' + e.message));
    return server;
}
