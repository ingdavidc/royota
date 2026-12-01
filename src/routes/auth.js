/**
 * src/routes/auth.js — Login y gestión de credenciales admin
 */
'use strict';

const { Router } = require('express');
const bcrypt     = require('bcryptjs');
const jwt        = require('jsonwebtoken');
const config     = require('../config');
const { getDb }  = require('../database');
const { authRequired } = require('../middleware/auth');
const { hasServiceAccount } = require('../services/firestore-client');
const { getDoc, setDoc } = require('../services/firestore-store');

const router = Router();

// POST /api/auth/login
router.post('/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'Usuario y contraseña requeridos' });
  }

  const db = getDb();
  const cleanUser = String(username).trim();
  let admin = db.prepare('SELECT * FROM admins WHERE username = ?').get(cleanUser);

  if (!admin && hasServiceAccount()) {
    try {
      const remoteAdmin = await getDoc(`/admins/${encodeURIComponent(cleanUser)}`);
      if (remoteAdmin && remoteAdmin.password) {
        db.prepare(`
          INSERT OR IGNORE INTO admins (username, password, full_name, role, is_active)
          VALUES (?, ?, ?, ?, ?)
        `).run(
          cleanUser,
          remoteAdmin.password,
          remoteAdmin.full_name || cleanUser,
          remoteAdmin.role || 'admin',
          remoteAdmin.is_active ? 1 : 0
        );
        admin = db.prepare('SELECT * FROM admins WHERE username = ?').get(cleanUser);
      }
    } catch (_) {}
  }

  if (!admin || !bcrypt.compareSync(String(password), admin.password)) {
    return res.status(401).json({ error: 'Credenciales inválidas' });
  }

  if (!admin.is_active) {
    return res.status(403).json({ error: 'Usuario desactivado' });
  }

  db.prepare("UPDATE admins SET last_login = datetime('now') WHERE id = ?").run(admin.id);

  const token = jwt.sign(
    { id: admin.id, username: admin.username, role: admin.role, name: admin.full_name },
    config.jwt.secret,
    { expiresIn: config.jwt.expiresIn, algorithm: 'HS256' }
  );

  res.json({
    token,
    admin: {
      id:       admin.id,
      username: admin.username,
      role:     admin.role,
      name:     admin.full_name,
    },
  });
});

// GET /api/auth/me
router.get('/me', authRequired, (req, res) => {
  res.json({ admin: req.admin });
});

// POST /api/auth/change-password
router.post('/change-password', authRequired, async (req, res) => {
  if (req.admin.authType === 'firebase' || !req.admin.id) {
    return res.status(400).json({
      error: 'Las cuentas autenticadas con Firebase deben cambiar su contraseña desde Firebase Auth.',
    });
  }

  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword || String(newPassword).length < 8) {
    return res.status(400).json({ error: 'La nueva contraseña debe tener al menos 8 caracteres' });
  }

  const db = getDb();
  const admin = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.admin.id);

  if (!admin) {
    return res.status(404).json({ error: 'Administrador no encontrado' });
  }

  if (!bcrypt.compareSync(String(currentPassword), admin.password)) {
    return res.status(401).json({ error: 'Contraseña actual incorrecta' });
  }

  const hash = bcrypt.hashSync(String(newPassword), 10);
  const prevHash = admin.password;
  db.prepare('UPDATE admins SET password = ? WHERE id = ?').run(hash, req.admin.id);

  if (hasServiceAccount()) {
    try {
      await setDoc(`/admins/${encodeURIComponent(admin.username)}`, {
        username: admin.username,
        password: hash,
        full_name: admin.full_name || admin.username,
        role: admin.role || 'admin',
        is_active: admin.is_active ? 1 : 0,
        updated_at: new Date().toISOString(),
      }, { merge: true });
    } catch (err) {
      db.prepare('UPDATE admins SET password = ? WHERE id = ?').run(prevHash, req.admin.id);
      return res.status(503).json({ error: 'No se pudo persistir el cambio de contraseña en Firestore' });
    }
  }

  res.json({ message: 'Contraseña actualizada exitosamente' });
});

module.exports = router;
