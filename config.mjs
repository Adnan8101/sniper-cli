/**
 * Configuration.
 *
 * config.json is the ONLY place anything is configured -- token, password,
 * webhook, Mongo URI, tuning knobs, all of it. There is no .env and no
 * environment-variable layer to reason about.
 *
 * config.json is gitignored. Keep it that way: it holds a live account token.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './logger.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(HERE, 'config.json');

const DEFAULTS = {
    // ---- credentials -------------------------------------------------------
    discordToken: '',
    email: '',
    password: '',
    webhook: '',
    guildId: '',

    // ---- endpoints ---------------------------------------------------------
    // `discord.com` and `canary.discord.com` are separate deployment rings and
    // do not always have the same latency. Run `npm run profile` on the VPS to
    // measure which is faster from there, then set whichever wins.
    discordHost: 'discord.com',
    apiVersion: 'v9',
    gatewayUrl: 'wss://gateway.discord.gg',
    os: 'Windows',
    browser: 'Firefox',
    device: '',

    // ---- services ----------------------------------------------------------
    mongodbUri: '',
    port: 3001,
    logLevel: 'info',

    // ---- performance -------------------------------------------------------
    // Pre-warmed HTTP/2 connections held open to Discord. A claim is fired down
    // `salvoSize` of them at once and the first response wins. More connections
    // means more resilience to one stalled socket, but each duplicate still
    // counts against your rate limit.
    poolSize: 3,
    salvoSize: 2,
    pingIntervalMs: 15000,
    pingTimeoutMs: 5000,
    snipeCooldownMs: 3000
};

function readFileConfig() {
    try {
        // strip a UTF-8 BOM if an editor added one
        const raw = fs.readFileSync(CONFIG_PATH, 'utf-8').replace(/^﻿/, '');
        return JSON.parse(raw);
    } catch (err) {
        if (err.code === 'ENOENT') log.warn('config.json not found -- using defaults');
        else log.error('config.json is not valid JSON (' + err.message + ') -- using defaults');
        return {};
    }
}

export const config = { ...DEFAULTS, ...readFileConfig() };

log.setLevel(config.logLevel);

const watchers = new Set();
export function onConfigChange(fn) { watchers.add(fn); return () => watchers.delete(fn); }

/**
 * Static request headers, built once. The claim path reuses the exact same
 * header values on every request so HTTP/2's HPACK dynamic table stays primed
 * and the fire-time HEADERS frame is only a few bytes on the wire.
 */
export let headers = buildHeaders();

function userAgent() {
    return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0';
}

function buildHeaders() {
    // Deliberately minimal -- these four are the only headers every single
    // request needs (auth/login, mfa/finish, the vanity claim, everything).
    // Endpoint-specific headers (Origin, Referer, Accept*, X-Context-Properties,
    // X-Debug-Options, ...) belong on the request that actually needs them, not
    // here -- broadcasting them to every endpoint is unnecessary noise and, for
    // auth/login and mfa/finish specifically, sends a Referer/header set that
    // does not match what a real client would send to those endpoints.
    return {
        'user-agent': userAgent(),
        'authorization': config.discordToken,
        'content-type': 'application/json',
        // Node's http2 does not transparently decompress, so advertising
        // gzip/br on the claim path risks receiving a body we cannot parse --
        // which would misread a successful claim as a failure.
        'accept-encoding': 'identity',
        'x-super-properties': superProperties()
    };
}

/** Headers specific to the actual browser-facing endpoints (claim, login, mfa). */
export function pageHeaders(path) {
    return {
        'accept': '*/*',
        'accept-language': 'en-US,en;q=0.9',
        'origin': 'https://' + config.discordHost,
        'referer': 'https://' + config.discordHost + path
    };
}

function superProperties() {
    return Buffer.from(JSON.stringify({
        os: config.os || 'Windows',
        browser: config.browser || 'Firefox',
        device: config.device || '',
        system_locale: 'en-US',
        browser_user_agent: userAgent(),
        browser_version: '133.0',
        os_version: '10',
        referrer: '',
        referring_domain: '',
        referrer_current: '',
        referring_domain_current: '',
        release_channel: config.discordHost.startsWith('canary') ? 'canary' : 'stable',
        client_build_number: 356140,
        client_event_source: null,
        has_client_mods: false
    })).toString('base64');
}

export function rebuildHeaders() {
    headers = buildHeaders();
    return headers;
}

export function updateConfig(newValues = {}) {
    const changed = [];
    for (const [k, v] of Object.entries(newValues)) {
        if (!(k in DEFAULTS)) continue;          // ignore unknown keys
        if (config[k] !== v) { config[k] = v; changed.push(k); }
    }
    if (!changed.length) return config;

    rebuildHeaders();
    if (changed.includes('logLevel')) log.setLevel(config.logLevel);

    // Async write: writeFileSync would block the event loop -- including any
    // in-flight claim -- for the duration of the disk write.
    fs.writeFile(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', 'utf-8', (e) => {
        if (e) log.error('Failed writing config.json: ' + e.message);
    });

    for (const fn of watchers) { try { fn(config, changed); } catch {} }
    return config;
}

/** Full API path for a guild's vanity endpoint. */
export function vanityPath(guildId) {
    return '/api/' + config.apiVersion + '/guilds/' + guildId + '/vanity-url';
}

/** Config with secrets masked, for the API and CLI. */
export function redactedConfig() {
    return {
        discordHost: config.discordHost,
        apiVersion: config.apiVersion,
        guildId: config.guildId,
        gatewayUrl: config.gatewayUrl,
        os: config.os,
        browser: config.browser,
        device: config.device,
        port: config.port,
        logLevel: config.logLevel,
        poolSize: config.poolSize,
        salvoSize: config.salvoSize,
        snipeCooldownMs: config.snipeCooldownMs,
        hasToken: !!config.discordToken,
        hasPassword: !!config.password,
        hasWebhook: !!config.webhook,
        hasMongo: !!config.mongodbUri
    };
}

export default config;
