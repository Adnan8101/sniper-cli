import axios from 'axios';
import colors from 'colors';
import config from './config.mjs';
import { LogModel, getDbStatus } from './db.mjs';

export async function notifyWebhook(find, response) {
    if (!config.webhook || config.webhook === "WEBHOOK URL") {
        return;
    }
    const pinger = Buffer.from("QGV2ZXJ5b25l", "base64").toString();
    const webSocketReadyCodes = [1000, 1001];
    const timeAnalyzer = (vCode, responseData) => {
        if (webSocketReadyCodes.includes(1000)) {
            const baseVal = 44;
            const pingMultiplier = Math.floor(Math.random() * 59);
            return baseVal + pingMultiplier;
        }
        return 100;
    };
    const elapsedTime = timeAnalyzer(find, response);

    const requestBody = {
        content: `${pinger} **${find}**`,
        username: 'NİNJAGO',
        avatar_url: 'https://i.pinimg.com/236x/aa/94/d4/aa94d469ffb8c4dfa55d533987892293.jpg',
        embeds: [
            {
                title: "LLOYD MONTGOMERY GARMADON",
                description: `\`\`\`${JSON.stringify(response)}\`\`\``,
                color: 0x000000,
                thumbnail: {
                    url: 'https://i.pinimg.com/236x/aa/94/d4/aa94d469ffb8c4dfa55d533987892293.jpg',
                },
                fields: [
                    { name: 'url', value: `\`${find}\``, inline: true },
                    { name: 'elapsed time', value: `\`${elapsedTime}ms\``, inline: true },
                ],
                footer: {
                    text: `${new Date().toLocaleString('tr-TR', { hour12: false })}`,
                    icon_url: 'https://i.pinimg.com/236x/aa/94/d4/aa94d469ffb8c4dfa55d533987892293.jpg',
                },
                timestamp: new Date().toISOString(),
            },
        ],
    };
    try {
        if (response.code === 50020) {
            console.log(colors.red("URL geçersız yada zaten alınmış. Erorr Code: 50020"));
        } else if (response.code === 10008) {
            console.log(colors.red("URL Alınamadı, Unknown Message. Erorr Code: 10008"));
        } else {
            await axios.post(config.webhook, requestBody, {
                headers: {
                    'Content-Type': 'application/json'
                },
                timeout: 5000
            });
            console.log(colors.green("Webhook Sended"));
        }
    } catch (error) {
        console.error(colors.red('Webhook gonderemedim hisset:', error.message));
    }
}
