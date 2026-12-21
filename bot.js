const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    DisconnectReason,
    downloadContentFromMessage
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const path = require('path');
const fs = require('fs');

const PREFIX = '.';
const AUTH_FOLDER = path.join(__dirname, 'auth_info_lanez');
const CONFIG_FILE = path.join(__dirname, 'bot_config.json');
const LID_MAP_FILE = path.join(__dirname, 'lid_map.json');

let sock = null;
let isStarting = false;
let reconnectTimer = null;
let welcomeSentForSession = false;
let connectionState = {
    status: 'disconnected', // 'disconnected' | 'pairing' | 'connecting' | 'online'
    user: null,
    lastUpdated: Date.now()
};

const statusListeners = new Set();
const messageStore = new Map(); // id -> msg
const seenMsgIds = new Set();   // deduplicate notify/append

function loadJson(filePath, fallback) {
    try {
        if (fs.existsSync(filePath)) {
            return JSON.parse(fs.readFileSync(filePath, 'utf8'));
        }
    } catch (_) {}
    return fallback;
}

function saveJson(filePath, data) {
    try {
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    } catch (err) {
        console.error(`Failed to save ${path.basename(filePath)}:`, err.message);
    }
}

let botConfig = { autoSave: loadJson(CONFIG_FILE, { autoSave: true }).autoSave !== false };
let lidMap = loadJson(LID_MAP_FILE, {}); // { [lid]: pnJid }

function saveConfig(cfg) {
    botConfig = { autoSave: cfg.autoSave !== false };
    saveJson(CONFIG_FILE, botConfig);
}

function rememberLidMapping(lid, pn) {
    if (!lid || !pn) return;
    const cleanLid = String(lid).split(':')[0];
    const cleanPn = String(pn).split(':')[0];
    if (cleanLid.endsWith('@lid') && cleanPn.endsWith('@s.whatsapp.net')) {
        if (lidMap[cleanLid] !== cleanPn) {
            lidMap[cleanLid] = cleanPn;
            saveJson(LID_MAP_FILE, lidMap);
        }
    }
}

function emitStatus(patch = {}) {
    connectionState = {
        ...connectionState,
        ...patch,
        autoSave: botConfig.autoSave,
        lastUpdated: Date.now()
    };
    for (const listener of statusListeners) {
        try {
            listener({ ...connectionState });
        } catch (err) {
            console.error('Status listener error:', err.message);
        }
    }
}

function onConnectionStatus(listener) {
    statusListeners.add(listener);
    listener({ ...connectionState });
    return () => statusListeners.delete(listener);
}

function getConnectionStatus() {
    return { ...connectionState, autoSave: botConfig.autoSave };
}

function normalizeJid(rawId) {
    if (!rawId) return null;
    const str = String(rawId).split(':')[0];
    if (str.endsWith('@lid')) return lidMap[str] || str;
    if (str.endsWith('@s.whatsapp.net') || str.endsWith('@g.us')) return str;
    const digits = str.split('@')[0].replace(/[^0-9]/g, '');
    return digits ? `${digits}@s.whatsapp.net` : null;
}

function resolveReplyJid(key) {
    if (!key) return null;
    const remote = key.remoteJid;
    const alt = key.remoteJidAlt;

    if (remote && remote.endsWith('@lid')) {
        if (alt && alt.endsWith('@s.whatsapp.net')) {
            rememberLidMapping(remote, alt);
            return alt;
        }
        if (lidMap[remote]) return lidMap[remote];
        return remote;
    }

    if (remote && alt && alt.endsWith('@lid')) {
        rememberLidMapping(alt, remote);
    }
    return remote || alt || null;
}

