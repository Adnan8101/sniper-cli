import colors from 'colors';
import config from './config.mjs';
import { sessionManager } from './sessionManager.mjs';
import { mfaToken, setMfaToken, setSavedTicket, solveMfa } from './mfa.mjs';
import { notifyWebhook } from './webhook.mjs';
import { TargetModel, LogModel, getDbStatus } from './db.mjs';

function safeJsonParse(str) {
    if (!str || typeof str !== 'string') return null;
    try {
        return JSON.parse(str);
    } catch {
        return null;
    }
}

export async function vanityUpdate(find, isRetry = false) {
    const startTime = Date.now();
    try {
        console.log(colors.cyan(`[SNIPER] Attempting to claim vanity: ${find}`));

        // Direct snipe attempt with cached MFA token (fastest execution)
        const vanityResponse = await sessionManager.request(
            "PATCH",
            `/api/v10/guilds/${config.guildId}/vanity-url`,
            {
                "X-Discord-MFA-Authorization": mfaToken || '',
                "Content-Type": "application/json",
                "X-Context-Properties": "eyJsb2NhdGlvbiI6IlNlcnZlciBTZXR0aW5ncyJ9",
                "Origin": "https://discord.com",
                "Accept": "*/*",
                "Accept-Language": "en-US,en;q=0.9",
                "Accept-Encoding": "gzip, deflate, br",
                "Referer": "https://discord.com/channels/@me",
                "X-Debug-Options": "bugReporterEnabled",
                "Cache-Control": "no-cache",
                "Pragma": "no-cache",
                "DNT": "1",
                "Sec-Fetch-Dest": "empty",
                "Sec-Fetch-Mode": "cors",
                "Sec-Fetch-Site": "same-origin",
                "TE": "trailers"
            },
            JSON.stringify({ code: find })
        );

        const elapsedTime = Date.now() - startTime;

        // Check for Cloudflare rate limiting / block
        if (typeof vanityResponse === 'string' && (vanityResponse.includes('1015') || vanityResponse.includes('error code: 1015'))) {
            console.error(colors.red(`[CLOUDFLARE 1015] Rate limited by Cloudflare on vanity ${find}. Cooling down.`));
            if (getDbStatus()) {
                LogModel.create({
                    type: 'SNIPE_ATTEMPT',
                    vanity: find,
                    status: 'FAILED',
                    details: { error: 'Cloudflare Rate Limit 1015', rawResponse: vanityResponse },
                    elapsedTime
                }).catch(() => {});
            }
            return { success: false, vanity: find, error: 'Cloudflare Rate Limit 1015' };
        }

        const vanityData = safeJsonParse(vanityResponse);
        if (!vanityData) {
            console.error(colors.red(`[SNIPER] Non-JSON response received: ${vanityResponse?.slice(0, 150)}`));
            if (getDbStatus()) {
                LogModel.create({
                    type: 'SNIPE_ATTEMPT',
                    vanity: find,
                    status: 'FAILED',
                    details: { error: 'Invalid JSON response', rawResponse: vanityResponse },
                    elapsedTime
                }).catch(() => {});
            }
            return { success: false, vanity: find, response: vanityResponse };
        }

        // If MFA challenge is required (e.g. cached token expired), solve and retry once immediately
        if (vanityData.code === 60003 && !isRetry && vanityData.mfa?.ticket) {
            console.log(colors.yellow(`[SNIPER] MFA ticket required on claim (${vanityData.mfa.ticket}). Solving...`));
            setSavedTicket(vanityData.mfa.ticket);
            const token = await solveMfa(vanityData.mfa.ticket, vanityData.mfa?.methods || []);
            if (token) {
                setMfaToken(token);
                console.log(colors.green(`[SNIPER] Retrying claim with new MFA token for vanity: ${find}`));
                return await vanityUpdate(find, true);
            }
        }

        // Success conditions: code === 200, or vanity_url_code === find, or response code equals find (Discord format { code: '...' })
        const isSuccess = vanityData.code === find || vanityData.vanity_url_code === find || (vanityData.code === 200 && !vanityData.message);

        if (isSuccess) {
            console.log(colors.green(`★ [SUCCESS] Vanity URL claimed: ${find} in ${elapsedTime}ms! ★`));
            notifyWebhook(find, vanityData);
            if (getDbStatus()) {
                TargetModel.findOneAndUpdate(
                    { vanity: find.toLowerCase() },
                    { status: 'CLAIMED', claimedAt: new Date() }
                ).catch(() => {});

                LogModel.create({
                    type: 'SNIPE_SUCCESS',
                    vanity: find,
                    status: 'SUCCESS',
                    details: vanityData,
                    elapsedTime
                }).catch(() => {});
            }
            return { success: true, vanity: find, data: vanityData, elapsedTime };
        } else {
            console.error(colors.yellow(`[SNIPER] Vanity claim result for ${find}:`, vanityData));
            if (getDbStatus()) {
                LogModel.create({
                    type: 'SNIPE_ATTEMPT',
                    vanity: find,
                    status: 'FAILED',
                    details: vanityData,
                    elapsedTime
                }).catch(() => {});
            }
            return { success: false, vanity: find, data: vanityData, elapsedTime };
        }
    } catch (error) {
        console.error(colors.red('[SNIPER] Request exception:', error.message || error));
        const elapsedTime = Date.now() - startTime;
        if (getDbStatus()) {
            LogModel.create({
                type: 'SNIPE_ERROR',
                vanity: find,
                status: 'FAILED',
                details: { error: error.message },
                elapsedTime
            }).catch(() => {});
        }
        return { success: false, vanity: find, error: error.message };
    }
}

