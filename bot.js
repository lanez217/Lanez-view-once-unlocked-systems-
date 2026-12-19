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

let sock = null;
const PREFIX = '.';

async function downloadMediaBuffer(mediaMsg, type) {
    const stream = await downloadContentFromMessage(mediaMsg, type);
    let buffer = Buffer.from([]);
    for await (const chunk of stream) {
        buffer = Buffer.concat([buffer, chunk]);
    }
    return buffer;
}

async function startBot(pairingNumber = null, onCodeGenerated = null) {
    const authFolder = path.join(__dirname, 'auth_info_lanez');

    // Clear stale session before generating a fresh pairing code
    if (pairingNumber && fs.existsSync(authFolder)) {
        try {
            fs.rmSync(authFolder, { recursive: true, force: true });
        } catch (err) {
            console.error('Auth cleanup error:', err.message);
        }
    }

    const { state, saveCreds } = await useMultiFileAuthState(authFolder);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        auth: state,
        browser: ['Ubuntu', 'Chrome', '20.0.04']
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            if (shouldReconnect) {
                setTimeout(() => startBot(), 3000);
            }
        } else if (connection === 'open') {
            console.log('✅ LANEZ VIEW ONCE UNLOCKED SYSTEMS connected!');
            const ownerJid = sock.user.id.split(':')[0] + '@s.whatsapp.net';

            // Send pairing confirmation & @lanez acknowledgement to user's DM
            try {
                const msg =
`🎄 *LANEZ VIEW ONCE UNLOCKED SYSTEMS* 🎄
────────────────────────
✅ *Successfully Paired & Active!*

Your WhatsApp is now linked. Every View Once photo or video you receive will be automatically unlocked and forwarded straight here to your private DM — no command needed!

• Command available: \`.ping\`

🙏 *Special Acknowledgement:*
Powered & crafted with love by *@lanez*
Merry Christmas & Happy Holidays! ✨`;

                await sock.sendMessage(ownerJid, { text: msg });
            } catch (err) {
                console.error('DM confirmation error:', err.message);
            }
        }
    });

    // Generate pairing code cleanly
    if (pairingNumber && onCodeGenerated && !sock.authState.creds.registered) {
        setTimeout(async () => {
            try {
                const cleaned = pairingNumber.replace(/[^0-9]/g, '');
                const code = await sock.requestPairingCode(cleaned);
                onCodeGenerated(code);
            } catch (err) {
                console.error('Pair code error:', err.message);
                onCodeGenerated(null);
            }
        }, 4000);
    }

    // Incoming messages handler
    sock.ev.on('messages.upsert', async ({ messages }) => {
        try {
            const msg = messages[0];
            if (!msg || !msg.message) return;

            const ownerJid = sock.user?.id?.split(':')[0] + '@s.whatsapp.net';
            const from = msg.key.remoteJid;

            // 1. AUTO VIEW ONCE UNLOCKER (No command required)
            const viewOnce =
                msg.message.viewOnceMessage?.message ||
                msg.message.viewOnceMessageV2?.message ||
                msg.message.viewOnceMessageV2Extension?.message;

            if (viewOnce && ownerJid) {
                const img = viewOnce.imageMessage;
                const vid = viewOnce.videoMessage;
                const senderName = msg.pushName || 'Unknown';
                const chatLabel = from.endsWith('@g.us') ? 'a Group Chat' : `DM from ${senderName}`;

                if (img) {
                    const buffer = await downloadMediaBuffer(img, 'image');
                    await sock.sendMessage(ownerJid, {
                        image: buffer,
                        caption: `🔓 *View Once Unlocked* (${chatLabel})${img.caption ? `\n\n_${img.caption}_` : ''}\n\n_— @lanez_`
                    });
                } else if (vid) {
                    const buffer = await downloadMediaBuffer(vid, 'video');
                    await sock.sendMessage(ownerJid, {
                        video: buffer,
                        caption: `🔓 *View Once Unlocked* (${chatLabel})${vid.caption ? `\n\n_${vid.caption}_` : ''}\n\n_— @lanez_`
                    });
                }
            }

            // 2. ONLY COMMAND: .ping
            const body =
                msg.message.conversation ||
                msg.message.extendedTextMessage?.text ||
                msg.message.imageMessage?.caption ||
                msg.message.videoMessage?.caption ||
                '';

            if (body.trim().toLowerCase() === `${PREFIX}ping`) {
                const start = Date.now();
                const sent = await sock.sendMessage(from, { text: '🎄 Checking speed...' }, { quoted: msg });
                const latency = Date.now() - start;
                await sock.sendMessage(from, {
                    text: `🏓 *Pong!*\n⚡ Speed: *${latency}ms*\n🔓 Auto View Once: *Active*\n✨ Powered by *@lanez*`,
                    edit: sent.key
                });
            }
        } catch (err) {
            console.error('Message handler error:', err.message);
        }
    });
}

module.exports = { startBot };