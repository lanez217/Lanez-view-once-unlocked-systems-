const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const { startBot } = require('./bot');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const publicPath = fs.existsSync(path.join(__dirname, 'public'))
    ? path.join(__dirname, 'public')
    : path.join(process.cwd(), 'public');

app.use(express.static(publicPath));

// Stats & ratings (in-memory for simplicity; swap for JSON/DB if you want persistence)
const startTime = Date.now();
let totalVisits = 128;
let ratings = [
    { name: 'Kwame', stars: 5, comment: 'Saved me so many times! Smooth Christmas theme too.', date: 'Dec 2026' },
    { name: 'Ama', stars: 5, comment: 'Paired in 10 seconds and view once goes straight to my DM.', date: 'Dec 2026' },
    { name: 'Kojo', stars: 4, comment: 'Super clean and fast. Shoutout @lanez!', date: 'Dec 2026' }
];

app.get('/api/stats', (req, res) => {
    totalVisits++;
    const uptimeMin = Math.floor((Date.now() - startTime) / 60000);
    const avg = ratings.length
        ? (ratings.reduce((sum, r) => sum + r.stars, 0) / ratings.length).toFixed(1)
        : '5.0';

    res.json({
        visits: totalVisits,
        uptime: uptimeMin >= 60 ? `${(uptimeMin / 60).toFixed(1)}h` : `${uptimeMin}m`,
        avgRating: avg,
        totalRatings: ratings.length
    });
});

app.get('/api/ratings', (req, res) => {
    const avg = ratings.length
        ? (ratings.reduce((sum, r) => sum + r.stars, 0) / ratings.length).toFixed(1)
        : '5.0';
    res.json({ average: avg, count: ratings.length, ratings: ratings.slice(0, 12) });
});

app.post('/api/ratings', (req, res) => {
    const { name, stars, comment } = req.body;
    const score = Math.min(5, Math.max(1, parseInt(stars, 10) || 5));

    const entry = {
        name: (name || 'Anonymous').toString().trim().slice(0, 24),
        stars: score,
        comment: (comment || 'Great bot!').toString().trim().slice(0, 200),
        date: new Date().toLocaleString('en-US', { month: 'short', year: 'numeric' })
    };

    ratings.unshift(entry);
    if (ratings.length > 50) ratings.pop();

    const avg = (ratings.reduce((sum, r) => sum + r.stars, 0) / ratings.length).toFixed(1);
    res.json({ success: true, average: avg, count: ratings.length, ratings: ratings.slice(0, 12) });
});

app.post('/pair', async (req, res) => {
    let { number } = req.body;
    if (!number) return res.status(400).json({ error: 'Phone number is required.' });
    number = number.replace(/[^0-9]/g, '');

    try {
        await startBot(number, (code) => {
            if (code) res.json({ code });
            else res.status(500).json({ error: 'Failed to generate pairing code.' });
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

io.on('connection', (socket) => {
    socket.on('request-code', async (phone) => {
        const cleaned = (phone || '').replace(/[^0-9]/g, '');
        if (!cleaned) return socket.emit('pairing-code', { code: null });

        try {
            await startBot(cleaned, (code) => {
                socket.emit('pairing-code', { code });
            });
        } catch (err) {
            socket.emit('pairing-code', { code: null });
        }
    });
});

app.get('*', (req, res) => {
    res.sendFile(path.join(publicPath, 'index.html'));
});

server.listen(PORT, () => {
    console.log(`🎄 LANEZ VIEW ONCE UNLOCKED SYSTEMS running on port ${PORT}`);
});