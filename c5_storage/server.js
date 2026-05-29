/**
 * C5 — storage and delivery service
 *
 * MySQL:   stores processed BMP images as LONGBLOB, keyed by jobId
 * MongoDB: collects SNMP node metrics (optional, non-graded)
 *
 * REST API
 *   POST /api/images              — C3 uploads binary BMP (Content-Type: application/octet-stream)
 *   GET  /api/images/:jobId       — browser downloads BMP
 *   GET  /api/images              — list image metadata (JSON)
 *   GET  /api/snmp                — latest SNMP readings from MongoDB
 */

'use strict';

const express  = require('express');
const mysql    = require('mysql2/promise');
const mongoose = require('mongoose');

const app  = express();
const PORT = 5000;

/* ── CORS (browser can hit C5 directly from C1 page) ─────────────────────── */
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

/* Accept raw binary uploads up to 100 MB */
app.use(express.raw({ type: 'application/octet-stream', limit: '100mb' }));
app.use(express.json());

/* ── MySQL connection pool ────────────────────────────────────────────────── */
let db = null;

async function connectMySQL() {
  const cfg = {
    host:             process.env.MYSQL_HOST     || 'c5_mysql',
    port:             parseInt(process.env.MYSQL_PORT || '3306'),
    user:             process.env.MYSQL_USER     || 'root',
    password:         process.env.MYSQL_PASSWORD || 'rootpassword',
    database:         process.env.MYSQL_DATABASE || 'bmp_storage',
    waitForConnections: true,
    connectionLimit:    10,
  };

  for (let attempt = 1; attempt <= 20; attempt++) {
    try {
      const pool = mysql.createPool(cfg);
      await pool.query('SELECT 1');
      db = pool;
      console.log('[C5] Connected to MySQL');
      return;
    } catch (err) {
      console.warn(`[C5] MySQL attempt ${attempt}/20: ${err.message}`);
      await new Promise(r => setTimeout(r, 3000));
    }
  }
  throw new Error('[C5] Could not connect to MySQL after 20 attempts');
}

/* ── MongoDB (optional SNMP store) ───────────────────────────────────────── */
const snmpSchema = new mongoose.Schema({
  node:     String,
  osName:   String,
  cpuPct:   Number,
  ramPct:   Number,
  ts:       { type: Date, default: Date.now },
});
const SnmpReading = mongoose.model('SnmpReading', snmpSchema);

async function connectMongo() {
  const url = process.env.MONGO_URL || 'mongodb://c5_mongo:27017/snmp_metrics';
  try {
    await mongoose.connect(url);
    console.log('[C5] Connected to MongoDB');
  } catch (err) {
    console.warn('[C5] MongoDB unavailable (SNMP disabled):', err.message);
  }
}

/* ── Routes ──────────────────────────────────────────────────────────────── */

/* C3 uploads a processed BMP as raw binary */
app.post('/api/images', async (req, res) => {
  const jobId     = req.headers['x-job-id'];
  const operation = req.headers['x-operation'] || 'unknown';
  const mode      = req.headers['x-mode']      || 'unknown';

  if (!jobId)                       return res.status(400).json({ error: 'X-Job-Id header required' });
  if (!req.body || !req.body.length) return res.status(400).json({ error: 'Empty body' });

  try {
    await db.execute(
      `INSERT INTO images (job_id, operation, mode, image_data, file_size)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE image_data=VALUES(image_data), file_size=VALUES(file_size)`,
      [jobId, operation, mode, req.body, req.body.length]
    );
    console.log(`[C5] Stored image: jobId=${jobId} op=${operation} mode=${mode} size=${req.body.length}B`);
    res.json({ jobId, stored: true });
  } catch (err) {
    console.error('[C5] MySQL insert error:', err.message);
    res.status(500).json({ error: 'Database write error' });
  }
});

/* Browser downloads the processed BMP */
app.get('/api/images/:jobId', async (req, res) => {
  const { jobId } = req.params;
  try {
    const [rows] = await db.execute(
      'SELECT image_data, operation, mode FROM images WHERE job_id = ?',
      [jobId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Image not found' });

    const { image_data, operation, mode } = rows[0];
    res.setHeader('Content-Type', 'image/bmp');
    res.setHeader('Content-Disposition',
      `attachment; filename="${jobId}_${operation}_${mode}.bmp"`);
    res.send(image_data);
  } catch (err) {
    console.error('[C5] MySQL select error:', err.message);
    res.status(500).json({ error: 'Database read error' });
  }
});

/* List all stored images (metadata only) */
app.get('/api/images', async (req, res) => {
  try {
    const [rows] = await db.execute(
      'SELECT job_id, operation, mode, file_size, created_at FROM images ORDER BY created_at DESC'
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: 'Database read error' });
  }
});

/* SNMP ingest (nodes push their metrics here) */
app.post('/api/snmp', async (req, res) => {
  if (mongoose.connection.readyState !== 1)
    return res.status(503).json({ error: 'MongoDB unavailable' });

  const { node, osName, cpuPct, ramPct } = req.body;
  try {
    await SnmpReading.create({ node, osName, cpuPct, ramPct });
    res.json({ stored: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* Return latest SNMP reading per node */
app.get('/api/snmp', async (req, res) => {
  if (mongoose.connection.readyState !== 1)
    return res.json({ available: false, message: 'MongoDB not connected' });

  try {
    const readings = await SnmpReading.aggregate([
      { $sort:  { ts: -1 } },
      { $group: { _id: '$node', latest: { $first: '$$ROOT' } } },
      { $replaceRoot: { newRoot: '$latest' } },
    ]);
    res.json(readings);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ── Startup ──────────────────────────────────────────────────────────────── */
async function main() {
  await connectMySQL();
  connectMongo();   // non-fatal — SNMP is optional
  app.listen(PORT, () => console.log(`[C5] Listening on port ${PORT}`));
}

main().catch(err => { console.error('[C5] Fatal:', err.message); process.exit(1); });
