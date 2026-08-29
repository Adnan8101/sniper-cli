import tls from 'tls';
import http2 from 'http2';
import { colors } from './logger.mjs';
import { headers, config } from './config.mjs';

export class SessionManager {
    constructor() {
        this.session = null;
        this.isConnecting = false;
        this.isConnected = false;
        this.reconnectTimer = null;
        this.pingInterval = null;
        this.cookies = {};
        this.createSession();
    }

    absorbCookies(sc) {
        if (!sc) return;
        const ls = Array.isArray(sc) ? sc : [sc];
        for (const c of ls) {
            const kv = c.split(';')[0];
            const i = kv.indexOf('=');
            if (i > 0) this.cookies[kv.slice(0, i).trim()] = kv.slice(i + 1);
        }
    }

    getCookieHeader() {
        return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    }

    scheduleReconnect(ms = 3000) {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
        }
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.createSession();
        }, ms);
    }

    createSession() {
        if (this.isConnecting) return;
        this.isConnecting = true;
        this.isConnected = false;

        if (this.pingInterval) {
            clearInterval(this.pingInterval);
            this.pingInterval = null;
        }

        if (this.session && !this.session.destroyed) {
            try {
                this.session.destroy();
            } catch {}
        }

        const host = config.discordHost || "canary.discord.com";

        try {
            this.session = http2.connect("https://" + host, {
                settings: { enablePush: false },
                createConnection: (a) => {
                    const sock = tls.connect({
                        host: a.hostname,
                        port: a.port ? Number(a.port) : 443,
                        servername: a.hostname,
                        ALPNProtocols: ['h2'],
                        rejectUnauthorized: true,
                        family: 4
                    });
                    sock.setNoDelay(true);
                    return sock;
                }
            });

            this.session.on('error', (err) => {
                if (err.code === 'ECONNRESET') {
                    console.log(`${colors.yellow}HTTP/2 session reset by server (ECONNRESET), reconnecting...${colors.reset}`);
                } else {
                    console.log(`${colors.red}HTTP/2 Account Error: ${err.message || err}${colors.reset}`);
                }
                this.isConnected = false;
                this.isConnecting = false;
                this.scheduleReconnect(3000);
            });

            this.session.on('connect', () => {
                console.log(`${colors.green}HTTP/2 Succesfully Connect${colors.reset}`);
                this.isConnecting = false;
                this.isConnected = true;

                this.pingInterval = setInterval(() => {
                    if (this.session && !this.session.destroyed && this.isConnected) {
                        this.session.ping((err) => {
                            if (err) {
                                this.isConnected = false;
                                this.scheduleReconnect(1000);
                            }
                        });
                    }
                }, 25000);
            });

            this.session.on('close', () => {
                this.isConnected = false;
                this.isConnecting = false;
                if (this.pingInterval) {
                    clearInterval(this.pingInterval);
                    this.pingInterval = null;
                }
                this.scheduleReconnect(3000);
            });
        } catch (e) {
            console.error("Session creation error:", e.message || e);
            this.isConnecting = false;
            this.isConnected = false;
            this.scheduleReconnect(5000);
        }
    }

    async ensureConnected(ms = 6000) {
        if (this.session && !this.session.destroyed && !this.session.closed && this.isConnected) {
            return;
        }
        if (!this.isConnecting) {
            this.createSession();
        }

        return new Promise((resolve) => {
            const start = Date.now();
            const iv = setInterval(() => {
                if (this.session && !this.session.destroyed && this.isConnected) {
                    clearInterval(iv);
                    resolve();
                } else if (Date.now() - start > ms) {
                    clearInterval(iv);
                    resolve();
                }
            }, 15);
        });
    }

    async request(method, path, customHeaders = {}, body = null, isRetry = false) {
        await this.ensureConnected();

        const host = config.discordHost || "canary.discord.com";
        const h = {
            ":method": method,
            ":path": path,
            ":authority": host,
            ":scheme": "https"
        };

        for (const [k, v] of Object.entries(headers)) {
            h[k.toLowerCase()] = v;
        }
        for (const [k, v] of Object.entries(customHeaders)) {
            h[k.toLowerCase()] = v;
        }

        const cs = this.getCookieHeader();
        if (cs) h["cookie"] = cs;

        return new Promise((resolve, reject) => {
            if (!this.session || this.session.destroyed || this.session.closed) {
                if (!isRetry) {
                    this.createSession();
                    return this.request(method, path, customHeaders, body, true).then(resolve).catch(reject);
                }
                return reject(new Error("HTTP/2 session is not ready"));
            }

            try {
                const st = this.session.request(h);
                const ch = [];

                st.on("response", rh => this.absorbCookies(rh["set-cookie"]));
                st.on("data", c => ch.push(c));
                st.on("end", () => resolve(Buffer.concat(ch).toString()));
                st.on("error", (err) => {
                    if (!isRetry && (err.code === 'ECONNRESET' || err.code === 'ERR_HTTP2_INVALID_SESSION' || err.code === 'ERR_HTTP2_GOAWAY_SESSION')) {
                        this.isConnected = false;
                        this.createSession();
                        return this.request(method, path, customHeaders, body, true).then(resolve).catch(reject);
                    }
                    reject(err);
                });

                if (body) st.end(body);
                else st.end();
            } catch (err) {
                if (!isRetry) {
                    this.isConnected = false;
                    this.createSession();
                    return this.request(method, path, customHeaders, body, true).then(resolve).catch(reject);
                }
                reject(err);
            }
        });
    }

    getStatus() {
        return {
            connected: this.isConnected,
            connecting: this.isConnecting
        };
    }
}

export const sessionManager = new SessionManager();
