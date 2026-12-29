const express = require('express');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const crypto = require('crypto');
const { Pool } = require('pg');
const cloudinary = require('cloudinary').v2;

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'smena-secret-key-2025';

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
  secure: true
});

async function uploadToCloudinary(buffer) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder: 'smena', resource_type: 'image', transformation: [{ quality: 'auto', fetch_format: 'auto' }] },
      (err, result) => { if (err) reject(err); else resolve(result.secure_url); }
    );
    stream.end(buffer);
  });
}

const pool = new Pool({
  connectionString: 'postgresql://neondb_owner:npg_9ZjaXnwWS8iA@ep-hidden-butterfly-bhynb86q-pooler.c-10.eu-central-1.aws.neon.tech/neondb?sslmode=require',
  ssl: { rejectUnauthorized: false }
});

app.use(cors());
app.use((req, res, next) => { res.setHeader('ngrok-skip-browser-warning', 'true'); next(); });
app.use(express.json());
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

// Миграция — один раз при старте
(async () => {
  try {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS hourly_rate NUMERIC DEFAULT NULL`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS personnel_number TEXT DEFAULT NULL`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS position TEXT DEFAULT NULL`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS advance NUMERIC DEFAULT 0`);
    await pool.query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS default_rate NUMERIC DEFAULT 0`);
    await pool.query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS tax_percent NUMERIC DEFAULT 13`);
    await pool.query(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_constraint WHERE conname = 'users_role_check') THEN ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('boss','worker','accountant')); END IF; EXCEPTION WHEN others THEN NULL; END $$;`);
    console.log('✅ Миграция применена');
  } catch (e) { console.log('Migration warn:', e.message); }
})();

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
  } catch { res.status(401).json({ error: 'Сессия истекла' }); }
}

// Доступ только для боса или бухгалтера
function requireBossOrAccountant(req, res, next) {
  if (req.user.role !== 'boss' && req.user.role !== 'accountant') return res.status(403).json({ error: 'Доступ запрещён' });
  next();
}

app.get('/', (_req, res) => res.send('<h2>✅ Сервер «СК АТОМ Смена» работает!</h2>'));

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
    await pool.query('INSERT INTO users (id, full_name, phone, password_hash, role, approved) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, fullName.trim(), p, hashPass(password), role, approved]);
    const token = jwt.sign({ id }, JWT_SECRET, { expiresIn: '90d' });
    res.json({ token, user: { id, fullName: fullName.trim(), phone: p, role, approved } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const p = normPhone(req.body.phone);
    const { rows } = await pool.query('SELECT * FROM users WHERE phone = $1', [p]);
    const user = rows[0];
    if (!user || !verifyPass(req.body.password || '', user.password_hash)) return res.status(400).json({ error: 'Неверный телефон или пароль' });
    const token = jwt.sign({ id: user.id }, JWT_SECRET, { expiresIn: '90d' });
    res.json({ token, user: { id: user.id, fullName: user.full_name, phone: user.phone, role: user.role, approved: user.approved } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/me', auth, async (req, res) => {
  try {
    const shiftRes = await pool.query('SELECT * FROM shifts WHERE user_id = $1 AND end_time IS NULL ORDER BY id DESC LIMIT 1', [req.user.id]);
    const settingsRes = await pool.query('SELECT * FROM settings WHERE id = 1');
    res.json({
      user: { id: req.user.id, fullName: req.user.full_name, phone: req.user.phone, role: req.user.role, approved: req.user.approved },
      openShift: shiftRes.rows[0] || null,
      settings: settingsRes.rows[0]
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/shifts/start', auth, upload.single('photo'), async (req, res) => {
  try {
    if (req.user.role !== 'worker') return res.status(403).json({ error: 'Только для рабочих' });
    if (!req.user.approved) return res.status(403).json({ error: 'Доступ ещё не одобрен' });
    if (!req.file) return res.status(400).json({ error: 'Фото обязательно' });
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
    const photoUrl = await uploadToCloudinary(req.file.buffer);
    const r = await pool.query('INSERT INTO shifts (user_id, start_photo, start_lat, start_lon, start_place, start_inside, is_late) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
      [req.user.id, photoUrl, lat, lon, place, inside, isLate]);
    res.json({ shift: r.rows[0] });
  } catch (e) { console.error('shift start:', e); res.status(500).json({ error: e.message }); }
});

app.post('/api/shifts/end', auth, upload.single('photo'), async (req, res) => {
  try {
    if (req.user.role !== 'worker') return res.status(403).json({ error: 'Только для рабочих' });
    if (!req.file) return res.status(400).json({ error: 'Фото обязательно' });
    const { rows: openShifts } = await pool.query('SELECT * FROM shifts WHERE user_id = $1 AND end_time IS NULL ORDER BY id DESC LIMIT 1', [req.user.id]);
    if (!openShifts.length) return res.status(400).json({ error: 'Вы не на смене' });
    const lat = parseFloat(req.body.lat);
    const lon = parseFloat(req.body.lon);
    const { rows: sett } = await pool.query('SELECT * FROM settings WHERE id = 1');
    const s = sett[0];
    const dist = Math.round(distanceMeters(lat, lon, s.site_lat, s.site_lon));
    const inside = dist <= s.site_radius;
    const place = `${s.site_name}, ${dist} м`;
    const photoUrl = await uploadToCloudinary(req.file.buffer);
    const upd = await pool.query('UPDATE shifts SET end_time=NOW(), end_photo=$1, end_lat=$2, end_lon=$3, end_place=$4, end_inside=$5 WHERE id=$6 RETURNING *',
      [photoUrl, lat, lon, place, inside, openShifts[0].id]);
    res.json({ shift: upd.rows[0] });
  } catch (e) { console.error('shift end:', e); res.status(500).json({ error: e.message }); }
});

app.get('/api/boss/dashboard', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const shiftsRes = await pool.query(`SELECT s.*, u.full_name FROM shifts s JOIN users u ON s.user_id = u.id WHERE s.end_time IS NULL OR s.start_time >= CURRENT_DATE ORDER BY s.start_time DESC`);
    const workersRes = await pool.query("SELECT id, full_name, phone FROM users WHERE role='worker' AND approved=TRUE");
    const pendingRes = await pool.query("SELECT id, full_name, phone, created_at FROM users WHERE role='worker' AND approved=FALSE");
    const onShift = shiftsRes.rows.filter(s => !s.end_time);
    const done = shiftsRes.rows.filter(s => s.end_time);
    const absent = workersRes.rows.filter(w => !shiftsRes.rows.some(s => s.user_id === w.id));
    res.json({ onShift, done, absent, pending: pendingRes.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/boss/workers/:id/approve', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    await pool.query('UPDATE users SET approved=TRUE WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Список всех (для boss — всех, для accountant — только рабочих)
app.get('/api/boss/workers', auth, requireBossOrAccountant, async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT id, full_name, phone, approved, hourly_rate, personnel_number, position, advance, role, created_at FROM users WHERE role='worker' ORDER BY approved DESC, full_name`);
    res.json({ workers: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Список бухгалтеров (только для boss)
app.get('/api/boss/accountants', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const { rows } = await pool.query(`SELECT id, full_name, phone, created_at FROM users WHERE role='accountant' ORDER BY full_name`);
    res.json({ accountants: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Создать бухгалтера (только boss)
app.post('/api/boss/accountants', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const { fullName, phone, password } = req.body;
    const p = normPhone(phone);
    if (!fullName || fullName.trim().length < 2) return res.status(400).json({ error: 'Введите имя' });
    if (p.length < 10) return res.status(400).json({ error: 'Неверный формат телефона' });
    if (!password || password.length < 6) return res.status(400).json({ error: 'Пароль от 6 символов' });
    const exists = await pool.query('SELECT id FROM users WHERE phone = $1', [p]);
    if (exists.rows.length) return res.status(400).json({ error: 'Этот телефон уже используется' });
    const id = crypto.randomUUID();
    await pool.query('INSERT INTO users (id, full_name, phone, password_hash, role, approved) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, fullName.trim(), p, hashPass(password), 'accountant', true]);
    res.json({ ok: true, id, fullName: fullName.trim(), phone: p });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Удалить (boss: любых, accountant: только рабочих)
app.delete('/api/boss/workers/:id', auth, requireBossOrAccountant, async (req, res) => {
  try {
    const target = await pool.query('SELECT role FROM users WHERE id=$1', [req.params.id]);
    if (!target.rows.length) return res.status(404).json({ error: 'Пользователь не найден' });
    const targetRole = target.rows[0].role;
    if (targetRole === 'boss') return res.status(403).json({ error: 'Нельзя удалить руководителя' });
    if (req.user.role === 'accountant' && targetRole !== 'worker') return res.status(403).json({ error: 'Бухгалтер удаляет только рабочих' });
    await pool.query('DELETE FROM users WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Одобрение рабочего (boss + accountant)
app.post('/api/accountant/workers/:id/approve', auth, requireBossOrAccountant, async (req, res) => {
  try {
    await pool.query('UPDATE users SET approved=TRUE WHERE id=$1 AND role=$2', [req.params.id, 'worker']);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Ставка (boss + accountant)
app.post('/api/boss/workers/:id/rate', auth, requireBossOrAccountant, async (req, res) => {
  try {
    const rate = req.body.rate === null || req.body.rate === '' ? null : parseFloat(req.body.rate);
    if (rate !== null && (isNaN(rate) || rate < 0 || rate > 100000)) return res.status(400).json({ error: 'Ставка от 0 до 100000' });
    await pool.query('UPDATE users SET hourly_rate=$1 WHERE id=$2 AND role=$3', [rate, req.params.id, 'worker']);
    res.json({ ok: true, rate });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Табельный + должность (boss + accountant)
app.post('/api/boss/workers/:id/info', auth, requireBossOrAccountant, async (req, res) => {
  try {
    const { personnel_number, position } = req.body;
    await pool.query('UPDATE users SET personnel_number=$1, position=$2 WHERE id=$3 AND role=$4',
      [personnel_number || null, position || null, req.params.id, 'worker']);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Аванс (boss + accountant)
app.post('/api/boss/workers/:id/advance', auth, requireBossOrAccountant, async (req, res) => {
  try {
    const adv = req.body.advance === null || req.body.advance === '' ? 0 : parseFloat(req.body.advance);
    if (isNaN(adv) || adv < 0 || adv > 10000000) return res.status(400).json({ error: 'Аванс от 0 до 10 000 000' });
    await pool.query('UPDATE users SET advance=$1 WHERE id=$2 AND role=$3', [adv, req.params.id, 'worker']);
    res.json({ ok: true, advance: adv });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Удалить смену (boss + accountant)
app.delete('/api/boss/shifts/:id', auth, requireBossOrAccountant, async (req, res) => {
  try {
    const r = await pool.query('DELETE FROM shifts WHERE id = $1 RETURNING id', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Смена не найдена' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Отчёты — смены (boss + accountant)
app.get('/api/boss/report/shifts', auth, requireBossOrAccountant, async (req, res) => {
  try {
    const { from, to } = req.query;
    const params = [];
    let sql = `SELECT s.*, u.full_name, u.phone, u.hourly_rate, u.personnel_number, u.position, u.advance FROM shifts s JOIN users u ON s.user_id=u.id WHERE 1=1`;
    if (from) { params.push(from); sql += ` AND s.start_time >= $${params.length}::date`; }
    if (to) { params.push(to); sql += ` AND s.start_time < ($${params.length}::date + INTERVAL '1 day')`; }
    sql += ' ORDER BY s.start_time DESC LIMIT 1000';
    const { rows } = await pool.query(sql, params);
    res.json({ shifts: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Отчёты — сводка (boss + accountant)
app.get('/api/boss/report/summary', auth, requireBossOrAccountant, async (req, res) => {
  try {
    const { from, to } = req.query;
    const params = [];
    let whereDate = '';
    if (from) { params.push(from); whereDate += ` AND s.start_time >= $${params.length}::date`; }
    if (to) { params.push(to); whereDate += ` AND s.start_time < ($${params.length}::date + INTERVAL '1 day')`; }
    const sql = `SELECT u.id, u.full_name, u.phone, u.hourly_rate, u.personnel_number, u.position, u.advance, COUNT(s.id) FILTER (WHERE s.end_time IS NOT NULL) as completed_shifts, COUNT(s.id) FILTER (WHERE s.end_time IS NULL) as open_shifts, COUNT(s.id) FILTER (WHERE s.is_late=TRUE) as late_count, COALESCE(ROUND(SUM(EXTRACT(EPOCH FROM (s.end_time - s.start_time))/3600) FILTER (WHERE s.end_time IS NOT NULL)::numeric, 1), 0) as total_hours FROM users u LEFT JOIN shifts s ON s.user_id=u.id ${whereDate} WHERE u.role='worker' AND u.approved=TRUE GROUP BY u.id, u.full_name, u.phone, u.hourly_rate, u.personnel_number, u.position, u.advance ORDER BY total_hours DESC, u.full_name`;
    const { rows } = await pool.query(sql, params);
    res.json({ summary: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/boss/settings', auth, requireBossOrAccountant, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM settings WHERE id=1');
    res.json({ settings: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Настройки (только boss)
app.post('/api/boss/settings', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const { site_name, site_lat, site_lon, site_radius, shift_start, late_minutes, default_rate, tax_percent } = req.body;
    if (!site_name || !site_name.trim()) return res.status(400).json({ error: 'Укажите название объекта' });
    const lat = parseFloat(site_lat);
    const lon = parseFloat(site_lon);
    if (isNaN(lat) || lat < -90 || lat > 90) return res.status(400).json({ error: 'Неверная широта' });
    if (isNaN(lon) || lon < -180 || lon > 180) return res.status(400).json({ error: 'Неверная долгота' });
    const radius = parseInt(site_radius);
    if (isNaN(radius) || radius < 10 || radius > 10000) return res.status(400).json({ error: 'Радиус от 10 до 10000 м' });
    if (!/^\d{1,2}:\d{2}$/.test(shift_start || '')) return res.status(400).json({ error: 'Время в формате ЧЧ:ММ' });
    const lateMin = parseInt(late_minutes);
    if (isNaN(lateMin) || lateMin < 0 || lateMin > 180) return res.status(400).json({ error: 'Опоздание от 0 до 180 минут' });
    const rate = parseFloat(default_rate || 0);
    if (isNaN(rate) || rate < 0 || rate > 100000) return res.status(400).json({ error: 'Ставка от 0 до 100000' });
    const tax = parseFloat(tax_percent === undefined || tax_percent === '' ? 13 : tax_percent);
    if (isNaN(tax) || tax < 0 || tax > 100) return res.status(400).json({ error: 'Налог от 0 до 100 %' });
    await pool.query('UPDATE settings SET site_name=$1, site_lat=$2, site_lon=$3, site_radius=$4, shift_start=$5, late_minutes=$6, default_rate=$7, tax_percent=$8 WHERE id=1',
      [site_name.trim(), lat, lon, radius, shift_start, lateMin, rate, tax]);
    const { rows } = await pool.query('SELECT * FROM settings WHERE id=1');
    res.json({ settings: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.listen(PORT, '0.0.0.0', () => console.log(`🚀 Сервер «СК АТОМ Смена» запущен на порту ${PORT}`));
