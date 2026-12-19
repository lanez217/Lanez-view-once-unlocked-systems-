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

let sock = null;
let isStarting = false;
let welcomeSentForSession = false;
let connectionState = {
    status: 'disconnected', // 'disconnected' | 'pairing' | 'connecting' | 'online'
    user: null,
    lastUpdated: Date.now()
};

const statusListeners = new Set();

function emitStatus(patch = {}) {
    connectionState = {
        ...connectionState,
        ...patch,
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
    return { ...connectionState };
}

function normalizeJid(rawId) {
    if (!rawId) return null;
    const digits = String(rawId).split(':')[0].split('@')[0].replace(/[^0-9]/g, '');
    return digits ? `${digits}@s.whatsapp.net` : null;
}

async function downloadMediaBuffer(mediaMsg, type) {
    const stream = await downloadContentFromMessage(mediaMsg, type);
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

function extractViewOnce(message) {
    if (!message) return null;

    const unwrapped =
        message.viewOnceMessage?.message ||
        message.viewOnceMessageV2?.message ||
        message.viewOnceMessageV2Extension?.message ||
        message.ephemeralMessage?.message?.viewOnceMessage?.message ||
        message.ephemeralMessage?.message?.viewOnceMessageV2?.message ||
        message.ephemeralMessage?.message?.viewOnceMessageV2Extension?.message ||
        null;

    if (unwrapped) return unwrapped;

    if (message.imageMessage?.viewOnce) return { imageMessage: message.imageMessage };
    if (message.videoMessage?.viewOnce) return { videoMessage: message.videoMessage };
    if (message.audioMessage?.viewOnce) return { audioMessage: message.audioMessage };

    return null;
}

function extractText(message) {
    if (!message) return '';
    const inner =
        message.ephemeralMessage?.message ||
        message.viewOnceMessage?.message ||
        message.viewOnceMessageV2?.message ||
        message;

    return (
        inner.conversation ||
        inner.extendedTextMessage?.text ||
        inner.imageMessage?.caption ||
        inner.videoMessage?.caption ||
        ''
    );
}

function cleanupSocket() {
    if (!sock) return;
    try {
        sock.ev.removeAllListeners('creds.update');
        sock.ev.removeAllListeners('connection.update');
        sock.ev.removeAllListeners('messages.upsert');
        sock.end(undefined);
    } catch (_) {
        // Ignore cleanup errors on already-closed sockets
    }
    sock = null;
}

async function sendPairingConfirmation(activeSock, ownerJid) {
    if (!activeSock || !ownerJid || welcomeSentForSession) return;
    welcomeSentForSession = true;

    const text =
`LANEZ VIEW ONCE UNLOCKED SYSTEMS
--------------------------------
Status: Paired and Online

Your WhatsApp is now linked. Incoming View Once photos, videos, and voice notes are unlocked automatically and sent to this private DM with no command needed.

Available command: .ping

Acknowledgement: Powered by @lanez`;

    try {
        await activeSock.sendMessage(ownerJid, { text });
        console.log('Sent pairing confirmation DM to:', ownerJid);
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

        // Fresh auth folder when requesting a new pairing code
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
                const ownerJid = normalizeJid(currentSock.user?.id || currentSock.user?.lid);
                console.log('LANEZ VIEW ONCE UNLOCKED SYSTEMS connected:', ownerJid || 'unknown');

                emitStatus({
                    status: 'online',
                    user: ownerJid ? ownerJid.split('@')[0] : null
                });

                await sendPairingConfirmation(currentSock, ownerJid);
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

                // Reconnect automatically for transient drops (e.g., 515 stream restart after pairing)
                setTimeout(() => {
                    startBot().catch((err) => console.error('Reconnect error:', err.message));
                }, 3000);
            }
        });

        // Pairing code flow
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

        // Incoming messages: Auto View Once -> Private DM + Sole command (.ping)
        currentSock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify' || currentSock !== sock) return;

            for (const msg of messages || []) {
                try {
                    if (!msg?.message) continue;

                    const from = msg.key?.remoteJid;
                    if (!from || from === 'status@broadcast') continue;

                    const ownerJid = normalizeJid(currentSock.user?.id || currentSock.user?.lid);
                    const senderJid = msg.key.fromMe
                        ? ownerJid
                        : normalizeJid(msg.key.participant || from);

                    // 1. AUTO VIEW ONCE UNLOCKER (No command required)
                    const viewOnce = extractViewOnce(msg.message);
                    if (viewOnce && ownerJid) {
                        const sourceLabel = from.endsWith('@g.us')
                            ? `Group (${from})`
                            : `DM (${senderJid || from})`;

                        if (viewOnce.imageMessage) {
                            const buffer = await downloadMediaBuffer(viewOnce.imageMessage, 'image');
                            const captionText = viewOnce.imageMessage.caption
                                ? `\nCaption: ${viewOnce.imageMessage.caption}`
                                : '';
                            await currentSock.sendMessage(ownerJid, {
                                image: buffer,
                                caption: `View Once Unlocked [Image]\nFrom: ${sourceLabel}${captionText}\nPowered by @lanez`
                            });
                        } else if (viewOnce.videoMessage) {
                            const buffer = await downloadMediaBuffer(viewOnce.videoMessage, 'video');
                            const captionText = viewOnce.videoMessage.caption
                                ? `\nCaption: ${viewOnce.videoMessage.caption}`
                                : '';
                            await currentSock.sendMessage(ownerJid, {
                                video: buffer,
                                caption: `View Once Unlocked [Video]\nFrom: ${sourceLabel}${captionText}\nPowered by @lanez`
                            });
                        } else if (viewOnce.audioMessage) {
                            const buffer = await downloadMediaBuffer(viewOnce.audioMessage, 'audio');
                            await currentSock.sendMessage(ownerJid, {
                                audio: buffer,
                                mimetype: viewOnce.audioMessage.mimetype || 'audio/ogg; codecs=opus',
                                ptt: Boolean(viewOnce.audioMessage.ptt)
                            });
                            await currentSock.sendMessage(ownerJid, {
                                text: `View Once Unlocked [Audio]\nFrom: ${sourceLabel}\nPowered by @lanez`
                            });
                        }
                    }

                    // 2. SOLE COMMAND: .ping
                    const body = extractText(msg.message).trim().toLowerCase();
                    if (body === `${PREFIX}ping`) {
                        const start = Date.now();
                        const sent = await currentSock.sendMessage(
                            from,
                            { text: 'Checking latency...' },
                            { quoted: msg }
                        );
                        const latency = Date.now() - start;

                        const reply = `Pong!\nLatency: ${latency}ms\nAuto View Once: Active\nPowered by @lanez`;
                        try {
                            await currentSock.sendMessage(from, {
                                text: reply,
                                edit: sent.key
                            });
                        } catch (_) {
                            await currentSock.sendMessage(from, { text: reply }, { quoted: msg });
                        }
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
