import mongoose from 'mongoose';
import colors from 'colors';
import dotenv from 'dotenv';

dotenv.config();

let isDbConnected = false;

const targetSchema = new mongoose.Schema({
    vanity: { type: String, required: true, unique: true, trim: true, lowercase: true },
    guildId: { type: String, required: false },
    priority: { type: String, enum: ['ULTRA', 'HIGH', 'MEDIUM', 'LOW'], default: 'HIGH' },
    status: { type: String, enum: ['MONITORING', 'CLAIMED', 'PAUSED', 'FAILED'], default: 'MONITORING' },
    claimedAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now }
});

const logSchema = new mongoose.Schema({
    type: { type: String, required: true },
    vanity: { type: String, default: '' },
    details: { type: mongoose.Schema.Types.Mixed },
    status: { type: String, enum: ['SUCCESS', 'FAILED', 'PENDING', 'INFO'], default: 'INFO' },
    elapsedTime: { type: Number, default: 0 },
    timestamp: { type: Date, default: Date.now }
});

const configSchema = new mongoose.Schema({
    key: { type: String, default: 'global_config', unique: true },
    discordHost: { type: String, default: 'canary.discord.com' },
    webhook: { type: String, default: '' },
    password: { type: String, default: '' },
    discordToken: { type: String, default: '' },
    vanityUrls: { type: [String], default: [] },
    guildId: { type: String, default: '' },
    gatewayUrl: { type: String, default: 'wss://gateway-us-east1-b.discord.gg' },
    os: { type: String, default: 'linux' },
    browser: { type: String, default: 'firefox' },
    device: { type: String, default: 'moon' }
}, { timestamps: true });

export const TargetModel = mongoose.model('Target', targetSchema);
export const LogModel = mongoose.model('Log', logSchema);
export const SettingsModel = mongoose.model('Settings', configSchema);

export async function connectDB() {
    let uri = process.env.MONGODB_URI || "mongodb+srv://<db_username>:J1RIzmkuNzBPGrSG@cluster0.3zjczqs.mongodb.net/sniper?retryWrites=true&w=majority&appName=Cluster0";
    
    if (process.env.MONGODB_USER && uri.includes('<db_username>')) {
        uri = uri.replace('<db_username>', process.env.MONGODB_USER);
    }

    try {
        await mongoose.connect(uri, {
            serverSelectionTimeoutMS: 5000
        });
        isDbConnected = true;
        console.log(colors.green('MongoDB Connected Successfully to Cluster0'));
    } catch (err) {
        isDbConnected = false;
        console.log(colors.yellow(`MongoDB Connection Warning: ${err.message}`));
        console.log(colors.yellow('Note: If your MongoDB URI has <db_username>, make sure to provide your Atlas database username in .env (MONGODB_USER=your_user)'));
    }
}

export function getDbStatus() {
    return isDbConnected && mongoose.connection.readyState === 1;
}
