const express = require('express');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'smena-secret-key-2025';

const UPLOADS_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const pool = new Pool({
  connectionString: 'postgresql://neondb_owner:npg_9ZjaXnwWS8iA@ep-hidden-butterfly-bhynb86q-pooler.c-10.eu-central-1.aws.neon.tech/neondb?sslmode=require',
  ssl: { rejectUnauthorized: false }
});

app.use(cors());
app.use((req, res, next) => {
  res.setHeader('ngrok-skip-browser-warning', 'true');
  next();
});
app.use(express.json());
app.use('/uploads', express.static(UPLOADS_DIR));

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname) || '.jpg';
    cb(null, `${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`);
  },
});
const upload = multer({ storage, limits: { fileSize: 15 * 1024 * 1024 } });

const normPhone = (p = '') => {
  const d = String(p).replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : d;
};

function hashPass(pass, salt = crypto.randomBytes(16).toString('hex')) {
  return `${salt}:${crypto.scryptSync(pass, salt, 64).toString('hex')}`;
}

function verifyPass(pass, stored) {
  const [salt, key] = stored.split(':');
  return key === crypto.scryptSync(pass, salt, 64).toString('hex');
}

function distanceMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (v) => (v * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function auth(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Нет токена авторизации' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [payload.id]);
    if (!rows.length) return res.status(401).json({ error: 'Пользователь не найден' });
    req.user = rows[0];
    next();
  } catch {
    res.status(401).json({ error: 'Сессия истекла, войдите снова' });
  }
}

app.get('/', async (_req, res) => {
  res.send('<h2>✅ Сервер «Смена» работает и подключен к облаку Neon!</h2>');
});

