/**
 * ONE-SHOT Discord login test. Verifies whether email + password is accepted
 * by Discord's real login endpoint (same one discord.com uses).
 * Single attempt, no retries.
 */
import http2 from 'http2';
import tls from 'tls';
import fs from 'fs';

const cfg = JSON.parse(fs.readFileSync('/Users/adnan/Downloads/sniper_web/backend/config.json', 'utf8').replace(/^﻿/, ''));
const PASSWORD = cfg.password;
const EMAIL = 'adnan.digital.hosting.1@gmail.com'; // from token @me lookup

const XSUPER = 'eyJvcyI6IldpbmRvd3MiLCJicm93c2VyIjoiRmlyZWZveCIsImRldmljZSI6IiIsInN5c3RlbV9sb2NhbGUiOiJ0ci1UUiIsImJyb3dzZXJfdXNlcl9hZ2VudCI6Ik1vemlsbGEvNS4wIChXaW5kb3dzIE5UIDEwLjA7IFdpbjY0OyB4NjQ7IHJ2OjEzMy4wKSBHZWNrby8yMDEwMDEwMSBGaXJlZm94LzEzMy4wIiwiYnJvd3Nlcl92ZXJzaW9uIjoiMTMzLjAiLCJvc192ZXJzaW9uIjoiMTAiLCJyZWZlcnJlciI6Imh0dHBzOi8vd3d3Lmdvb2dsZS5jb20vIiwicmVmZXJyaW5nX2RvbWFpbiI6Ind3dy5nb29nbGUuY29tIiwic2VhcmNoX2VuZ2luZSI6Imdvb2dsZSIsInJlZmVycmVyX2N1cnJlbnQiOiIiLCJyZWZlcnJpbmdfZG9tYWluX2N1cnJlbnQiOiIiLCJyZWxlYXNlX2NoYW5uZWwiOiJjYW5hcnkiLCJjbGllbnRfYnVpbGRfbnVtYmVyIjozNTYxNDAsImNsaWVudF9ldmVudF9zb3VyY2UiOm51bGwsImhhc19jbGllbnRfbW9kcyI6ZmFsc2V9';

const session = http2.connect('https://canary.discord.com', {
    settings: { enablePush: false },
    secureContext: tls.createSecureContext({ ciphers: 'AES256-SHA:RC4-SHA:DES-CBC3-SHA', rejectUnauthorized: true })
});

session.on('connect', () => {
    const body = JSON.stringify({
        login: EMAIL,
        password: PASSWORD,
        undelete: false,
        login_source: null,
        gift_code_sku_id: null
    });
    const stream = session.request({
        ':method': 'POST',
        ':path': '/api/v9/auth/login',
        ':authority': 'canary.discord.com',
        ':scheme': 'https',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
        'content-type': 'application/json',
        'x-super-properties': XSUPER,
        'origin': 'https://canary.discord.com',
        'referer': 'https://canary.discord.com/login',
    });
    const chunks = [];
    let status = null;
    stream.on('response', h => { status = h[':status']; });
    stream.on('data', c => chunks.push(c));
    stream.on('end', () => {
        const raw = Buffer.concat(chunks).toString();
        console.log('Email    :', EMAIL);
        console.log('Password :', '****' + PASSWORD.slice(-3), `(len ${PASSWORD.length})`);
        console.log('HTTP status:', status);
        console.log('Raw response:', raw);
        let d; try { d = JSON.parse(raw); } catch { d = null; }
        console.log('\n--- Interpretation ---');
        if (d && d.token) {
            console.log('✅ LOGIN SUCCEEDED — password is CORRECT. Discord returned a token/user_id.');
        } else if (d && d.ticket && d.mfa) {
            console.log('✅ PASSWORD CORRECT — login accepted the password and is now asking for 2FA (ticket returned).');
        } else if (d && d.captcha_key) {
            console.log('⚠️ CAPTCHA REQUIRED — Discord blocked the automated login with a captcha before checking the password. Result inconclusive (password NOT confirmed wrong).');
        } else if (d && d.code === 50035) {
            console.log('❌ INVALID CREDENTIALS — Discord rejected the email/password combination (same verdict as mfa/finish 60008).');
        } else {
            console.log('⚠️ Other response — see raw above.');
        }
        session.destroy();
    });
    stream.on('error', e => { console.log('Stream error:', e.message); session.destroy(); });
    stream.end(body);
});
session.on('error', e => { console.log('Session error:', e.message); });

