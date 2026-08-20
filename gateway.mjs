import WebSocket from 'ws';
import colors from 'colors';
import config, { headers } from './config.mjs';
import { vanityUpdate } from './vanity.mjs';
import { TargetModel, LogModel, getDbStatus } from './db.mjs';

export const guilds = {};
let isGatewayConnected = false;
let wsInstance = null;
let reconnectTimer = null;
const recentSnipes = new Map(); // vanity -> timestamp

export function getGatewayStatus() {
    return {
        connected: isGatewayConnected,
        guildsCount: Object.keys(guilds).length
    };
}

export function connectWebSocket() {
    if (!config.discordToken || config.discordToken === "USER TOKEN") {
        console.log(colors.yellow("Discord token is not set, gateway waiting for token configuration..."));
        return;
    }

    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

    if (wsInstance) {
        try {
            wsInstance.removeAllListeners();
            wsInstance.close();
        } catch {}
        wsInstance = null;
    }

    try {
        const websocket = new WebSocket(config.gatewayUrl || "wss://gateway-us-east1-b.discord.gg", {
            headers: {
                'User-Agent': headers['User-Agent'],
                'Origin': 'https://canary.discord.com'
            },
            handshakeTimeout: 30000
        });
        wsInstance = websocket;
        let heartbeatInterval;
        let lastSequence = null;

        websocket.onclose = (event) => {
            isGatewayConnected = false;
            console.log(colors.yellow(`Websocket closed: ${event.reason || 'Normal'} Kod: ${event.code}`));
            clearInterval(heartbeatInterval);
            if (!reconnectTimer) {
                reconnectTimer = setTimeout(() => {
                    reconnectTimer = null;
                    connectWebSocket();
                }, 5000);
            }
        };

        websocket.onerror = (error) => {
            isGatewayConnected = false;
            console.log(colors.red(`WebSocket error: ${error.message || error}`));
            try { websocket.close(); } catch {}
        };

        websocket.onopen = () => {
            isGatewayConnected = true;
            console.log(colors.green("WebSocket Connected to Discord Gateway"));
        };

        websocket.onmessage = async (message) => {
            try {
                const payload = JSON.parse(message.data);
                if (payload.s) lastSequence = payload.s;
                switch (payload.op) {
                    case 10:
                        clearInterval(heartbeatInterval);
                        websocket.send(JSON.stringify({
                            op: 2,
                            d: {
                                token: config.discordToken,
                                intents: 1,
                                properties: {
                                    os: config.os || "Windows",
                                    browser: config.browser || "Firefox",
                                    device: config.device || "mobile"
                                },
                            },
                        }));
                        const heartbeatMs = payload.d.heartbeat_interval;
                        console.log(colors.blue(`Heartbeat interval: ${heartbeatMs}ms`));
                        heartbeatInterval = setInterval(() => {
                            if (websocket.readyState === WebSocket.OPEN) {
                                websocket.send(JSON.stringify({ op: 1, d: lastSequence }));
                            } else {
                                clearInterval(heartbeatInterval);
                            }
                        }, heartbeatMs);
                        break;
                    case 0:
                        const { t: type, d: eventData } = payload;
                        if (type === "GUILD_UPDATE") {
                            const isTargetClaimGuild = String(eventData.guild_id) === String(config.guildId);
                            const find = guilds[eventData.guild_id];

                            // Track current vanity for this guild
                            if (eventData.vanity_url_code) {
                                guilds[eventData.guild_id] = eventData.vanity_url_code;
                            } else {
                                delete guilds[eventData.guild_id];
                            }

                            // If this GUILD_UPDATE is on our OWN sniper claim guild, do NOT self-snipe
                            if (isTargetClaimGuild) {
                                console.log(colors.cyan(`[GATEWAY] Target claim guild (${config.guildId}) vanity updated to: ${eventData.vanity_url_code || '(none)'}`));
                                break;
                            }

                            if (find && find !== eventData.vanity_url_code) {
                                const now = Date.now();
                                const lastAttempt = recentSnipes.get(find) || 0;
                                if (now - lastAttempt < 3000) {
                                    console.log(colors.yellow(`[GATEWAY] Skipping duplicate snipe for ${find} (cooldown active)`));
                                    break;
                                }
                                recentSnipes.set(find, now);

                                console.log(colors.magenta(`[GATEWAY] Vanity dropped/changed on guild ${eventData.guild_id}: ${find} -> ${eventData.vanity_url_code || '(none)'}`));
                                vanityUpdate(find);
                            }
                        } else if (type === "READY") {
                            eventData.guilds.forEach((guild) => {
                                if (guild.vanity_url_code) {
                                    guilds[guild.id] = guild.vanity_url_code;
                                    console.log(`VANITY => ${guild.vanity_url_code}\x1b[0m`);
                                }
                            });
                            console.log(colors.green(`Discord user is succ login, ${Object.keys(guilds).length} vanitys monitoring`));
                            if (getDbStatus()) {
                                LogModel.create({
                                    type: 'GATEWAY_READY',
                                    status: 'SUCCESS',
                                    details: { monitoredGuilds: Object.keys(guilds).length }
                                }).catch(() => {});
                            }
                        }
                        break;
                    case 7:
                        console.log(colors.yellow("Discord requested reconnect (op 7), reconnecting..."));
                        websocket.close();
                        break;
                }
            } catch (error) {
                console.error(colors.red("WebSocket message processing error:", error.message || error));
            }
        };
    } catch (e) {
        console.error(colors.red("WebSocket connect error:", e.message || e));
        if (!reconnectTimer) {
            reconnectTimer = setTimeout(() => {
                reconnectTimer = null;
                connectWebSocket();
            }, 5000);
        }
    }
}