app.post('/api/auth/register', async (req, res) => {
  try {
    const { fullName, phone, password } = req.body;
    const p = normPhone(phone);
    if (!fullName || fullName.trim().length < 2) return res.status(400).json({ error: 'Введите имя' });
    if (p.length < 10) return res.status(400).json({ error: 'Неверный формат телефона' });
    if (!password || password.length < 6) return res.status(400).json({ error: 'Пароль от 6 символов' });

    const exists = await pool.query('SELECT id FROM users WHERE phone = $1', [p]);
    if (exists.rows.length) return res.status(400).json({ error: 'Этот телефон уже зарегистрирован' });

    const countRes = await pool.query('SELECT COUNT(*) FROM users');
    const isFirst = parseInt(countRes.rows[0].count, 10) === 0;
    const id = crypto.randomUUID();
    const role = isFirst ? 'boss' : 'worker';
    const approved = isFirst;

    await pool.query(
      'INSERT INTO users (id, full_name, phone, password_hash, role, approved) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, fullName.trim(), p, hashPass(password), role, approved]
    );

    const token = jwt.sign({ id }, JWT_SECRET, { expiresIn: '90d' });
    res.json({ token, user: { id, fullName: fullName.trim(), phone: p, role, approved } });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const p = normPhone(req.body.phone);
    const { rows } = await pool.query('SELECT * FROM users WHERE phone = $1', [p]);
    const user = rows[0];
    if (!user || !verifyPass(req.body.password || '', user.password_hash)) {
      return res.status(400).json({ error: 'Неверный телефон или пароль' });
    }
    const token = jwt.sign({ id: user.id }, JWT_SECRET, { expiresIn: '90d' });
    res.json({
      token,
      user: { id: user.id, fullName: user.full_name, phone: user.phone, role: user.role, approved: user.approved }
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/me', auth, async (req, res) => {
  try {
    const shiftRes = await pool.query(
      'SELECT * FROM shifts WHERE user_id = $1 AND end_time IS NULL ORDER BY id DESC LIMIT 1',
      [req.user.id]
    );
    const settingsRes = await pool.query('SELECT * FROM settings WHERE id = 1');
    res.json({
      user: {
        id: req.user.id,
        fullName: req.user.full_name,
        phone: req.user.phone,
        role: req.user.role,
        approved: req.user.approved
      },
      openShift: shiftRes.rows[0] || null,
      settings: settingsRes.rows[0]
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/shifts/start', auth, upload.single('photo'), async (req, res) => {
  try {
    if (!req.user.approved) return res.status(403).json({ error: 'Доступ ещё не одобрен' });
    if (!req.file) return res.status(400).json({ error: 'Фото с камеры обязательно' });

    const openCheck = await pool.query('SELECT id FROM shifts WHERE user_id = $1 AND end_time IS NULL', [req.user.id]);
    if (openCheck.rows.length) return res.status(400).json({ error: 'Смена уже открыта' });

    const lat = parseFloat(req.body.lat);
    const lon = parseFloat(req.body.lon);
    const { rows: sett } = await pool.query('SELECT * FROM settings WHERE id = 1');
    const s = sett[0];

    const dist = Math.round(distanceMeters(lat, lon, s.site_lat, s.site_lon));
    const inside = dist <= s.site_radius;
    const place = `${s.site_name}, ${dist} м`;

    const now = new Date();
    const [sh, sm] = s.shift_start.split(':').map(Number);
    const isLate = (now.getHours() * 60 + now.getMinutes()) > (sh * 60 + sm + s.late_minutes);
    const photoUrl = `/uploads/${req.file.filename}`;

    const insertRes = await pool.query(`
      INSERT INTO shifts (user_id, start_photo, start_lat, start_lon, start_place, start_inside, is_late)
      VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *
    `, [req.user.id, photoUrl, lat, lon, place, inside, isLate]);

    res.json({ shift: insertRes.rows[0] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/shifts/end', auth, upload.single('photo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Фото с камеры обязательно' });

    const { rows: openShifts } = await pool.query(
      'SELECT * FROM shifts WHERE user_id = $1 AND end_time IS NULL ORDER BY id DESC LIMIT 1',
      [req.user.id]
    );
    if (!openShifts.length) return res.status(400).json({ error: 'Вы не на смене' });

    const lat = parseFloat(req.body.lat);
    const lon = parseFloat(req.body.lon);
    const { rows: sett } = await pool.query('SELECT * FROM settings WHERE id = 1');
    const s = sett[0];

    const dist = Math.round(distanceMeters(lat, lon, s.site_lat, s.site_lon));
    const inside = dist <= s.site_radius;
    const place = `${s.site_name}, ${dist} м`;
    const photoUrl = `/uploads/${req.file.filename}`;

    const updated = await pool.query(`
      UPDATE shifts 
      SET end_time = NOW(), end_photo = $1, end_lat = $2, end_lon = $3, end_place = $4, end_inside = $5
      WHERE id = $6 RETURNING *
    `, [photoUrl, lat, lon, place, inside, openShifts[0].id]);

    res.json({ shift: updated.rows[0] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/boss/dashboard', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });

    const shiftsRes = await pool.query(`
      SELECT s.*, u.full_name as full_name 
      FROM shifts s
      JOIN users u ON s.user_id = u.id
      WHERE s.end_time IS NULL OR s.start_time >= CURRENT_DATE
      ORDER BY s.start_time DESC
    `);

    const workersRes = await pool.query("SELECT id, full_name, phone FROM users WHERE role = 'worker' AND approved = TRUE");
    const pendingRes = await pool.query("SELECT id, full_name, phone, created_at FROM users WHERE role = 'worker' AND approved = FALSE");

    const onShift = shiftsRes.rows.filter(s => !s.end_time);
    const done = shiftsRes.rows.filter(s => s.end_time);
    const absent = workersRes.rows.filter(w => !shiftsRes.rows.some(s => s.user_id === w.id));

    res.json({ onShift, done, absent, pending: pendingRes.rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/boss/workers/:id/approve', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    await pool.query('UPDATE users SET approved = TRUE WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});// ============ ОТЧЁТЫ ДЛЯ РУКОВОДИТЕЛЯ ============

// Список всех смен с фильтром по датам
app.get('/api/boss/report/shifts', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const { from, to, userId } = req.query;
    const params = [];
    let sql = `
      SELECT s.*, u.full_name, u.phone
      FROM shifts s
      JOIN users u ON s.user_id = u.id
      WHERE 1=1
    `;
    if (from) { params.push(from); sql += ` AND s.start_time >= $${params.length}::date`; }
    if (to) { params.push(to); sql += ` AND s.start_time < ($${params.length}::date + INTERVAL '1 day')`; }
    if (userId) { params.push(userId); sql += ` AND s.user_id = $${params.length}`; }
    sql += ' ORDER BY s.start_time DESC LIMIT 1000';
    const { rows } = await pool.query(sql, params);
    res.json({ shifts: rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Сводка по рабочим за период: часы, смены, опоздания
app.get('/api/boss/report/summary', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const { from, to } = req.query;
    const params = [];
    let whereDate = '';
    if (from) { params.push(from); whereDate += ` AND s.start_time >= $${params.length}::date`; }
    if (to) { params.push(to); whereDate += ` AND s.start_time < ($${params.length}::date + INTERVAL '1 day')`; }
    
    const sql = `
      SELECT 
        u.id,
        u.full_name,
        u.phone,
        COUNT(s.id) FILTER (WHERE s.end_time IS NOT NULL) as completed_shifts,
        COUNT(s.id) FILTER (WHERE s.end_time IS NULL) as open_shifts,
        COUNT(s.id) FILTER (WHERE s.is_late = TRUE) as late_count,
        COALESCE(ROUND(SUM(EXTRACT(EPOCH FROM (s.end_time - s.start_time))/3600) FILTER (WHERE s.end_time IS NOT NULL)::numeric, 1), 0) as total_hours
      FROM users u
      LEFT JOIN shifts s ON s.user_id = u.id ${whereDate}
      WHERE u.role = 'worker' AND u.approved = TRUE
      GROUP BY u.id, u.full_name, u.phone
      ORDER BY total_hours DESC, u.full_name
    `;
    const { rows } = await pool.query(sql, params);
    res.json({ summary: rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Список всех рабочих (для фильтра)
app.get('/api/boss/workers', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const { rows } = await pool.query(`
      SELECT id, full_name, phone, approved, created_at
      FROM users WHERE role = 'worker'
      ORDER BY approved DESC, full_name
    `);
    res.json({ workers: rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Удалить рабочего
app.delete('/api/boss/workers/:id', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    await pool.query('DELETE FROM users WHERE id = $1 AND role = $2', [req.params.id, 'worker']);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
// ============ ОТЧЁТЫ ДЛЯ РУКОВОДИТЕЛЯ ============

app.get('/api/boss/report/shifts', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const { from, to, userId } = req.query;
    const params = [];
    let sql = `
      SELECT s.*, u.full_name, u.phone
      FROM shifts s
      JOIN users u ON s.user_id = u.id
      WHERE 1=1
    `;
    if (from) { params.push(from); sql += ` AND s.start_time >= $${params.length}::date`; }
    if (to) { params.push(to); sql += ` AND s.start_time < ($${params.length}::date + INTERVAL '1 day')`; }
    if (userId) { params.push(userId); sql += ` AND s.user_id = $${params.length}`; }
    sql += ' ORDER BY s.start_time DESC LIMIT 1000';
    const { rows } = await pool.query(sql, params);
    res.json({ shifts: rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/boss/report/summary', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const { from, to } = req.query;
    const params = [];
    let whereDate = '';
    if (from) { params.push(from); whereDate += ` AND s.start_time >= $${params.length}::date`; }
    if (to) { params.push(to); whereDate += ` AND s.start_time < ($${params.length}::date + INTERVAL '1 day')`; }
    const sql = `
      SELECT 
        u.id,
        u.full_name,
        u.phone,
        COUNT(s.id) FILTER (WHERE s.end_time IS NOT NULL) as completed_shifts,
        COUNT(s.id) FILTER (WHERE s.end_time IS NULL) as open_shifts,
        COUNT(s.id) FILTER (WHERE s.is_late = TRUE) as late_count,
        COALESCE(ROUND(SUM(EXTRACT(EPOCH FROM (s.end_time - s.start_time))/3600) FILTER (WHERE s.end_time IS NOT NULL)::numeric, 1), 0) as total_hours
      FROM users u
      LEFT JOIN shifts s ON s.user_id = u.id ${whereDate}
      WHERE u.role = 'worker' AND u.approved = TRUE
      GROUP BY u.id, u.full_name, u.phone
      ORDER BY total_hours DESC, u.full_name
    `;
    const { rows } = await pool.query(sql, params);
    res.json({ summary: rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/boss/workers', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const { rows } = await pool.query(`
      SELECT id, full_name, phone, approved, created_at
      FROM users WHERE role = 'worker'
      ORDER BY approved DESC, full_name
    `);
    res.json({ workers: rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/boss/workers/:id', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    await pool.query('DELETE FROM users WHERE id = $1 AND role = $2', [req.params.id, 'worker']);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get('/api/boss/workers', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const { rows } = await pool.query(`SELECT id, full_name, phone, approved, created_at FROM users WHERE role = 'worker' ORDER BY approved DESC, full_name`);
    res.json({ workers: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/boss/workers/:id', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    await pool.query('DELETE FROM users WHERE id = $1 AND role = $2', [req.params.id, 'worker']);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/boss/report/shifts', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const { from, to } = req.query;
    const params = [];
    let sql = `SELECT s.*, u.full_name, u.phone FROM shifts s JOIN users u ON s.user_id = u.id WHERE 1=1`;
    if (from) { params.push(from); sql += ` AND s.start_time >= $${params.length}::date`; }
    if (to) { params.push(to); sql += ` AND s.start_time < ($${params.length}::date + INTERVAL '1 day')`; }
    sql += ' ORDER BY s.start_time DESC LIMIT 1000';
    const { rows } = await pool.query(sql, params);
    res.json({ shifts: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/boss/report/summary', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const { from, to } = req.query;
    const params = [];
    let whereDate = '';
    if (from) { params.push(from); whereDate += ` AND s.start_time >= $${params.length}::date`; }
    if (to) { params.push(to); whereDate += ` AND s.start_time < ($${params.length}::date + INTERVAL '1 day')`; }
    const sql = `SELECT u.id, u.full_name, u.phone, COUNT(s.id) FILTER (WHERE s.end_time IS NOT NULL) as completed_shifts, COUNT(s.id) FILTER (WHERE s.end_time IS NULL) as open_shifts, COUNT(s.id) FILTER (WHERE s.is_late = TRUE) as late_count, COALESCE(ROUND(SUM(EXTRACT(EPOCH FROM (s.end_time - s.start_time))/3600) FILTER (WHERE s.end_time IS NOT NULL)::numeric, 1), 0) as total_hours FROM users u LEFT JOIN shifts s ON s.user_id = u.id ${whereDate} WHERE u.role = 'worker' AND u.approved = TRUE GROUP BY u.id, u.full_name, u.phone ORDER BY total_hours DESC, u.full_name`;
    const { rows } = await pool.query(sql, params);
    res.json({ summary: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.listen(PORT, '0.0.0.0', () => {
  console.log('==============================================');
  console.log(`🚀 Сервер «Смена» запущен на порту ${PORT}`);
  console.log('==============================================');
});
