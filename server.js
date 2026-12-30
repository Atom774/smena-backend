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

// Палитра цветов для объектов
const SITE_COLORS = ['#3b82f6', '#22c55e', '#f59e0b', '#a855f7', '#ec4899', '#06b6d4', '#ef4444', '#84cc16', '#f97316', '#14b8a6'];

// =============== МИГРАЦИЯ ===============
(async () => {
  try {
    // Базовые миграции сотрудников
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS hourly_rate NUMERIC DEFAULT NULL`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS personnel_number TEXT DEFAULT NULL`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS position TEXT DEFAULT NULL`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS advance NUMERIC DEFAULT 0`);
    await pool.query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS default_rate NUMERIC DEFAULT 0`);
    await pool.query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS tax_percent NUMERIC DEFAULT 13`);

    // Роли (бухгалтер)
    await pool.query(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_constraint WHERE conname = 'users_role_check') THEN ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('boss','worker','accountant')); END IF; EXCEPTION WHEN others THEN NULL; END $$;`);

    // НОВОЕ: таблица объектов
    await pool.query(`
      CREATE TABLE IF NOT EXISTS sites (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        lat NUMERIC NOT NULL,
        lon NUMERIC NOT NULL,
        color TEXT DEFAULT '#3b82f6',
        archived BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // НОВОЕ: индивидуальные ставки «сотрудник × объект»
    await pool.query(`
      CREATE TABLE IF NOT EXISTS worker_rates (
        id SERIAL PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        site_id INT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
        rate NUMERIC NOT NULL,
        UNIQUE (user_id, site_id)
      );
    `);

    // НОВОЕ: в сменах — ссылка на объект
    await pool.query(`ALTER TABLE shifts ADD COLUMN IF NOT EXISTS site_id INT REFERENCES sites(id) ON DELETE SET NULL`);

    // МИГРАЦИЯ: если в sites пусто, но в settings есть объект → создаём его как первый site
    const siteCount = await pool.query('SELECT COUNT(*) FROM sites');
    if (parseInt(siteCount.rows[0].count, 10) === 0) {
      const { rows: s } = await pool.query('SELECT * FROM settings WHERE id = 1');
      if (s.length) {
        const sett = s[0];
        const siteRes = await pool.query(
          'INSERT INTO sites (name, lat, lon, color) VALUES ($1, $2, $3, $4) RETURNING id',
          [sett.site_name || 'Основной объект', sett.site_lat || 55.7558, sett.site_lon || 37.6173, SITE_COLORS[0]]
        );
        const newSiteId = siteRes.rows[0].id;
        // Привязываем все существующие смены к этому объекту
        await pool.query('UPDATE shifts SET site_id = $1 WHERE site_id IS NULL', [newSiteId]);
        console.log(`✅ Создан первый объект (id=${newSiteId}) и привязаны все старые смены`);
      }
    }

    console.log('✅ Миграция объектов применена');
  } catch (e) { console.log('Migration warn:', e.message); }
})();

// =============== УТИЛИТЫ ===============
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

