/**
 * MFA (sensitive-action) token lifecycle.
 *
 * Changing a guild's vanity URL is a "sensitive action". Discord gates it
 * behind an MFA challenge and answers an ungated request with
 * 401 { code: 60003, mfa: { ticket, methods } }. Solving that challenge costs
 * two extra round trips, so the token is solved ahead of time and kept warm;
 * the hot path should never have to pay for it.
 */
import config, { vanityPath, rebuildHeaders } from './config.mjs';
import { pool } from './h2pool.mjs';
import { log, colors as C } from './logger.mjs';
import { recordEvent } from './store.mjs';

let mfaToken = null;
let savedTicket = null;
let lastRefresh = null;
let status = 'IDLE';           // IDLE | REFRESHING | READY | NOT_REQUIRED | FAILED | ERROR
let consecutiveFailures = 0;

const tokenListeners = new Set();

export function getMfaToken() { return mfaToken; }
export function onMfaTokenChange(fn) { tokenListeners.add(fn); return () => tokenListeners.delete(fn); }

export function setMfaToken(token) {
    if (token === mfaToken) return;
    mfaToken = token;
    // Cached claim requests embed this header, so they must be rebuilt.
    for (const fn of tokenListeners) { try { fn(token); } catch {} }
}

export function getMfaStatus() {
    return {
        // `ready` means "a claim can be fired without an MFA detour" -- true
        // both when we hold a token and when this account is not challenged.
        ready: status === 'READY' || status === 'NOT_REQUIRED',
        hasToken: !!mfaToken,
        status,
        lastRefresh,
        consecutiveFailures
    };
}

function parse(text) {
    if (!text) return null;
    try { return JSON.parse(text); } catch { return null; }
}

function explain(data) {
    switch (data && data.code) {
        case 60008:
            return 'Discord returned 60008 "Password does not match" at /mfa/finish. The route and ' +
                'payload are correct; this means the password sent does not match the account\'s ' +
                'CURRENT password. Note /auth/login can still accept an out-of-date password, so a ' +
                'working login does not prove the password is current.';
        case 60003:
            return 'Two-factor required but no ticket was returned.';
        default:
            return (data && data.message) || 'Unknown MFA error';
    }
}

/** Acquire a user token from email+password, only if we do not already have one. */
async function authenticateWithPassword() {
    if (config.discordToken) return true;
    if (!config.email || !config.password) {
        log.warn('Cannot log in: email or password not configured');
        return false;
    }
    try {
        log.info('No token configured; logging in with email/password');
        const res = await pool.request('POST', '/api/' + config.apiVersion + '/auth/login', {
            authorization: '',
            referer: 'https://' + config.discordHost + '/login'
        }, JSON.stringify({
            login: config.email,
            password: config.password,
            undelete: false,
            login_source: null,
            gift_code_sku_id: null
        }));

        const data = parse(res.body);
        if (!data) {
            log.error('Login returned non-JSON' +
                (String(res.body).indexOf('1015') !== -1 ? ' (Cloudflare 1015 rate limit)' : ''));
            return false;
        }
        if (!data.token) {
            log.error('Login failed: ' + (data.message || 'no token returned'));
            return false;
        }
        config.discordToken = data.token;
        rebuildHeaders();
        log.info(C.green + 'Acquired token from login' + C.reset);
        return true;
    } catch (e) {
        log.error('Login error: ' + (e.message || e));
        return false;
    }
}

/**
 * Pick the credential to answer an MFA challenge with. For an account without
 * TOTP enabled, `password` is the only sensitive-action method offered.
 */
export function buildMfaPayload(methods = []) {
    const offered = new Set(methods.map(m => m.type));
    if (config.totpSecret && offered.has('totp')) {
        return null;    // TOTP support intentionally not implemented; see README
    }
    if (config.password && (offered.has('password') || offered.size === 0)) {
        return { mfa_type: 'password', data: config.password };
    }
    return null;
}

/** Solve a challenge ticket and return the MFA token, or null. */
export async function solveMfa(ticket, methods = []) {
    savedTicket = ticket;
    const payload = buildMfaPayload(methods);
    if (!payload) {
        log.error('No usable MFA credential configured (need a password in .env). Methods offered: ' +
            JSON.stringify(methods));
        return null;
    }
    try {
        const res = await pool.request('POST', '/api/' + config.apiVersion + '/mfa/finish', {
            referer: 'https://' + config.discordHost + '/login'
        }, JSON.stringify({ ticket, ...payload }));

        const data = parse(res.body);
        if (!data) {
            log.error('MFA finish returned non-JSON: ' + String(res.body).slice(0, 120));
            return null;
        }
        if (data.token) {
            log.info(C.green + 'MFA solved via "' + payload.mfa_type + '"' + C.reset +
                ' (' + res.totalMs.toFixed(0) + 'ms)');
            return data.token;
        }
        log.error('MFA solve failed: ' + explain(data));
        return null;
    } catch (e) {
        log.error('MFA solve error: ' + (e.message || e));
        return null;
    }
}

/**
 * Probe whether this account is challenged for the vanity endpoint, and if so
 * pre-solve the challenge.
 *
 * The probe is a PATCH with no body on purpose: we only want to learn whether
 * the MFA gate intercepts it. Any response other than 60003/unauthorized means
 * the request got PAST the gate -- including a "body invalid" complaint from
 * the real handler (50109/50035), which is the expected outcome for an
 * unchallenged account.
 */
export async function refreshMfaToken() {
    if (!config.guildId) {
        log.warn('guildId not configured -- skipping MFA refresh');
        status = 'ERROR';
        return false;
    }
    try {
        status = 'REFRESHING';
        await authenticateWithPassword();

        const res = await pool.request('PATCH', vanityPath(config.guildId));
        const data = parse(res.body);

        if (!data) {
            log.error('MFA probe returned non-JSON' +
                (String(res.body).indexOf('1015') !== -1 ? ' (Cloudflare 1015)' : ''));
            status = 'ERROR';
            consecutiveFailures++;
            return false;
        }

        if (data.code === 60003) {
            log.info('MFA challenge required; methods=' + JSON.stringify(data.mfa && data.mfa.methods));
            const token = await solveMfa(data.mfa.ticket, (data.mfa && data.mfa.methods) || []);
            if (token) {
                setMfaToken(token);
                lastRefresh = new Date();
                status = 'READY';
                consecutiveFailures = 0;
                recordEvent('MFA_REFRESH', 'SUCCESS', { message: 'token solved and cached' });
                return true;
            }
            status = 'FAILED';
            consecutiveFailures++;
            recordEvent('MFA_REFRESH', 'FAILED', { methods: data.mfa && data.mfa.methods, consecutiveFailures });
            return false;
        }

        if (res.status === 401 || (data.code === 0 && /unauthorized/i.test(String(data.message)))) {
            log.error('Discord rejected the token as unauthorized -- it is invalid or expired');
            status = 'ERROR';
            consecutiveFailures++;
            return false;
        }

        // Got past the gate without a challenge. There is no token to hold, and
        // that is fine -- claims will go straight through.
        setMfaToken(null);
        status = 'NOT_REQUIRED';
        lastRefresh = new Date();
        consecutiveFailures = 0;
        log.info(C.green + 'MFA gate not enforced for this account -- claims go direct' + C.reset);
        return true;
    } catch (e) {
        status = 'ERROR';
        consecutiveFailures++;
        log.error('MFA refresh error: ' + (e.message || e));
        return false;
    }
}

export function getSavedTicket() { return savedTicket; }
