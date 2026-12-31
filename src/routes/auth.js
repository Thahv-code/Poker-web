'use strict';

const express = require('express');
const bcrypt = require('bcryptjs');
const config = require('../config');
const { db, stmts } = require('../db');
const { AppError } = require('../errors');
const { cleanText, nowIso } = require('../util');
const {
  AVATARS,
  validateAvatar,
  hashPassword,
  verifyPassword,
  signToken,
  sanitizeUser,
  requireAuth,
} = require('../auth');
const { createRateLimiter } = require('../rateLimit');

const router = express.Router();

const authLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 40,
  message: 'Có quá nhiều lần thử đăng nhập/đăng ký. Vui lòng thử lại sau ít phút.',
});

const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// Hash giả hợp lệ để cân bằng thời gian phản hồi khi tài khoản không tồn tại
const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', config.BCRYPT_ROUNDS);

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 6) {
    throw new AppError('Mật khẩu phải có ít nhất 6 ký tự.', 400, 'WEAK_PASSWORD');
  }
  if (Buffer.byteLength(password, 'utf8') > 72) {
    throw new AppError('Mật khẩu quá dài (tối đa 72 byte).', 400, 'PASSWORD_TOO_LONG');
  }
}

function publicUserWithToken(user) {
  return { token: signToken(user), user: sanitizeUser(user) };
}

// POST /api/auth/register — đăng ký tài khoản người chơi mới
// Chỉ bắt buộc username + password (email là tùy chọn, chỉ giữ để tương thích ngược).
router.post('/register', authLimiter, async (req, res, next) => {
  try {
    const username = String(req.body?.username || '').trim();
    let email = String(req.body?.email || '').trim().toLowerCase();
    const password = req.body?.password;
    const displayName = cleanText(req.body?.displayName || username, 24) || username;
    // Avatar: emoji có sẵn, URL ảnh http(s) hoặc data URL ảnh đã crop 1:1 & nén ≤ 256×256
    const avatar = validateAvatar(req.body?.avatar) || '♠';

    if (!USERNAME_RE.test(username)) {
      throw new AppError('Tên đăng nhập gồm 3–20 ký tự chữ, số hoặc dấu gạch dưới.', 400, 'INVALID_USERNAME');
    }
    if (displayName.length < 2) {
      throw new AppError('Tên hiển thị phải có ít nhất 2 ký tự.', 400, 'INVALID_DISPLAY_NAME');
    }
    validatePassword(password);

    // Kiểm tra trùng username KHÔNG phân biệt hoa/thường (cột username COLLATE NOCASE)
    const existingUsername = stmts.userByUsername.get(username);
    if (existingUsername) {
      throw new AppError('Tên đăng nhập đã được sử dụng.', 409, 'USERNAME_TAKEN');
    }

    if (email) {
      if (!EMAIL_RE.test(email) || email.length > 120) {
        throw new AppError('Email không hợp lệ.', 400, 'INVALID_EMAIL');
      }
      if (stmts.userByEmail.get(email)) {
        throw new AppError('Email đã được sử dụng.', 409, 'EMAIL_TAKEN');
      }
    } else {
      // Không bắt buộc email: sinh email nội bộ từ username (duy nhất nhờ username đã unique NOCASE)
      email = `${username.toLowerCase()}@poker.local`;
      if (stmts.userByEmail.get(email)) {
        email = `${username.toLowerCase()}+${Date.now().toString(36)}@poker.local`;
      }
    }

    const passwordHash = await hashPassword(password);
    const now = nowIso();
    const info = stmts.insertUser.run(
      username,
      email,
      passwordHash,
      displayName,
      avatar,
      'player',
      config.STARTING_CHIPS,
      now,
      now
    );
    const user = stmts.userById.get(Number(info.lastInsertRowid));
    res.status(201).json(publicUserWithToken(user));
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/login — đăng nhập bằng tên đăng nhập (vẫn chấp nhận email cũ nếu có)
router.post('/login', authLimiter, async (req, res, next) => {
  try {
    const identifier = String(req.body?.identifier || '').trim();
    const password = String(req.body?.password || '');
    if (!identifier || !password) {
      throw new AppError('Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu.', 400, 'MISSING_CREDENTIALS');
    }

    const user = stmts.userByLogin.get(identifier, identifier);
    if (!user) {
      // So sánh với hash giả để giảm chênh lệch thời gian phản hồi
      await verifyPassword(password, DUMMY_HASH);
      throw new AppError('Tên đăng nhập hoặc mật khẩu không đúng.', 401, 'INVALID_CREDENTIALS');
    }

    const ok = await verifyPassword(password, user.password_hash);
    if (!ok) throw new AppError('Tên đăng nhập hoặc mật khẩu không đúng.', 401, 'INVALID_CREDENTIALS');
    if (user.is_locked) throw new AppError('Tài khoản của bạn đã bị tạm khóa. Vui lòng liên hệ quản trị viên.', 403, 'LOCKED');

    stmts.touchUser.run(nowIso(), user.id);
    const fresh = stmts.userById.get(user.id);
    res.json(publicUserWithToken(fresh));
  } catch (err) {
    next(err);
  }
});

// GET /api/auth/me — thông tin hồ sơ hiện tại
router.get('/me', requireAuth, (req, res) => {
  res.json({ user: sanitizeUser(req.user) });
});

// PATCH /api/auth/me — cập nhật tên hiển thị / avatar (emoji, URL ảnh hoặc data URL ảnh 1:1 ≤ 256×256)
router.patch('/me', requireAuth, (req, res, next) => {
  try {
    const displayName = cleanText(req.body?.displayName ?? req.user.display_name, 24);
    if (displayName.length < 2) {
      throw new AppError('Tên hiển thị phải có ít nhất 2 ký tự.', 400, 'INVALID_DISPLAY_NAME');
    }
    let avatar = req.user.avatar || '♠';
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'avatar')) {
      const nextAvatar = validateAvatar(req.body.avatar);
      if (!nextAvatar) {
        throw new AppError(
          'Avatar không hợp lệ. Chỉ nhận emoji có sẵn, URL ảnh http(s) hoặc ảnh JPEG/PNG/WebP đã nén (tối đa 150KB).',
          400,
          'INVALID_AVATAR'
        );
      }
      avatar = nextAvatar;
    }
    db.prepare('UPDATE users SET display_name = ?, avatar = ? WHERE id = ?').run(displayName, avatar, req.user.id);
    const fresh = stmts.userById.get(req.user.id);
    // Đồng bộ avatar/tên mới lên ghế đang ngồi (nếu có) và phát lại trạng thái phòng ngay
    const roomManager = req.app && req.app.locals && req.app.locals.roomManager;
    if (roomManager && typeof roomManager.syncUserProfile === 'function') {
      roomManager.syncUserProfile(req.user.id, { displayName, avatar });
    }
    res.json({ user: sanitizeUser(fresh) });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/me/password — đổi mật khẩu
router.post('/me/password', requireAuth, async (req, res, next) => {
  try {
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = req.body?.newPassword;
    const ok = await verifyPassword(currentPassword, req.user.password_hash);
    if (!ok) throw new AppError('Mật khẩu hiện tại không đúng.', 400, 'WRONG_PASSWORD');
    validatePassword(newPassword);
    const hash = await hashPassword(newPassword);
    // Đổi mật khẩu → vô hiệu hóa mọi token cũ, cấp token mới cho phiên hiện tại
    db.prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?').run(
      hash,
      req.user.id
    );
    const fresh = stmts.userById.get(req.user.id);
    res.json({ ok: true, token: signToken(fresh) });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
