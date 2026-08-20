import fs from 'fs';
import { SettingsModel, getDbStatus } from './db.mjs';

export let config = {
    discordHost: "canary.discord.com",
    email: "",
    webhook: "",
    password: "",
    discordToken: "",
    vanityUrls: [],
    guildId: "",
    gatewayUrl: "wss://gateway-us-east1-b.discord.gg",
    os: "linux",
    browser: "firefox",
    device: "moon"
};

// Headers must be declared BEFORE loadConfigFromFile() is called,
// because loadConfigFromFile() calls updateHeaders() which mutates headers.
export let headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
    'Authorization': config.discordToken,
    'Content-Type': 'application/json',
    'X-Super-Properties': 'eyJvcyI6IldpbmRvd3MiLCJicm93c2VyIjoiRmlyZWZveCIsImRldmljZSI6IiIsInN5c3RlbV9sb2NhbGUiOiJ0ci1UUiIsImJyb3dzZXJfdXNlcl9hZ2VudCI6Ik1vemlsbGEvNS4wIChXaW5kb3dzIE5UIDEwLjA7IFdpbjY0OyB4NjQ7IHJ2OjEzMy4wKSBHZWNrby8yMDEwMDEwMSBGaXJlZm94LzEzMy4wIiwiYnJvd3Nlcl92ZXJzaW9uIjoiMTMzLjAiLCJvc192ZXJzaW9uIjoiMTAiLCJyZWZlcnJlciI6Imh0dHBzOi8vd3d3Lmdvb2dsZS5jb20vIiwicmVmZXJyaW5nX2RvbWFpbiI6Ind3dy5nb29nbGUuY29tIiwic2VhcmNoX2VuZ2luZSI6Imdvb2dsZSIsInJlZmVycmVyX2N1cnJlbnQiOiIiLCJyZWZlcnJpbmdfZG9tYWluX2N1cnJlbnQiOiIiLCJyZWxlYXNlX2NoYW5uZWwiOiJjYW5hcnkiLCJjbGllbnRfYnVpbGRfbnVtYmVyIjozNTYxNDAsImNsaWVudF9ldmVudF9zb3VyY2UiOm51bGwsImhhc19jbGllbnRfbW9kcyI6ZmFsc2V9'
};

export function updateHeaders() {
    headers['Authorization'] = config.discordToken;
}

export function loadConfigFromFile() {
    try {
        const configContent = fs.readFileSync('./config.json', 'utf-8');
        config = { ...config, ...JSON.parse(configContent.replace(/^\uFEFF/, '')) };
        updateHeaders();
        return config;
    } catch (error) {
        console.error("Error reading config.json:", error.message);
        return config;
    }
}

loadConfigFromFile();

// Auto-watch config.json for live hot-reloading when user edits the file
try {
    fs.watchFile('./config.json', { interval: 1000 }, () => {
        console.log("Detected change in config.json, auto-reloading...");
        loadConfigFromFile();
    });
} catch {}

export function updateConfig(newValues) {
    config = { ...config, ...newValues };
    // Async write: a synchronous writeFileSync here would block the whole event loop
    // (including any in-flight snipe request) for the duration of the disk write.
    fs.writeFile('./config.json', JSON.stringify(config, null, 2), 'utf-8', (e) => {
        if (e) console.error("Error writing config.json:", e.message);
    });
    if (getDbStatus()) {
        SettingsModel.findOneAndUpdate({ key: 'global_config' }, config, { upsert: true, new: true }).catch(err => {
            console.error("Error syncing config to MongoDB:", err.message);
        });
    }
    updateHeaders();
    return config;
}

export default config;
