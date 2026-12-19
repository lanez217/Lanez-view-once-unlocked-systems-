const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');

const {
    startBot,
    getConnectionStatus,
    onConnectionStatus
} = require('./bot');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: '*' }
});

const PORT = process.env.PORT || 3000;
const START_TIME = Date.now();
const RATINGS_FILE = path.join(__dirname, 'ratings.json');
const STATS_FILE = path.join(__dirname, 'stats.json');

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// --- Stats persistence ---
function loadStats() {
    try {
        if (fs.existsSync(STATS_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
            return { visits: Number(parsed.visits) || 0 };
        }
    } catch (_) {}
    return { visits: 0 };
}

function saveStats(stats) {
    try {
        fs.writeFileSync(STATS_FILE, JSON.stringify(stats, null, 2), 'utf8');
    } catch (err) {
        console.error('Failed to save stats.json:', err.message);
    }
}

let stats = loadStats();

function formatUptime(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);

    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${mins}m`;
    return `${mins}m`;
}

// --- Ratings persistence ---
function loadRatings() {
    try {
        if (fs.existsSync(RATINGS_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(RATINGS_FILE, 'utf8'));
            if (Array.isArray(parsed)) return parsed;
        }
    } catch (_) {}
    return [];
}

function saveRatings(ratings) {
    try {
        fs.writeFileSync(RATINGS_FILE, JSON.stringify(ratings, null, 2), 'utf8');
    } catch (err) {
        console.error('Failed to save ratings.json:', err.message);
    }
}

function buildRatingsPayload() {
    const ratings = loadRatings();
    const count = ratings.length;
    const avg = count
        ? (ratings.reduce((sum, r) => sum + (Number(r.stars) || 0), 0) / count).toFixed(1)
        : '0.0';
    return { average: avg, count, ratings };
}

// --- Broadcast bot status over Socket.io ---
const unsubscribeStatus = onConnectionStatus((status) => {
    io.emit('bot-status', status);
});

io.on('connection', (socket) => {
    socket.emit('bot-status', getConnectionStatus());
});

// --- Routes ---
app.get('/api/stats', (req, res) => {
    stats.visits += 1;
    saveStats(stats);

    res.json({
        uptime: formatUptime(Date.now() - START_TIME),
        visits: stats.visits,
        deployment: 'successful',
        bot: getConnectionStatus()
    });
});

app.get('/api/bot-status', (req, res) => {
    res.json(getConnectionStatus());
});

app.get('/api/ratings', (req, res) => {
    res.json(buildRatingsPayload());
});

app.post('/api/ratings', (req, res) => {
    const name = String(req.body?.name || 'Anonymous').trim().slice(0, 40) || 'Anonymous';
    const comment = String(req.body?.comment || '').trim().slice(0, 280);
    const stars = Math.min(5, Math.max(1, Number(req.body?.stars) || 5));

    if (!comment) {
        return res.status(400).json({ success: false, error: 'Comment is required.' });
    }

    const ratings = loadRatings();
    ratings.unshift({
        name,
        stars,
        comment,
        date: new Date().toLocaleDateString()
    });
    saveRatings(ratings.slice(0, 50));

    return res.json({ success: true, ...buildRatingsPayload() });
});

app.post('/pair', async (req, res) => {
    const cleaned = String(req.body?.number || '').replace(/[^0-9]/g, '');
    if (!cleaned || cleaned.length < 8) {
        return res.status(400).json({ error: 'Enter a valid phone number with country code.' });
    }

    let responded = false;
    const timeout = setTimeout(() => {
        if (!responded) {
            responded = true;
            res.status(504).json({ error: 'Pairing code timed out. Try again.' });
        }
    }, 15000);

    try {
        await startBot(cleaned, (code) => {
            clearTimeout(timeout);
            if (code) {
                io.emit('pairing-code', { code });
            }
            if (!responded) {
                responded = true;
                if (code) {
                    res.json({ code });
                } else {
                    res.status(500).json({ error: 'Failed to generate pairing code.' });
                }
            }
        });
    } catch (err) {
        clearTimeout(timeout);
        console.error('/pair error:', err.message);
        if (!responded) {
            responded = true;
            res.status(500).json({ error: 'Pairing request failed.' });
        }
    }
});

// Fallback to dashboard
app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Graceful shutdown
function shutdown(signal) {
    console.log(`Received ${signal}, shutting down cleanly...`);
    unsubscribeStatus();
    server.close(() => process.exit(0));
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(PORT, () => {
    console.log(`LANEZ VIEW ONCE UNLOCKED SYSTEMS listening on port ${PORT}`);
    // Auto-resume existing session on boot without wiping auth_info_lanez
    startBot().catch((err) => {
        console.error('Initial bot startup error:', err.message);
    });
});