// Находит ближайший объект к точке + расстояние
async function findNearestSite(lat, lon) {
  const { rows } = await pool.query('SELECT * FROM sites WHERE archived = FALSE');
  if (!rows.length) return { site: null, dist: 99999 };
  let best = { site: null, dist: 99999 };
  for (const s of rows) {
    const d = Math.round(distanceMeters(lat, lon, parseFloat(s.lat), parseFloat(s.lon)));
    if (d < best.dist) best = { site: s, dist: d };
  }
  return best;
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

function requireBossOrAccountant(req, res, next) {
  if (req.user.role !== 'boss' && req.user.role !== 'accountant') return res.status(403).json({ error: 'Доступ запрещён' });
  next();
}

// =============== МАРШРУТЫ ===============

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
    const shiftRes = await pool.query('SELECT s.*, st.name as site_name, st.color as site_color FROM shifts s LEFT JOIN sites st ON s.site_id = st.id WHERE s.user_id = $1 AND s.end_time IS NULL ORDER BY s.id DESC LIMIT 1', [req.user.id]);
    const settingsRes = await pool.query('SELECT * FROM settings WHERE id = 1');
    const sitesRes = await pool.query('SELECT id, name, color FROM sites WHERE archived = FALSE ORDER BY name');
    res.json({
      user: { id: req.user.id, fullName: req.user.full_name, phone: req.user.phone, role: req.user.role, approved: req.user.approved },
      openShift: shiftRes.rows[0] || null,
      settings: settingsRes.rows[0],
      sites: sitesRes.rows
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// =============== СМЕНЫ (с автоопределением объекта) ===============

app.post('/api/shifts/start', auth, upload.single('photo'), async (req, res) => {
  try {
    if (req.user.role !== 'worker') return res.status(403).json({ error: 'Только для рабочих' });
    if (!req.user.approved) return res.status(403).json({ error: 'Доступ ещё не одобрен' });
    if (!req.file) return res.status(400).json({ error: 'Фото обязательно' });
    const openCheck = await pool.query('SELECT id FROM shifts WHERE user_id = $1 AND end_time IS NULL', [req.user.id]);
    if (openCheck.rows.length) return res.status(400).json({ error: 'Смена уже открыта' });
    const lat = parseFloat(req.body.lat);
    const lon = parseFloat(req.body.lon);
    const manualSiteId = req.body.site_id ? parseInt(req.body.site_id) : null;
    const { rows: sett } = await pool.query('SELECT * FROM settings WHERE id = 1');
    const s = sett[0];
    const radius = s.site_radius || 300;

    // Определяем объект: либо вручную выбран, либо ближайший
    let siteId = manualSiteId;
    let siteName = 'Вне объекта';
    let siteColor = '#64748b';
    let dist = 0;

    if (manualSiteId) {
      const sq = await pool.query('SELECT * FROM sites WHERE id = $1 AND archived = FALSE', [manualSiteId]);
      if (sq.rows.length) {
        const site = sq.rows[0];
        dist = Math.round(distanceMeters(lat, lon, parseFloat(site.lat), parseFloat(site.lon)));
        siteName = site.name;
        siteColor = site.color;
      }
    } else {
      const nearest = await findNearestSite(lat, lon);
      if (nearest.site) {
        siteId = nearest.site.id;
        dist = nearest.dist;
        siteName = nearest.site.name;
        siteColor = nearest.site.color;
      }
    }

    const inside = siteId && dist <= radius;
    const place = siteId ? `${siteName}, ${dist} м` : 'Вне рабочей зоны';
    const now = new Date();
    const [sh, sm] = (s.shift_start || '09:00').split(':').map(Number);
    const isLate = (now.getHours() * 60 + now.getMinutes()) > (sh * 60 + sm + (s.late_minutes || 10));
    const photoUrl = await uploadToCloudinary(req.file.buffer);

    const r = await pool.query(
      'INSERT INTO shifts (user_id, site_id, start_photo, start_lat, start_lon, start_place, start_inside, is_late) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
      [req.user.id, siteId, photoUrl, lat, lon, place, inside, isLate]
    );
    res.json({ shift: { ...r.rows[0], site_name: siteName, site_color: siteColor } });
  } catch (e) { console.error('shift start:', e); res.status(500).json({ error: e.message }); }
});

app.post('/api/shifts/end', auth, upload.single('photo'), async (req, res) => {
  try {
    if (req.user.role !== 'worker') return res.status(403).json({ error: 'Только для рабочих' });
    if (!req.file) return res.status(400).json({ error: 'Фото обязательно' });
    const { rows: openShifts } = await pool.query('SELECT * FROM shifts WHERE user_id = $1 AND end_time IS NULL ORDER BY id DESC LIMIT 1', [req.user.id]);
    if (!openShifts.length) return res.status(400).json({ error: 'Вы не на смене' });
    const open = openShifts[0];
    const lat = parseFloat(req.body.lat);
    const lon = parseFloat(req.body.lon);
    const { rows: sett } = await pool.query('SELECT * FROM settings WHERE id = 1');
    const radius = sett[0].site_radius || 300;

    // В конце смены — сравниваем с тем же объектом, на котором была открыта смена
    let dist = 0, inside = false, place = 'Вне рабочей зоны';
    if (open.site_id) {
      const sq = await pool.query('SELECT * FROM sites WHERE id = $1', [open.site_id]);
      if (sq.rows.length) {
        const site = sq.rows[0];
        dist = Math.round(distanceMeters(lat, lon, parseFloat(site.lat), parseFloat(site.lon)));
        inside = dist <= radius;
        place = `${site.name}, ${dist} м`;
      }
    }

    const photoUrl = await uploadToCloudinary(req.file.buffer);
    const upd = await pool.query(
      'UPDATE shifts SET end_time=NOW(), end_photo=$1, end_lat=$2, end_lon=$3, end_place=$4, end_inside=$5 WHERE id=$6 RETURNING *',
      [photoUrl, lat, lon, place, inside, open.id]
    );
    res.json({ shift: upd.rows[0] });
  } catch (e) { console.error('shift end:', e); res.status(500).json({ error: e.message }); }
});

// =============== КАБИНЕТ БОССА ===============

app.get('/api/boss/dashboard', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const shiftsRes = await pool.query(`
      SELECT s.*, u.full_name, st.name as site_name, st.color as site_color 
      FROM shifts s 
      JOIN users u ON s.user_id = u.id 
      LEFT JOIN sites st ON s.site_id = st.id
      WHERE s.end_time IS NULL OR s.start_time >= CURRENT_DATE 
      ORDER BY s.start_time DESC
    `);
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

app.get('/api/boss/workers', auth, requireBossOrAccountant, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT u.id, u.full_name, u.phone, u.approved, u.hourly_rate, u.personnel_number, u.position, u.advance, u.role, u.created_at,
        (SELECT json_agg(json_build_object('site_id', wr.site_id, 'rate', wr.rate)) FROM worker_rates wr WHERE wr.user_id = u.id) as site_rates
      FROM users u WHERE u.role='worker' 
      ORDER BY u.approved DESC, u.full_name
    `);
    res.json({ workers: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/boss/accountants', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const { rows } = await pool.query(`SELECT id, full_name, phone, created_at FROM users WHERE role='accountant' ORDER BY full_name`);
    res.json({ accountants: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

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

app.post('/api/accountant/workers/:id/approve', auth, requireBossOrAccountant, async (req, res) => {
  try {
    await pool.query('UPDATE users SET approved=TRUE WHERE id=$1 AND role=$2', [req.params.id, 'worker']);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/boss/workers/:id/rate', auth, requireBossOrAccountant, async (req, res) => {
  try {
    const rate = req.body.rate === null || req.body.rate === '' ? null : parseFloat(req.body.rate);
    if (rate !== null && (isNaN(rate) || rate < 0 || rate > 100000)) return res.status(400).json({ error: 'Ставка от 0 до 100000' });
    await pool.query('UPDATE users SET hourly_rate=$1 WHERE id=$2 AND role=$3', [rate, req.params.id, 'worker']);
    res.json({ ok: true, rate });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// НОВОЕ: ставка сотрудника на конкретном объекте
app.post('/api/boss/workers/:id/site-rate', auth, requireBossOrAccountant, async (req, res) => {
  try {
    const { site_id, rate } = req.body;
    const siteId = parseInt(site_id);
    if (isNaN(siteId)) return res.status(400).json({ error: 'Укажите объект' });
    if (rate === null || rate === '') {
      // Удалить индивидуальную ставку по объекту
      await pool.query('DELETE FROM worker_rates WHERE user_id = $1 AND site_id = $2', [req.params.id, siteId]);
      return res.json({ ok: true, deleted: true });
    }
    const r = parseFloat(rate);
    if (isNaN(r) || r < 0 || r > 100000) return res.status(400).json({ error: 'Ставка от 0 до 100000' });
    await pool.query(`
      INSERT INTO worker_rates (user_id, site_id, rate) VALUES ($1, $2, $3)
      ON CONFLICT (user_id, site_id) DO UPDATE SET rate = EXCLUDED.rate
    `, [req.params.id, siteId, r]);
    res.json({ ok: true, rate: r });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/boss/workers/:id/info', auth, requireBossOrAccountant, async (req, res) => {
  try {
    const { personnel_number, position } = req.body;
    await pool.query('UPDATE users SET personnel_number=$1, position=$2 WHERE id=$3 AND role=$4',
      [personnel_number || null, position || null, req.params.id, 'worker']);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/boss/workers/:id/advance', auth, requireBossOrAccountant, async (req, res) => {
  try {
    const adv = req.body.advance === null || req.body.advance === '' ? 0 : parseFloat(req.body.advance);
    if (isNaN(adv) || adv < 0 || adv > 10000000) return res.status(400).json({ error: 'Аванс от 0 до 10 000 000' });
    await pool.query('UPDATE users SET advance=$1 WHERE id=$2 AND role=$3', [adv, req.params.id, 'worker']);
    res.json({ ok: true, advance: adv });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/boss/shifts/:id', auth, requireBossOrAccountant, async (req, res) => {
  try {
    const r = await pool.query('DELETE FROM shifts WHERE id = $1 RETURNING id', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Смена не найдена' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// =============== ОБЪЕКТЫ (НОВОЕ) ===============

// Список объектов (все могут смотреть)
app.get('/api/sites', auth, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM sites WHERE archived = FALSE ORDER BY name');
    res.json({ sites: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Создать объект (только boss)
app.post('/api/boss/sites', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const { name, lat, lon, color } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: 'Название объекта обязательно' });
    const la = parseFloat(lat);
    const lo = parseFloat(lon);
    if (isNaN(la) || la < -90 || la > 90) return res.status(400).json({ error: 'Неверная широта' });
    if (isNaN(lo) || lo < -180 || lo > 180) return res.status(400).json({ error: 'Неверная долгота' });

    // Выбираем свободный цвет из палитры, если не передан
    let siteColor = color;
    if (!siteColor) {
      const used = await pool.query('SELECT color FROM sites WHERE archived = FALSE');
      const usedColors = used.rows.map(r => r.color);
      siteColor = SITE_COLORS.find(c => !usedColors.includes(c)) || SITE_COLORS[Math.floor(Math.random() * SITE_COLORS.length)];
    }

    const r = await pool.query(
      'INSERT INTO sites (name, lat, lon, color) VALUES ($1, $2, $3, $4) RETURNING *',
      [name.trim(), la, lo, siteColor]
    );
    res.json({ site: r.rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Обновить объект
app.put('/api/boss/sites/:id', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const { name, lat, lon, color } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: 'Название обязательно' });
    const la = parseFloat(lat);
    const lo = parseFloat(lon);
    if (isNaN(la) || isNaN(lo)) return res.status(400).json({ error: 'Неверные координаты' });
    const r = await pool.query(
      'UPDATE sites SET name=$1, lat=$2, lon=$3, color=COALESCE($4, color) WHERE id=$5 RETURNING *',
      [name.trim(), la, lo, color || null, req.params.id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Объект не найден' });
    res.json({ site: r.rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Архивировать объект (не удаляем совсем, чтобы старые смены не потерялись)
app.delete('/api/boss/sites/:id', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const sitesCount = await pool.query('SELECT COUNT(*) FROM sites WHERE archived = FALSE');
    if (parseInt(sitesCount.rows[0].count, 10) <= 1) return res.status(400).json({ error: 'Нельзя удалить последний объект' });
    await pool.query('UPDATE sites SET archived = TRUE WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// =============== ОТЧЁТЫ ===============

app.get('/api/boss/report/shifts', auth, requireBossOrAccountant, async (req, res) => {
  try {
    const { from, to, site_id } = req.query;
    const params = [];
    let sql = `
      SELECT s.*, u.full_name, u.phone, u.hourly_rate, u.personnel_number, u.position, u.advance,
        st.name as site_name, st.color as site_color,
        wr.rate as site_rate
      FROM shifts s 
      JOIN users u ON s.user_id=u.id 
      LEFT JOIN sites st ON s.site_id = st.id
      LEFT JOIN worker_rates wr ON wr.user_id = u.id AND wr.site_id = s.site_id
      WHERE 1=1
    `;
    if (from) { params.push(from); sql += ` AND s.start_time >= $${params.length}::date`; }
    if (to) { params.push(to); sql += ` AND s.start_time < ($${params.length}::date + INTERVAL '1 day')`; }
    if (site_id) { params.push(parseInt(site_id)); sql += ` AND s.site_id = $${params.length}`; }
    sql += ' ORDER BY s.start_time DESC LIMIT 2000';
    const { rows } = await pool.query(sql, params);
    res.json({ shifts: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Сводка с учётом объектных ставок (сложнее, считаем за каждую смену отдельно)
app.get('/api/boss/report/summary', auth, requireBossOrAccountant, async (req, res) => {
  try {
    const { from, to, site_id } = req.query;
    const params = [];
    let whereDate = '';
    if (from) { params.push(from); whereDate += ` AND s.start_time >= $${params.length}::date`; }
    if (to) { params.push(to); whereDate += ` AND s.start_time < ($${params.length}::date + INTERVAL '1 day')`; }
    let whereSite = '';
    if (site_id) { params.push(parseInt(site_id)); whereSite = ` AND s.site_id = $${params.length}`; }

    const sql = `
      SELECT 
        u.id, u.full_name, u.phone, u.hourly_rate, u.personnel_number, u.position, u.advance,
        COUNT(s.id) FILTER (WHERE s.end_time IS NOT NULL) as completed_shifts,
        COUNT(s.id) FILTER (WHERE s.end_time IS NULL) as open_shifts,
        COUNT(s.id) FILTER (WHERE s.is_late=TRUE) as late_count,
        COALESCE(SUM(EXTRACT(EPOCH FROM (s.end_time - s.start_time))/3600) FILTER (WHERE s.end_time IS NOT NULL), 0) as total_hours,
        COALESCE(SUM(
          CASE 
            WHEN s.end_time IS NOT NULL THEN
              (EXTRACT(EPOCH FROM (s.end_time - s.start_time))/3600) * COALESCE(wr.rate, u.hourly_rate, (SELECT default_rate FROM settings WHERE id=1), 0)
            ELSE 0
          END
        ), 0) as gross_salary
      FROM users u 
      LEFT JOIN shifts s ON s.user_id=u.id ${whereDate} ${whereSite}
      LEFT JOIN worker_rates wr ON wr.user_id = u.id AND wr.site_id = s.site_id
      WHERE u.role='worker' AND u.approved=TRUE 
      GROUP BY u.id, u.full_name, u.phone, u.hourly_rate, u.personnel_number, u.position, u.advance 
      ORDER BY total_hours DESC, u.full_name
    `;
    const { rows } = await pool.query(sql, params);
    // Округлим часы для отображения
    rows.forEach(r => { r.total_hours = Math.round(parseFloat(r.total_hours) * 10) / 10; });
    res.json({ summary: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// =============== НАСТРОЙКИ ===============

app.get('/api/boss/settings', auth, requireBossOrAccountant, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM settings WHERE id=1');
    res.json({ settings: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/boss/settings', auth, async (req, res) => {
  try {
    if (req.user.role !== 'boss') return res.status(403).json({ error: 'Только для руководителя' });
    const { site_radius, shift_start, late_minutes, default_rate, tax_percent } = req.body;
    const radius = parseInt(site_radius);
    if (isNaN(radius) || radius < 10 || radius > 10000) return res.status(400).json({ error: 'Радиус от 10 до 10000 м' });
    if (!/^\d{1,2}:\d{2}$/.test(shift_start || '')) return res.status(400).json({ error: 'Время в формате ЧЧ:ММ' });
    const lateMin = parseInt(late_minutes);
    if (isNaN(lateMin) || lateMin < 0 || lateMin > 180) return res.status(400).json({ error: 'Опоздание от 0 до 180 минут' });
    const rate = parseFloat(default_rate || 0);
    if (isNaN(rate) || rate < 0 || rate > 100000) return res.status(400).json({ error: 'Ставка от 0 до 100000' });
    const tax = parseFloat(tax_percent === undefined || tax_percent === '' ? 13 : tax_percent);
    if (isNaN(tax) || tax < 0 || tax > 100) return res.status(400).json({ error: 'Налог от 0 до 100 %' });
    await pool.query('UPDATE settings SET site_radius=$1, shift_start=$2, late_minutes=$3, default_rate=$4, tax_percent=$5 WHERE id=1',
      [radius, shift_start, lateMin, rate, tax]);
    const { rows } = await pool.query('SELECT * FROM settings WHERE id=1');
    res.json({ settings: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.listen(PORT, '0.0.0.0', () => console.log(`🚀 Сервер «СК АТОМ Смена» запущен на порту ${PORT}`));
