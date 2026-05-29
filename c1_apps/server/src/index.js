'use strict';

const http    = require('http');
const path    = require('path');
const express = require('express');
const multer  = require('multer');
const crypto  = require('crypto');
const { WebSocketServer }                    = require('ws');
const { connectBroker, publishBmp, onJobDone } = require('./rabbitmq');

const app    = express();
const server = http.createServer(app);
const upload = multer({ storage: multer.memoryStorage() });

app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

/* ── WebSocket server ────────────────────────────────────────────────────── */
const wss = new WebSocketServer({ server, path: '/ws' });

/* jobId → Set<ws>  live watchers */
const watchers = new Map();

/* jobId → downloadUrl  jobs that finished before their watcher arrived.
   Entries self-expire after 5 minutes.                                    */
const completedJobs = new Map();
function cacheJob(jobId, downloadUrl) {
  completedJobs.set(jobId, downloadUrl);
  setTimeout(() => completedJobs.delete(jobId), 5 * 60 * 1000);
}

function pushToWatchers(jobId, downloadUrl) {
  const sockets = watchers.get(jobId);
  let notified  = 0;
  if (sockets) {
    const msg = JSON.stringify({ type: 'job_ready', jobId, downloadUrl });
    for (const ws of sockets) {
      if (ws.readyState === 1 /* OPEN */) { ws.send(msg); notified++; }
    }
    watchers.delete(jobId);
  }
  cacheJob(jobId, downloadUrl);
  console.log(`[C1] job_ready jobId=${jobId} websocket_notified=${notified}`);
}

wss.on('connection', (ws) => {
  ws.on('message', (data) => {
    try {
      const { type, jobId } = JSON.parse(data);
      if (type !== 'watch' || !jobId) return;

      // Job already finished before this socket arrived — deliver immediately
      if (completedJobs.has(jobId)) {
        ws.send(JSON.stringify({
          type: 'job_ready', jobId, downloadUrl: completedJobs.get(jobId),
        }));
        console.log(`[WS] late-deliver jobId=${jobId}`);
        return;
      }

      if (!watchers.has(jobId)) watchers.set(jobId, new Set());
      watchers.get(jobId).add(ws);
      ws._watchJobId = jobId;
      console.log(`[WS] client watching jobId=${jobId}`);
    } catch { /* ignore malformed frames */ }
  });

  ws.on('close', () => {
    const jobId = ws._watchJobId;
    if (jobId && watchers.has(jobId)) {
      watchers.get(jobId).delete(ws);
      if (watchers.get(jobId).size === 0) watchers.delete(jobId);
    }
  });
});

/* ── RabbitMQ: consume bmp.done notifications published by C3 ───────────── */
onJobDone((jobId, downloadUrl) => {
  pushToWatchers(jobId, downloadUrl);
});

/* ── REST: submit encrypt/decrypt job ───────────────────────────────────── */
app.post('/api/encrypt', upload.single('image'), (req, res) => {
  const { passphrase, mode, operation } = req.body;

  if (!req.file)   return res.status(400).json({ error: 'No image file provided' });
  if (!passphrase) return res.status(400).json({ error: 'Passphrase is required' });
  if (!['ECB', 'CBC'].includes(mode))
    return res.status(400).json({ error: 'Mode must be ECB or CBC' });
  if (!['encrypt', 'decrypt'].includes(operation))
    return res.status(400).json({ error: 'Operation must be encrypt or decrypt' });

  // Salt and IV must be deterministic so decrypt derives the same key as encrypt.
  // Random values here were the root cause of corrupted decryption output.
  const salt = crypto.createHash('sha256').update(passphrase).digest().slice(0, 16);
  const key  = crypto.pbkdf2Sync(passphrase, salt, 100000, 32, 'sha256');
  const iv   = mode !== 'ECB'
    ? crypto.createHmac('sha256', passphrase).update('bmp-iv-v1').digest().slice(0, 16)
    : null;
  const messageId  = crypto.randomUUID();
  const routingKey = `bmp.${operation}.${mode.toLowerCase()}`;

  const headers = {
    operation, mode,
    key:        key.toString('hex'),
    salt:       salt.toString('hex'),
    iterations: 100000,
    keyLength:  32,
    ...(iv ? { iv: iv.toString('hex') } : {}),
  };

  try {
    publishBmp({ buffer: req.file.buffer, headers, routingKey, messageId });
    res.json({ status: 'queued', jobId: messageId });
  } catch (err) {
    console.error('[Route] Failed to publish:', err.message);
    res.status(503).json({ error: 'Failed to queue job — broker unavailable' });
  }
});

/* ── REST: fallback status poll (browser queries if WS message was missed) ─ */
app.get('/api/jobs/:jobId/status', (req, res) => {
  const url = completedJobs.get(req.params.jobId);
  res.json(url ? { ready: true, downloadUrl: url } : { ready: false });
});

/* ── Start ───────────────────────────────────────────────────────────────── */
connectBroker().then(() => {
  server.listen(3000, () => console.log('[C1] Server running on http://localhost:3000'));
});
