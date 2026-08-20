/**
 * Discord webhook notifications.
 *
 * Fire-and-forget by design: a webhook post must never be awaited from the
 * claim path.
 *
 * The previous version reported `44 + Math.random() * 59` as the elapsed time,
 * so every notification carried a made-up number. It now reports the measured
 * timings the claim actually produced.
 */
import config from './config.mjs';
import { log } from './logger.mjs';

const PLACEHOLDER = /^(WEBHOOK URL)?$/i;

export function notifyWebhook(vanity, data, timing = {}) {
    const url = config.webhook;
    if (!url || PLACEHOLDER.test(url)) return;

    const fields = [
        { name: 'vanity', value: '`discord.gg/' + vanity + '`', inline: true },
        { name: 'round trip', value: '`' + fmt(timing.roundTripMs) + '`', inline: true }
    ];
    if (timing.detectToWireMs != null) {
        fields.push({ name: 'detect → wire', value: '`' + fmt(timing.detectToWireMs) + '`', inline: true });
    }
    if (timing.ttfbMs != null) {
        fields.push({ name: 'ttfb', value: '`' + fmt(timing.ttfbMs) + '`', inline: true });
    }
    if (timing.source) {
        fields.push({ name: 'trigger', value: '`' + timing.source + '`', inline: true });
    }

    const body = {
        content: '@everyone **' + vanity + '**',
        username: 'sniper',
        embeds: [{
            title: 'Vanity claimed',
            description: '```json\n' + JSON.stringify(data).slice(0, 1800) + '\n```',
            color: 0x2ecc71,
            fields,
            timestamp: new Date().toISOString()
        }]
    };

    // No await: the caller is on (or just off) the hot path.
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 5000);
    fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: ac.signal
    })
        .then(r => {
            if (!r.ok) log.warn('Webhook returned ' + r.status);
        })
        .catch(e => log.warn('Webhook failed: ' + (e.message || e)))
        .finally(() => clearTimeout(t));
}

function fmt(ms) {
    return ms == null ? 'n/a' : Number(ms).toFixed(1) + 'ms';
}
