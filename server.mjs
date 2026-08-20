import express from 'express';
import cors from 'cors';
import config, { updateConfig } from './config.mjs';
import { TargetModel, LogModel, SettingsModel, getDbStatus } from './db.mjs';
import { sessionManager } from './sessionManager.mjs';
import { getMfaStatus, refreshMfaToken } from './mfa.mjs';
import { getGatewayStatus, connectWebSocket } from './gateway.mjs';
import { vanityUpdate } from './vanity.mjs';

const app = express();
app.use(cors());
app.use(express.json());

// In-memory fallback if DB is still connecting
let memoryTargets = [];

app.get('/api/status', async (req, res) => {
    try {
        let activeTargets = 0;
        let totalTargets = 0;

        if (getDbStatus()) {
            activeTargets = await TargetModel.countDocuments({ status: 'MONITORING' });
            totalTargets = await TargetModel.countDocuments();
        } else {
            activeTargets = memoryTargets.filter(t => t.status === 'MONITORING').length;
            totalTargets = memoryTargets.length;
        }

        res.json({
            success: true,
            status: {
                http2Connected: sessionManager.getStatus().connected,
                gatewayConnected: getGatewayStatus().connected,
                mfaReady: getMfaStatus().ready,
                mfaStatus: getMfaStatus().status,
                dbConnected: getDbStatus(),
                monitoredGuildsCount: getGatewayStatus().guildsCount,
                activeTargetsCount: activeTargets,
                totalTargetsCount: totalTargets,
                targetGuildId: config.guildId || 'Not Configured',
                uptime: process.uptime()
            }
        });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/api/targets', async (req, res) => {
    try {
        if (getDbStatus()) {
            const targets = await TargetModel.find().sort({ createdAt: -1 });
            return res.json({ success: true, targets });
        }
        res.json({ success: true, targets: memoryTargets });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/targets', async (req, res) => {
    try {
        const { vanity, guildId, priority } = req.body;
        if (!vanity) {
            return res.status(400).json({ success: false, error: "Vanity URL code is required" });
        }
        const cleanVanity = vanity.replace(/^(https?:\/\/)?(discord\.gg\/)?/, '').trim().toLowerCase();

        if (getDbStatus()) {
            const existing = await TargetModel.findOne({ vanity: cleanVanity });
            if (existing) {
                return res.status(400).json({ success: false, error: "Target vanity already exists in list" });
            }
            const newTarget = await TargetModel.create({
                vanity: cleanVanity,
                guildId: guildId || config.guildId,
                priority: priority || 'HIGH',
                status: 'MONITORING'
            });
            return res.json({ success: true, target: newTarget });
        }

        const newTarget = {
            _id: `mem-${Date.now()}`,
            id: `mem-${Date.now()}`,
            vanity: cleanVanity,
            guildId: guildId || config.guildId,
            priority: priority || 'HIGH',
            status: 'MONITORING',
            createdAt: new Date().toISOString()
        };
        memoryTargets.unshift(newTarget);
        res.json({ success: true, target: newTarget });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.put('/api/targets/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const updates = req.body;

        if (getDbStatus()) {
            const updated = await TargetModel.findByIdAndUpdate(id, { ...updates, updatedAt: new Date() }, { new: true });
            return res.json({ success: true, target: updated });
        }

        memoryTargets = memoryTargets.map(t => (t._id === id || t.id === id) ? { ...t, ...updates } : t);
        res.json({ success: true, target: memoryTargets.find(t => t._id === id || t.id === id) });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.delete('/api/targets/:id', async (req, res) => {
    try {
        const { id } = req.params;
        if (getDbStatus()) {
            await TargetModel.findByIdAndDelete(id);
            return res.json({ success: true });
        }
        memoryTargets = memoryTargets.filter(t => t._id !== id && t.id !== id);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/targets/:id/toggle', async (req, res) => {
    try {
        const { id } = req.params;
        if (getDbStatus()) {
            const target = await TargetModel.findById(id);
            if (!target) return res.status(404).json({ success: false, error: "Target not found" });
            target.status = target.status === 'MONITORING' ? 'PAUSED' : 'MONITORING';
            target.updatedAt = new Date();
            await target.save();
            return res.json({ success: true, target });
        }

        const target = memoryTargets.find(t => t._id === id || t.id === id);
        if (target) {
            target.status = target.status === 'MONITORING' ? 'PAUSED' : 'MONITORING';
        }
        res.json({ success: true, target });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/api/logs', async (req, res) => {
    try {
        if (getDbStatus()) {
            const logs = await LogModel.find().sort({ timestamp: -1 }).limit(50);
            return res.json({ success: true, logs });
        }
        res.json({ success: true, logs: [] });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/api/config', async (req, res) => {
    res.json({
        success: true,
        config: {
            discordHost: config.discordHost,
            webhook: config.webhook,
            guildId: config.guildId,
            gatewayUrl: config.gatewayUrl,
            os: config.os,
            browser: config.browser,
            device: config.device,
            hasToken: !!config.discordToken && config.discordToken !== "USER TOKEN",
            hasPassword: !!config.password && config.password !== "USER PASSWORD"
        }
    });
});

app.post('/api/config', async (req, res) => {
    try {
        const updated = updateConfig(req.body);
        if (req.body.discordToken && req.body.discordToken !== "USER TOKEN") {
            connectWebSocket();
        }
        res.json({ success: true, config: updated });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/mfa/refresh', async (req, res) => {
    try {
        const success = await refreshMfaToken();
        res.json({ success, mfaStatus: getMfaStatus() });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/snipe/manual', async (req, res) => {
    try {
        const { vanity } = req.body;
        if (!vanity) {
            return res.status(400).json({ success: false, error: "Vanity is required" });
        }
        const result = await vanityUpdate(vanity);
        res.json({ success: true, result });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

export function startApiServer(port = 3001) {
    app.listen(port, () => {
        console.log(`Backend API running on http://localhost:${port}`);
    });
}
