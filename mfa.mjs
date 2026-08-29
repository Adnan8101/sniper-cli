import config, { rebuildHeaders } from './config.mjs';
import { sessionManager } from './sessionManager.mjs';
import { log, colors } from './logger.mjs';
import { recordEvent } from './store.mjs';

let tok = null;
let tix = null;
let lastRef = null;
let st = 'IDLE';
let fails = 0;

const subs = new Set();

export function getMfaToken() { return tok; }
export function onMfaTokenChange(fn) { subs.add(fn); return () => subs.delete(fn); }

export function setMfaToken(t) {
    if (t === tok) return;
    tok = t;
    for (const fn of subs) { try { fn(t); } catch {} }
}

export function setSavedTicket(t) {
    tix = t;
}

export function getSavedTicket() { return tix; }

export function getMfaStatus() {
    return {
        ready: st === 'READY' || st === 'NOT_REQUIRED' || !!tok,
        hasToken: !!tok,
        status: st,
        lastRefresh: lastRef,
        consecutiveFailures: fails
    };
}

function parse(s) {
    if (!s || typeof s !== 'string') return null;
    try { return JSON.parse(s); } catch { return null; }
}

function explainMfaCode(d) {
    switch (d?.code) {
        case 60008:
            return 'Discord returned 60008 "Password does not match" at /mfa/finish. The route/payload ' +
                'is correct; this code means the password sent does NOT match the account\'s CURRENT ' +
                'discord.com password. Note: /auth/login can still accept an out-of-date password, so a ' +
                'working login does not prove the password is current. Set config.json "password" to the ' +
                'exact password you use to sign in at discord.com right now.';
        case 60003:
            return 'Two-factor is required but no ticket was returned.';
        default:
            return d?.message || 'Unknown MFA error';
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
        const r = await sessionManager.request(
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
        const d = parse(r);
        if (!d) {
            if (r?.includes('1015')) {
                log.error('Discord login blocked by Cloudflare (Error 1015 rate limit).');
            }
            return false;
        }
        if (!d.token) {
            log.error('Login failed: ' + (d.message || 'No token returned'));
            return false;
        }

        config.discordToken = d.token;
        rebuildHeaders();
        log.info(colors.green('Successfully acquired token from login.'));
        return true;
    } catch (e) {
        log.error('Auth error: ' + (e.message || e));
        return false;
    }
}

export function buildMfaPayload(ms = []) {
    const has = new Set(ms.map(m => m.type));
    if (config.password && (has.has('password') || has.size === 0)) {
        return { mfa_type: 'password', data: config.password };
    }
    return null;
}

export async function solveMfa(tk, ms = []) {
    tix = tk;
    const pl = buildMfaPayload(ms);
    if (!pl) {
        log.error('No usable MFA credential configured (need password in config.json).');
        return null;
    }
    try {
        const host = config.discordHost || 'canary.discord.com';
        const v = config.apiVersion || 'v9';
        const r = await sessionManager.request(
            'POST',
            `/api/${v}/mfa/finish`,
            {
                'Content-Type': 'application/json',
                'Origin': 'https://' + host,
                'Referer': 'https://' + host + '/login'
            },
            JSON.stringify({ ticket: tk, ...pl })
        );
        const d = parse(r);
        if (!d) {
            log.error('MFA finish returned non-JSON response: ' + r?.slice(0, 100));
            return null;
        }
        if (d.token) {
            log.info(`${colors.green}MFA solved via "${pl.mfa_type}" method.${colors.reset}`);
            return d.token;
        }
        log.error(`${colors.red}MFA solve failed (${pl.mfa_type}): ${explainMfaCode(d)}${colors.reset}`);
        return null;
    } catch (e) {
        log.error('MFA solve error: ' + (e.message || e));
        return null;
    }
}

export async function refreshMfaToken() {
    if (!config.guildId) {
        log.warn('guildId not configured -- skipping MFA refresh');
        st = 'ERROR';
        return false;
    }
    try {
        log.info('MFA Token refreshing...');
        await authenticateWithPassword();
        st = 'REFRESHING';

        const host = config.discordHost || 'canary.discord.com';
        const v = config.apiVersion || 'v9';
        const r0 = await sessionManager.request("PATCH", `/api/${v}/guilds/${config.guildId}/vanity-url`);
        const d = parse(r0);

        if (!d) {
            if (r0?.includes('1015')) {
                log.error(`${colors.red}[CLOUDFLARE 1015] Rate limited by Cloudflare during MFA refresh.${colors.reset}`);
            } else {
                log.error(`${colors.red}MFA refresh non-JSON response: ${r0?.slice(0, 100)}${colors.reset}`);
            }
            st = 'ERROR';
            fails++;
            return false;
        }

        if (d.code === 60003) {
            tix = d.mfa.ticket;
            log.info(`${colors.yellow}MFA required. Methods offered: ${JSON.stringify(d.mfa.methods)}. Solving...${colors.reset}`);
            const tk = await solveMfa(tix, d.mfa?.methods || []);
            if (tk) {
                setMfaToken(tk);
                lastRef = new Date();
                st = 'READY';
                fails = 0;
                log.info(`${colors.green}MFA is fixed!${colors.reset}`);
                recordEvent('MFA_REFRESH', 'SUCCESS', { message: 'token solved and cached' });
                return true;
            } else {
                st = 'FAILED';
                fails++;
                recordEvent('MFA_REFRESH', 'FAILED', { message: 'MFA solve returned no token', methods: d.mfa?.methods, consecutiveFailures: fails });
                return false;
            }
        } else if (d.code === 0 && typeof d.message === 'string' && /unauthorized/i.test(d.message)) {
            st = 'ERROR';
            fails++;
            log.error(`${colors.red}MFA request error: ${JSON.stringify(d)}${colors.reset}`);
            return false;
        } else {
            st = 'READY';
            lastRef = new Date();
            fails = 0;
            log.info(`${colors.green}MFA not required, ready.${colors.reset}`);
            return true;
        }
    } catch (e) {
        st = 'ERROR';
        fails++;
        log.error('MFA refresh error: ' + (e.message || e));
        return false;
    }
}
