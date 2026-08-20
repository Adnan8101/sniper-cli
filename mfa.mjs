import config, { rebuildHeaders } from './config.mjs';
import { sessionManager } from './sessionManager.mjs';
import { log, colors } from './logger.mjs';
import { recordEvent } from './store.mjs';

let mfaToken = null;
let savedTicket = null;
let lastRefresh = null;
let status = 'IDLE';
let consecutiveFailures = 0;

const tokenListeners = new Set();

export function getMfaToken() { return mfaToken; }
export function onMfaTokenChange(fn) { tokenListeners.add(fn); return () => tokenListeners.delete(fn); }

export function setMfaToken(token) {
    if (token === mfaToken) return;
    mfaToken = token;
    for (const fn of tokenListeners) { try { fn(token); } catch {} }
}

export function setSavedTicket(ticket) {
    savedTicket = ticket;
}

export function getSavedTicket() { return savedTicket; }

export function getMfaStatus() {
    return {
        ready: status === 'READY' || status === 'NOT_REQUIRED' || !!mfaToken,
        hasToken: !!mfaToken,
        status,
        lastRefresh,
        consecutiveFailures
    };
}

function parse(text) {
    if (!text || typeof text !== 'string') return null;
    try { return JSON.parse(text); } catch { return null; }
}

function explainMfaCode(data) {
    switch (data?.code) {
        case 60008:
            return 'Discord returned 60008 "Password does not match" at /mfa/finish. The route/payload ' +
                'is correct; this code means the password sent does NOT match the account\'s CURRENT ' +
                'discord.com password. Note: /auth/login can still accept an out-of-date password, so a ' +
                'working login does not prove the password is current. Set config.json "password" to the ' +
                'exact password you use to sign in at discord.com right now.';
        case 60003:
            return 'Two-factor is required but no ticket was returned.';
        default:
            return data?.message || 'Unknown MFA error';
    }
}

async function authenticateWithPassword() {
    if (config.discordToken && config.discordToken !== "USER TOKEN") {
        return true;
    }

    if (!config.email || !config.password) {
        log.warn('Cannot login: email or password missing in config.');
        return false;
    }

    try {
        log.info('No active token found; logging in with email/password...');
        const response = await sessionManager.request(
            'POST',
            '/api/' + (config.apiVersion || 'v9') + '/auth/login',
            {
                'Authorization': '',
                'Content-Type': 'application/json',
                'Origin': 'https://' + (config.discordHost || 'canary.discord.com'),
                'Referer': 'https://' + (config.discordHost || 'canary.discord.com') + '/login'
            },
            JSON.stringify({
                login: config.email,
                password: config.password,
                undelete: false,
                login_source: null,
                gift_code_sku_id: null
            })
        );
        const data = parse(response);
        if (!data) {
            if (response?.includes('1015')) {
                log.error('Discord login blocked by Cloudflare (Error 1015 rate limit).');
            }
            return false;
        }
        if (!data.token) {
            log.error('Login failed: ' + (data.message || 'No token returned'));
            return false;
        }

        config.discordToken = data.token;
        rebuildHeaders();
        log.info(colors.green('Successfully acquired token from login.'));
        return true;
    } catch (e) {
        log.error('Auth error: ' + (e.message || e));
        return false;
    }
}

export function buildMfaPayload(methods = []) {
    const offered = new Set(methods.map(m => m.type));
    if (config.password && (offered.has('password') || offered.size === 0)) {
        return { mfa_type: 'password', data: config.password };
    }
    return null;
}

export async function solveMfa(ticket, methods = []) {
    savedTicket = ticket;
    const payload = buildMfaPayload(methods);
    if (!payload) {
        log.error('No usable MFA credential configured (need password in config.json).');
        return null;
    }
    try {
        const host = config.discordHost || 'canary.discord.com';
        const v = config.apiVersion || 'v9';
        const response = await sessionManager.request(
            'POST',
            `/api/${v}/mfa/finish`,
            {
                'Content-Type': 'application/json',
                'Origin': 'https://' + host,
                'Referer': 'https://' + host + '/login'
            },
            JSON.stringify({ ticket, ...payload })
        );
        const mfaData = parse(response);
        if (!mfaData) {
            log.error('MFA finish returned non-JSON response: ' + response?.slice(0, 100));
            return null;
        }
        if (mfaData.token) {
            log.info(`${colors.green}MFA solved via "${payload.mfa_type}" method.${colors.reset}`);
            return mfaData.token;
        }
        log.error(`${colors.red}MFA solve failed (${payload.mfa_type}): ${explainMfaCode(mfaData)}${colors.reset}`);
        return null;
    } catch (e) {
        log.error('MFA solve error: ' + (e.message || e));
        return null;
    }
}

export async function refreshMfaToken() {
    if (!config.guildId) {
        log.warn('guildId not configured -- skipping MFA refresh');
        status = 'ERROR';
        return false;
    }
    try {
        log.info('MFA Token refreshing...');
        await authenticateWithPassword();
        status = 'REFRESHING';

        const host = config.discordHost || 'canary.discord.com';
        const v = config.apiVersion || 'v9';
        const initialResponse = await sessionManager.request("PATCH", `/api/${v}/guilds/${config.guildId}/vanity-url`);
        const data = parse(initialResponse);

        if (!data) {
            if (initialResponse?.includes('1015')) {
                log.error(`${colors.red}[CLOUDFLARE 1015] Rate limited by Cloudflare during MFA refresh.${colors.reset}`);
            } else {
                log.error(`${colors.red}MFA refresh non-JSON response: ${initialResponse?.slice(0, 100)}${colors.reset}`);
            }
            status = 'ERROR';
            consecutiveFailures++;
            return false;
        }

        if (data.code === 60003) {
            savedTicket = data.mfa.ticket;
            log.info(`${colors.yellow}MFA required. Methods offered: ${JSON.stringify(data.mfa.methods)}. Solving...${colors.reset}`);
            const token = await solveMfa(savedTicket, data.mfa?.methods || []);
            if (token) {
                setMfaToken(token);
                lastRefresh = new Date();
                status = 'READY';
                consecutiveFailures = 0;
                log.info(`${colors.green}MFA is fixed!${colors.reset}`);
                recordEvent('MFA_REFRESH', 'SUCCESS', { message: 'token solved and cached' });
                return true;
            } else {
                status = 'FAILED';
                consecutiveFailures++;
                recordEvent('MFA_REFRESH', 'FAILED', { message: 'MFA solve returned no token', methods: data.mfa?.methods, consecutiveFailures });
                return false;
            }
        } else if (data.code === 0 && typeof data.message === 'string' && /unauthorized/i.test(data.message)) {
            status = 'ERROR';
            consecutiveFailures++;
            log.error(`${colors.red}MFA request error: ${JSON.stringify(data)}${colors.reset}`);
            return false;
        } else {
            status = 'READY';
            lastRefresh = new Date();
            consecutiveFailures = 0;
            log.info(`${colors.green}MFA not required, ready.${colors.reset}`);
            return true;
        }
    } catch (error) {
        status = 'ERROR';
        consecutiveFailures++;
        log.error('MFA refresh error: ' + (error.message || error));
        return false;
    }
}