function getOwnerTargets(activeSock) {
    const candidates = [
        activeSock?.user?.id,
        activeSock?.user?.lid,
        activeSock?.authState?.creds?.me?.id,
        activeSock?.authState?.creds?.me?.lid
    ].filter(Boolean);

    const targets = [];
    for (const raw of candidates) {
        const clean = String(raw).split(':')[0];
        if (clean && !targets.includes(clean)) targets.push(clean);
        const mapped = lidMap[clean];
        if (mapped && !targets.includes(mapped)) targets.push(mapped);
        const norm = normalizeJid(raw);
        if (norm && !targets.includes(norm)) targets.push(norm);
    }
    return targets;
}

async function downloadMediaBuffer(mediaMsg, type) {
    const stream = await downloadContentFromMessage(mediaMsg, type);
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

function unwrapMessage(message) {
    if (!message) return null;
    return (
        message.ephemeralMessage?.message ||
        message.viewOnceMessage?.message ||
        message.viewOnceMessageV2?.message ||
        message.viewOnceMessageV2Extension?.message ||
        message.documentWithCaptionMessage?.message ||
        message.editedMessage?.message ||
        message.deviceSentMessage?.message ||
        message
    );
}

function extractMediaPayload(message, requireViewOnce = false) {
    if (!message) return null;

    const candidates = [
        message.viewOnceMessage?.message,
        message.viewOnceMessageV2?.message,
        message.viewOnceMessageV2Extension?.message,
        message.ephemeralMessage?.message?.viewOnceMessage?.message,
        message.ephemeralMessage?.message?.viewOnceMessageV2?.message,
        message.ephemeralMessage?.message?.viewOnceMessageV2Extension?.message,
        message.documentWithCaptionMessage?.message?.viewOnceMessage?.message,
        message.documentWithCaptionMessage?.message?.viewOnceMessageV2?.message,
        message.editedMessage?.message?.viewOnceMessage?.message,
        message.editedMessage?.message?.viewOnceMessageV2?.message,
        message.deviceSentMessage?.message?.viewOnceMessage?.message,
        message.deviceSentMessage?.message?.viewOnceMessageV2?.message
    ];

    for (const candidate of candidates) {
        if (candidate && (candidate.imageMessage || candidate.videoMessage || candidate.audioMessage)) {
            return { payload: candidate, isViewOnce: true };
        }
    }

    const inner = unwrapMessage(message);
    if (!inner) return null;

    if (inner.imageMessage) {
        const isVO = Boolean(inner.imageMessage.viewOnce);
        if (!requireViewOnce || isVO) return { payload: { imageMessage: inner.imageMessage }, isViewOnce: isVO };
    }
    if (inner.videoMessage) {
        const isVO = Boolean(inner.videoMessage.viewOnce);
        if (!requireViewOnce || isVO) return { payload: { videoMessage: inner.videoMessage }, isViewOnce: isVO };
    }
    if (inner.audioMessage) {
        const isVO = Boolean(inner.audioMessage.viewOnce);
        if (!requireViewOnce || isVO) return { payload: { audioMessage: inner.audioMessage }, isViewOnce: isVO };
    }

    return null;
}

function extractText(message) {
    const inner = unwrapMessage(message);
    if (!inner) return '';
    const target = inner.deviceSentMessage?.message
        ? unwrapMessage(inner.deviceSentMessage.message)
        : inner;

    return (
        target.conversation ||
        target.extendedTextMessage?.text ||
        target.imageMessage?.caption ||
        target.videoMessage?.caption ||
        target.buttonsResponseMessage?.selectedDisplayText ||
        target.listResponseMessage?.title ||
        ''
    );
}

function extractQuotedMessage(message) {
    const inner = unwrapMessage(message);
    const target = inner?.deviceSentMessage?.message
        ? unwrapMessage(inner.deviceSentMessage.message)
        : inner;

    const ctx =
        target?.extendedTextMessage?.contextInfo ||
        target?.imageMessage?.contextInfo ||
        target?.videoMessage?.contextInfo ||
        target?.audioMessage?.contextInfo ||
        message?.contextInfo ||
        null;

    return ctx?.quotedMessage ? unwrapMessage(ctx.quotedMessage) : null;
}

async function sendToOwner(activeSock, payload) {
    const targets = getOwnerTargets(activeSock);
    for (const target of targets) {
        try {
            await activeSock.sendMessage(target, payload);
            return target;
        } catch (err) {
            console.warn(`Owner send failed for ${target}:`, err.message);
        }
    }
    throw new Error('Could not deliver to any owner JID/LID target');
}

async function forwardMediaToOwner(activeSock, mediaBundle, sourceLabel, modeLabel) {
    const { payload } = mediaBundle;

    if (payload.imageMessage) {
        const buffer = await downloadMediaBuffer(payload.imageMessage, 'image');
        const captionExtra = payload.imageMessage.caption ? `\nCaption: ${payload.imageMessage.caption}` : '';
        await sendToOwner(activeSock, {
            image: buffer,
            caption: `${modeLabel} [Image]\nFrom: ${sourceLabel}${captionExtra}\nPowered by @lanez`
        });
        return 'image';
    }

    if (payload.videoMessage) {
        const buffer = await downloadMediaBuffer(payload.videoMessage, 'video');
        const captionExtra = payload.videoMessage.caption ? `\nCaption: ${payload.videoMessage.caption}` : '';
        await sendToOwner(activeSock, {
            video: buffer,
            caption: `${modeLabel} [Video]\nFrom: ${sourceLabel}${captionExtra}\nPowered by @lanez`
        });
        return 'video';
    }

    if (payload.audioMessage) {
        const buffer = await downloadMediaBuffer(payload.audioMessage, 'audio');
        await sendToOwner(activeSock, {
            audio: buffer,
            mimetype: payload.audioMessage.mimetype || 'audio/ogg; codecs=opus',
            ptt: Boolean(payload.audioMessage.ptt)
        });
        await sendToOwner(activeSock, {
            text: `${modeLabel} [Audio]\nFrom: ${sourceLabel}\nPowered by @lanez`
        });
        return 'audio';
    }

    return null;
}

function clearReconnectTimer() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
}

