import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './logger.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(HERE, 'config.json');

const DEFAULTS = {

    discordToken: '',
    email: '',
    password: '',
    webhook: '',
    guildId: '',

    discordHost: 'discord.com',
    apiVersion: 'v9',
    gatewayUrl: 'wss://gateway.discord.gg',
    os: 'Windows',
    browser: 'Firefox',
    device: '',

    mongodbUri: '',
    port: 3001,
    logLevel: 'info',

    poolSize: 3,
    salvoSize: 2,
    pingIntervalMs: 15000,
    pingTimeoutMs: 5000,
    snipeCooldownMs: 3000
};

function readFileConfig() {
    try {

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

export let headers = buildHeaders();

function userAgent() {
    return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0';
}

function buildHeaders() {

    return {
        'user-agent': userAgent(),
        'authorization': config.discordToken,
        'content-type': 'application/json',

        'accept-encoding': 'identity',
        'x-super-properties': superProperties()
    };
}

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
        os: 'Windows',
        browser: 'Firefox',
        device: '',
        system_locale: 'tr-TR',
        browser_user_agent: userAgent(),
        browser_version: '133.0',
        os_version: '10',
        referrer: 'https://www.google.com/',
        referring_domain: 'www.google.com',
        search_engine: 'google',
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
        if (!(k in DEFAULTS)) continue;
        if (config[k] !== v) { config[k] = v; changed.push(k); }
    }
    if (!changed.length) return config;

    rebuildHeaders();
    if (changed.includes('logLevel')) log.setLevel(config.logLevel);

    fs.writeFile(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', 'utf-8', (e) => {
        if (e) log.error('Failed writing config.json: ' + e.message);
    });

    for (const fn of watchers) { try { fn(config, changed); } catch { } }
    return config;
}

export function vanityPath(guildId) {
    return '/api/' + config.apiVersion + '/guilds/' + guildId + '/vanity-url';
}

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
