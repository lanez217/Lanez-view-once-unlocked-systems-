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

function loadConfig() {
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
            return { autoSave: parsed.autoSave !== false };
        }
    } catch (_) {}
    return { autoSave: true };
}

function saveConfig(cfg) {
    try {
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
    } catch (err) {
        console.error('Failed to save bot_config.json:', err.message);
    }
}

let botConfig = loadConfig();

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
    const str = String(rawId);
    if (str.endsWith('@lid')) return str.split(':')[0] + '@lid';
    const digits = str.split(':')[0].split('@')[0].replace(/[^0-9]/g, '');
    return digits ? `${digits}@s.whatsapp.net` : null;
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

function cleanupSocket() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (!sock) return;
    try {
        sock.ev.removeAllListeners('creds.update');
        sock.ev.removeAllListeners('connection.update');
        sock.ev.removeAllListeners('messages.upsert');
        sock.end(undefined);
    } catch (_) {}
    sock = null;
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

async function startBot(pairingNumber = null, onCodeGenerated = null) {
    if (isStarting && !pairingNumber) {
        return getConnectionStatus();
    }
    isStarting = true;

    try {
        const cleanedNumber = pairingNumber
            ? String(pairingNumber).replace(/[^0-9]/g, '')
            : null;

        if (cleanedNumber) {
            welcomeSentForSession = false;
            cleanupSocket();
            if (fs.existsSync(AUTH_FOLDER)) {
                fs.rmSync(AUTH_FOLDER, { recursive: true, force: true });
            }
            emitStatus({ status: 'pairing', user: null });
        } else {
            emitStatus({ status: 'connecting' });
        }

        const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER);
        const { version } = await fetchLatestBaileysVersion();

        cleanupSocket();

        const currentSock = makeWASocket({
            version,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: false,
            auth: state,
            browser: ['Ubuntu', 'Chrome', '20.0.04'],
            markOnlineOnConnect: true,
            syncFullHistory: false
        });

        sock = currentSock;
        currentSock.ev.on('creds.update', saveCreds);

        currentSock.ev.on('connection.update', async (update) => {
            if (currentSock !== sock) return;
            const { connection, lastDisconnect } = update;

            if (connection === 'connecting') {
                emitStatus({ status: cleanedNumber ? 'pairing' : 'connecting' });
            }

            if (connection === 'open') {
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

                reconnectTimer = setTimeout(() => {
                    startBot().catch((err) => console.error('Reconnect error:', err.message));
                }, 3000);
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
                    if (!msg?.message) continue;
                    const from = msg.key?.remoteJid;
                    if (!from || from === 'status@broadcast' || from.endsWith('@newsletter')) continue;

                    const senderJid = normalizeJid(msg.key.participant || from);
                    const sourceLabel = from.endsWith('@g.us')
                        ? `Group (${from})`
                        : `DM (${senderJid || from})`;

                    // 1. AUTO VIEW ONCE -> DM (live notify events only, when enabled)
                    const incomingMedia = extractMediaPayload(msg.message, true);
                    if (type === 'notify' && incomingMedia?.isViewOnce && botConfig.autoSave) {
                        console.log('Auto View Once detected:', { from });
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

                    console.log('CMD HIT:', { type, from, fromMe: Boolean(msg.key.fromMe), body });

                    if (body === `${PREFIX}ping`) {
                        const start = Date.now();
                        const sent = await currentSock.sendMessage(
                            from,
                            { text: 'Checking latency...' },
                            { quoted: msg }
                        );
                        const latency = Date.now() - start;
                        const reply = `Pong!\nLatency: ${latency}ms\nAuto-Save: ${botConfig.autoSave ? 'ON' : 'OFF'}\nPowered by @lanez`;
                        try {
                            await currentSock.sendMessage(from, { text: reply, edit: sent.key });
                        } catch (_) {
                            await currentSock.sendMessage(from, { text: reply }, { quoted: msg });
                        }
                        continue;
                    }

                    if (body === `${PREFIX}status`) {
                        const state = getConnectionStatus();
                        const reply =
`LANEZ BOT STATUS
Status: ${state.status}
User: ${state.user || 'unknown'}
Auto-Save: ${state.autoSave ? 'ON' : 'OFF'}`;
                        await currentSock.sendMessage(from, { text: reply }, { quoted: msg });
                        continue;
                    }

                    if (body === `${PREFIX}autosave on` || body === `${PREFIX}autosave off`) {
                        botConfig.autoSave = body.endsWith('on');
                        saveConfig(botConfig);
                        emitStatus({ autoSave: botConfig.autoSave });
                        await currentSock.sendMessage(
                            from,
                            { text: `Auto-Save is now ${botConfig.autoSave ? 'ON' : 'OFF'}.` },
                            { quoted: msg }
                        );
                        continue;
                    }

                    // Reply-to-save command: .ok
                    if (body === `${PREFIX}ok`) {
                        const quoted = extractQuotedMessage(msg.message);
                        if (!quoted) {
                            await currentSock.sendMessage(
                                from,
                                { text: 'Reply to a View Once photo, video, or audio message with .ok.' },
                                { quoted: msg }
                            );
                            continue;
                        }

                        const quotedMedia = extractMediaPayload(quoted, false);
                        if (!quotedMedia) {
                            await currentSock.sendMessage(
                                from,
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
                            from,
                            { text: savedType ? `Saved ${savedType} to your private DM.` : 'Could not save media.' },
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