function cleanupSocket(targetSock = sock) {
    if (!targetSock) return;
    try {
        targetSock.ev.removeAllListeners('creds.update');
        targetSock.ev.removeAllListeners('connection.update');
        targetSock.ev.removeAllListeners('messages.upsert');
        targetSock.end(undefined);
    } catch (_) {}
    if (sock === targetSock) {
        sock = null;
    }
}

async function sendPairingConfirmation(activeSock) {
    if (!activeSock || welcomeSentForSession) return;
    const targets = getOwnerTargets(activeSock);
    if (!targets.length) return;

    welcomeSentForSession = true;
    const text =
`LANEZ VIEW ONCE UNLOCKED SYSTEMS
--------------------------------
Status: Paired and Online
Auto-Save: ${botConfig.autoSave ? 'ON' : 'OFF'}

Commands:
- .ping (latency check)
- .status (bot & auto-save state)
- Reply to a View Once with .ok (manual save to DM)
- .autosave on | off (toggle auto View Once -> DM)

Powered by @lanez`;

    try {
        const sentTo = await sendToOwner(activeSock, { text });
        console.log('Sent pairing confirmation DM to:', sentTo);
    } catch (err) {
        welcomeSentForSession = false;
        console.error('Failed to send pairing confirmation DM:', err.message);
    }
}

function storeMessage(msg) {
    const id = msg?.key?.id;
    if (!id) return false;
    messageStore.set(id, msg.message);
    if (messageStore.size > 500) {
        const firstKey = messageStore.keys().next().value;
        messageStore.delete(firstKey);
    }
    if (seenMsgIds.has(id)) return false;
    seenMsgIds.add(id);
    if (seenMsgIds.size > 1000) {
        const firstSeen = seenMsgIds.values().next().value;
        seenMsgIds.delete(firstSeen);
    }
    return true;
}

