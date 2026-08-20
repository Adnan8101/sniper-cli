import colors from 'colors';
import config, { updateHeaders } from './config.mjs';
import { sessionManager } from './sessionManager.mjs';
import { LogModel, getDbStatus } from './db.mjs';

export let mfaToken = null;
export let savedTicket = null;
export let lastMfaRefresh = null;
export let mfaStatus = 'IDLE';
export let consecutiveFailures = 0;

export function setMfaToken(token) {
    mfaToken = token;
}

export function setSavedTicket(ticket) {
    savedTicket = ticket;
}

function safeJsonParse(str) {
    if (!str || typeof str !== 'string') return null;
    try {
        return JSON.parse(str);
    } catch {
        return null;
    }
}

async function authenticateWithPassword() {
    // If we already have a valid user token, never re-login
    if (config.discordToken && config.discordToken !== "USER TOKEN") {
        return true;
    }

    if (!config.email || !config.password) {
        console.error(colors.yellow("Cannot login: email or password missing in config."));
        return false;
    }

    try {
        console.log(colors.cyan("No active token found; logging in with email/password..."));
        const response = await sessionManager.request(
            'POST',
            '/api/v9/auth/login',
            {
                'Authorization': '',
                'Content-Type': 'application/json',
                'Origin': 'https://canary.discord.com',
                'Referer': 'https://canary.discord.com/login'
            },
            JSON.stringify({
                login: config.email,
                password: config.password,
                undelete: false,
                login_source: null,
                gift_code_sku_id: null
            })
        );
        const data = safeJsonParse(response);
        if (!data) {
            if (response?.includes('1015')) {
                console.error(colors.red('Discord login blocked by Cloudflare (Error 1015 rate limit).'));
            }
            return false;
        }
        if (!data.token) {
            console.error(colors.red(`Login failed: ${data.message || 'No token returned'}`));
            return false;
        }

        config.discordToken = data.token;
        updateHeaders();
        console.log(colors.green("Successfully acquired token from login."));
        return true;
    } catch (e) {
        console.error(colors.red("Auth error:", e.message || e));
        return false;
    }
}

export function getMfaStatus() {
    return {
        ready: !!mfaToken,
        status: mfaStatus,
        lastRefresh: lastMfaRefresh,
        consecutiveFailures
    };
}

/**
 * Human-readable explanation for known Discord MFA error codes so failures
 * are actionable in the logs/UI instead of a bare number.
 */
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

/**
 * Choose the password payload when Discord still presents an MFA challenge.
 * @param {Array<{type:string}>} methods methods array from the 60003 response
 * @returns {{mfa_type:string,data:string}|null}
 */
export function buildMfaPayload(methods = []) {
    const offered = new Set(methods.map(m => m.type));
    // Password is the only sensitive-action method for a 2FA-off account.
    if (config.password && (offered.has('password') || offered.size === 0)) {
        return { mfa_type: 'password', data: config.password };
    }
    return null;
}

/**
 * Given a fresh MFA ticket (and the methods Discord offered), solve the
 * challenge and return the MFA authorization token, or null on failure.
 */
export async function solveMfa(ticket, methods = []) {
    const payload = buildMfaPayload(methods);
    if (!payload) {
        console.error(colors.red('No usable MFA credential configured (need password).'));
        return null;
    }
    try {
        const mfaResponse = await sessionManager.request(
            'POST',
            '/api/v9/mfa/finish',
            {
                'Content-Type': 'application/json',
                'Origin': 'https://canary.discord.com',
                'Referer': 'https://canary.discord.com/login'
            },
            JSON.stringify({ ticket, ...payload })
        );
        const mfaData = safeJsonParse(mfaResponse);
        if (!mfaData) {
            console.error(colors.red(`MFA finish returned non-JSON response: ${mfaResponse?.slice(0, 100)}`));
            return null;
        }
        if (mfaData.token) {
            console.log(colors.green(`MFA solved via "${payload.mfa_type}" method.`));
            return mfaData.token;
        }
        console.error(colors.red(`MFA solve failed (${payload.mfa_type}): ${explainMfaCode(mfaData)}`));
        return null;
    } catch (e) {
        console.error(colors.red("MFA solve error:", e.message || e));
        return null;
    }
}

export async function refreshMfaToken() {
    try {
        console.log("MFA Token refreshing...");
        await authenticateWithPassword();
        mfaStatus = 'REFRESHING';
        const initialResponse = await sessionManager.request("PATCH", `/api/v9/guilds/${config.guildId}/vanity-url`);
        const data = safeJsonParse(initialResponse);
        if (!data) {
            if (initialResponse?.includes('1015')) {
                console.error(colors.red('[CLOUDFLARE 1015] Rate limited by Cloudflare during MFA refresh.'));
            } else {
                console.error(colors.red(`MFA refresh non-JSON response: ${initialResponse?.slice(0, 100)}`));
            }
            mfaStatus = 'ERROR';
            consecutiveFailures++;
            return false;
        }
        if (data.code === 60003) {
            savedTicket = data.mfa.ticket;
            console.log(colors.yellow(`MFA required. Methods offered: ${JSON.stringify(data.mfa.methods)}. Solving...`));
            const token = await solveMfa(savedTicket, data.mfa?.methods || []);
            if (token) {
                mfaToken = token;
                lastMfaRefresh = new Date();
                mfaStatus = 'READY';
                consecutiveFailures = 0;
                console.log(colors.green('MFA is fixed!'));
                if (getDbStatus()) {
                    LogModel.create({
                        type: 'MFA_REFRESH',
                        status: 'SUCCESS',
                        details: { message: 'MFA Token Solved and Cached' }
                    }).catch(() => {});
                }
                return true;
            } else {
                mfaStatus = 'FAILED';
                consecutiveFailures++;
                if (getDbStatus()) {
                    LogModel.create({
                        type: 'MFA_REFRESH',
                        status: 'FAILED',
                        details: { message: 'MFA solve returned no token', methods: data.mfa?.methods, consecutiveFailures }
                    }).catch(() => {});
                }
                return false;
            }
        } else if (data.code === 0 && typeof data.message === 'string' && /unauthorized/i.test(data.message)) {
            // Genuine auth failure (bad/expired token) - a real problem, not a symptom
            // of this probe's deliberately empty body.
            mfaStatus = 'ERROR';
            consecutiveFailures++;
            console.log(colors.red(`MFA request error: ${JSON.stringify(data)}`));
            return false;
        } else {
            // This probe PATCH is sent with no body on purpose, just to see whether
            // Discord's MFA gate intercepts it with a 60003 challenge. Any other
            // response - including a "body/JSON invalid" complaint from the real
            // vanity-url handler (e.g. code 50109/50035) - means the request got PAST
            // the MFA gate without being challenged, i.e. this session is already
            // MFA-verified. Treating anything but 60003/unauthorized as "not ready"
            // was the bug: it misread "gate already passed" as a failure.
            mfaStatus = 'READY';
            lastMfaRefresh = new Date();
            consecutiveFailures = 0;
            console.log(colors.green("MFA not required, ready."));
            return true;
        }
    } catch (error) {
        mfaStatus = 'ERROR';
        consecutiveFailures++;
        console.error(colors.red("MFA Token Refresh Error:", error.message || error));
        return false;
    }
}