async function startBot(pairingNumber = null, onCodeGenerated = null) {
    if (isStarting && !pairingNumber) {
        return getConnectionStatus();
    }
    isStarting = true;

    try {
        clearReconnectTimer();

        const cleanedNumber = pairingNumber
            ? String(pairingNumber).replace(/[^0-9]/g, '')
            : null;

        if (cleanedNumber) {
            welcomeSentForSession = false;
            cleanupSocket(sock);
            if (fs.existsSync(AUTH_FOLDER)) {
                fs.rmSync(AUTH_FOLDER, { recursive: true, force: true });
            }
            emitStatus({ status: 'pairing', user: null });
        } else {
            emitStatus({ status: 'connecting' });
        }

        const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER);
        const { version } = await fetchLatestBaileysVersion();

        const previousSock = sock;
        const currentSock = makeWASocket({
            version,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: false,
            auth: state,
            browser: ['Ubuntu', 'Chrome', '20.0.04'],
            markOnlineOnConnect: true,
            syncFullHistory: false,
            shouldSyncHistoryMessage: () => false,
            getMessage: async (key) => messageStore.get(key?.id) || undefined
        });

        sock = currentSock;
        cleanupSocket(previousSock);

        currentSock.ev.on('creds.update', saveCreds);

        currentSock.ev.on('connection.update', async (update) => {
            if (currentSock !== sock) return;
            const { connection, lastDisconnect } = update;

            if (connection === 'connecting') {
                emitStatus({ status: cleanedNumber ? 'pairing' : 'connecting' });
            }

            if (connection === 'open') {
                clearReconnectTimer();
                const targets = getOwnerTargets(currentSock);
                const phoneTarget = targets.find((t) => t.endsWith('@s.whatsapp.net')) || targets[0] || null;
                console.log('LANEZ VIEW ONCE UNLOCKED SYSTEMS connected:', phoneTarget || 'unknown');
                emitStatus({
                    status: 'online',
                    user: phoneTarget ? phoneTarget.split('@')[0] : null
                });
                await sendPairingConfirmation(currentSock);
            }

            if (connection === 'close') {
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const isLoggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;

                console.log('WhatsApp connection closed. Status code:', statusCode || 'unknown');
                emitStatus({
                    status: isLoggedOut ? 'disconnected' : 'connecting',
                    user: isLoggedOut ? null : connectionState.user
                });

                if (isLoggedOut) {
                    welcomeSentForSession = false;
                    try {
                        if (fs.existsSync(AUTH_FOLDER)) {
                            fs.rmSync(AUTH_FOLDER, { recursive: true, force: true });
                        }
                    } catch (err) {
                        console.error('Auth wipe error:', err.message);
                    }
                    return;
                }

                clearReconnectTimer();
                reconnectTimer = setTimeout(() => {
                    if (currentSock !== sock) return;
                    startBot().catch((err) => console.error('Reconnect error:', err.message));
                }, 4000);
            }
        });

        let codeSent = false;
        const deliverCode = async () => {
            if (codeSent || !cleanedNumber || !onCodeGenerated) return;
            if (currentSock.authState?.creds?.registered) return;

            codeSent = true;
            try {
                const code = await currentSock.requestPairingCode(cleanedNumber);
                console.log('Pairing code generated for:', cleanedNumber);
                onCodeGenerated(code);
            } catch (err) {
                console.error('Pairing code error:', err.message);
                onCodeGenerated(null);
            }
        };

        if (cleanedNumber && onCodeGenerated) {
            setTimeout(deliverCode, 2500);
        }

        currentSock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (currentSock !== sock) return;
            if (type !== 'notify' && type !== 'append') return;

            for (const msg of messages || []) {
                try {
                    if (!msg?.message || !msg?.key) continue;

                    const replyJid = resolveReplyJid(msg.key);
                    if (!replyJid || replyJid === 'status@broadcast' || replyJid.endsWith('@newsletter')) continue;

                    if (msg.key.participant && msg.key.participantPn) {
                        rememberLidMapping(msg.key.participant, msg.key.participantPn);
                    }

                    const isFirstTime = storeMessage(msg);
                    if (!isFirstTime) continue;

                    const senderJid = normalizeJid(msg.key.participantPn || msg.key.participant || replyJid);
                    const sourceLabel = replyJid.endsWith('@g.us')
                        ? `Group (${replyJid})`
                        : `DM (${senderJid || replyJid})`;

                    // 1. AUTO VIEW ONCE -> DM (live notify events only, when enabled)
                    const incomingMedia = extractMediaPayload(msg.message, true);
                    if (type === 'notify' && incomingMedia?.isViewOnce && botConfig.autoSave) {
                        console.log('Auto View Once detected:', { from: replyJid });
                        await forwardMediaToOwner(
                            currentSock,
                            incomingMedia,
                            sourceLabel,
                            'Auto View Once Unlocked'
                        );
                    }

                    // 2. COMMANDS
                    const body = extractText(msg.message).trim().toLowerCase();
                    if (!body.startsWith(PREFIX)) continue;

                    console.log('CMD HIT:', { type, replyJid, fromMe: Boolean(msg.key.fromMe), body });

                    if (body === `${PREFIX}ping`) {
                        const start = Date.now();
                        await currentSock.sendMessage(replyJid, { text: 'Checking latency...' }, { quoted: msg });
                        const latency = Date.now() - start;
                        const reply = `Pong!\nLatency: ${latency}ms\nAuto-Save: ${botConfig.autoSave ? 'ON' : 'OFF'}\nPowered by @lanez`;
                        await currentSock.sendMessage(replyJid, { text: reply }, { quoted: msg });
                        continue;
                    }

                    if (body === `${PREFIX}status`) {
                        const state = getConnectionStatus();
                        const reply =
`LANEZ BOT STATUS
Status: ${state.status}
User: ${state.user || 'unknown'}
Auto-Save: ${state.autoSave ? 'ON' : 'OFF'}`;
                        await currentSock.sendMessage(replyJid, { text: reply }, { quoted: msg });
                        continue;
                    }

                    if (body === `${PREFIX}autosave on` || body === `${PREFIX}autosave off`) {
                        botConfig.autoSave = body.endsWith('on');
                        saveConfig(botConfig);
                        emitStatus({ autoSave: botConfig.autoSave });
                        await currentSock.sendMessage(
                            replyJid,
                            { text: `Auto-Save is now ${botConfig.autoSave ? 'ON' : 'OFF'}.` },
                            { quoted: msg }
                        );
                        continue;
                    }

                    if (body === `${PREFIX}ok`) {
                        const quoted = extractQuotedMessage(msg.message);
                        if (!quoted) {
                            await currentSock.sendMessage(
                                replyJid,
                                { text: 'Reply to a View Once photo, video, or audio message with .ok.' },
                                { quoted: msg }
                            );
                     continue;
}
const quotedMedia = extractMediaPayload(quoted, false);
if (!quotedMedia) {
await currentSock.sendMessage(
replyJid,
{ text: 'No downloadable media found in the replied message.' },
{ quoted: msg }
);
continue;
}
const savedType = await forwardMediaToOwner(
currentSock,
quotedMedia,
sourceLabel,
'Saved View Once'
);
await currentSock.sendMessage(
replyJid,
{ text: savedType ? Saved ${savedType} to your private DM. : 'Could not save media.' },
{ quoted: msg }
);
}
} catch (err) {
console.error('Message processing error:', err.message);
}
}
});
return getConnectionStatus();
} finally {
isStarting = false;
}
}
module.exports = {
startBot,
getConnectionStatus,
onConnectionStatus
};

