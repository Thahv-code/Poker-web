'use strict';

/**
 * Xác thực & phân quyền.
 * - Mật khẩu băm bằng bcrypt.
 * - JWT chỉ chứa userId; mỗi request/socket đều đọc lại user từ DB để kiểm tra
 *   role / trạng thái khóa theo thời gian thực.
 */
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const config = require('./config');
const { stmts } = require('./db');

const AVATARS = ['♠', '♥', '♦', '♣', '🦊', '🐯', '🐼', '🦁', '🐸', '🐺', '🦅', '🐲', '😎', '🧠', '🎯', '⚡'];

// Avatar dạng ảnh: chấp nhận URL http(s) hoặc data URL ảnh JPEG/PNG/WebP đã crop 1:1 & nén ≤ 256×256.
// Giới hạn kích thước để không phình DB / payload (256×256 JPEG thường chỉ 10–40KB).
const AVATAR_MAX_BYTES = 150 * 1024;
const AVATAR_MAX_URL_LENGTH = 500;
const AVATAR_DATA_URL_RE = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/;

/** Kiểm tra magic bytes của ảnh để chặn data URL giả mạo (chỉ nhận đúng định dạng khai báo). */
function matchesImageMagic(buf, mime) {
  if (!buf || buf.length < 12) return false;
  if (mime === 'jpeg') return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (mime === 'png') {
    return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
  }
  if (mime === 'webp') {
    return buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  }
  return false;
}

/**
 * Chuẩn hoá & kiểm tra avatar người dùng gửi lên.
 * Trả về chuỗi avatar hợp lệ hoặc `null` nếu không hợp lệ.
 */
function validateAvatar(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!v) return null;
  if (AVATARS.includes(v)) return v;
  // URL ảnh http(s) — trình duyệt tải trực tiếp (CSP img-src đã cho phép https:)
  if (v.length <= AVATAR_MAX_URL_LENGTH && /^https?:\/\/[^\s"'<>\\]+$/i.test(v)) {
    try {
      const parsed = new URL(v);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return v;
    } catch (_) {
      return null;
    }
    return null;
  }
  // Data URL ảnh (JPEG/PNG/WebP) — kiểm tra cả độ dài lẫn magic bytes
  const m = AVATAR_DATA_URL_RE.exec(v);
  if (m) {
    if (v.length > Math.ceil((AVATAR_MAX_BYTES * 4) / 3) + 80) return null;
    let buf;
    try {
      buf = Buffer.from(m[2], 'base64');
    } catch (_) {
      return null;
    }
    if (!buf.length || buf.length > AVATAR_MAX_BYTES) return null;
    if (!matchesImageMagic(buf, m[1])) return null;
    return v;
  }
  return null;
}

function hashPassword(password) {
  return bcrypt.hash(password, config.BCRYPT_ROUNDS);
}

function verifyPassword(password, hash) {
  return bcrypt.compare(password, hash);
}

function signToken(user) {
  return jwt.sign(
    { sub: user.id, tv: Number(user.token_version) || 0 },
    config.JWT_SECRET,
    { expiresIn: config.JWT_EXPIRES_IN }
  );
}

function verifyToken(token) {
  return jwt.verify(token, config.JWT_SECRET);
}

/** Kiểm tra token có còn hiệu lực với phiên bản token hiện tại của user không. */
function isTokenVersionValid(payload, user) {
  return (Number(payload.tv) || 0) === (Number(user.token_version) || 0);
}

/** Chuyển row DB → object an toàn trả về client (không bao giờ gồm password_hash). */
function sanitizeUser(row) {
  if (!row) return null;
  const totalHands = Number(row.total_hands) || 0;
  const handsWon = Number(row.hands_won) || 0;
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    displayName: row.display_name,
    avatar: row.avatar || '♠',
    role: row.role,
    balance: Number(row.balance),
    // Tên trường thống nhất với UI / bảng xếp hạng / lịch sử (totalHands, handsWon, winRate %)
    totalHands,
    handsWon,
    gamesPlayed: totalHands,
    gamesWon: handsWon,
    // Tỷ lệ thắng làm tròn thành số nguyên phần trăm: 1/3 ván → 33%
    winRate: totalHands > 0 ? Math.round((handsWon / totalHands) * 100) : 0,
    isLocked: Boolean(row.is_locked),
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
  };
}

function getUserById(id) {
  return stmts.userById.get(id);
}

/** Middleware REST: yêu cầu Bearer token hợp lệ và tài khoản không bị khóa. */
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return res.status(401).json({ error: 'Bạn cần đăng nhập để tiếp tục.' });

  try {
    const payload = verifyToken(token);
    const user = getUserById(payload.sub);
    if (!user || !isTokenVersionValid(payload, user)) {
      return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ hoặc đã hết hiệu lực.' });
    }
    if (user.is_locked) return res.status(403).json({ error: 'Tài khoản của bạn đã bị tạm khóa.' });
    req.user = user;
    req.token = token;
    return next();
  } catch (err) {
    return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' });
  }
}

/** Middleware REST: chỉ role 'admin' mới được đi tiếp. */
function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Bạn không có quyền truy cập chức năng quản trị.' });
  }
  return next();
}

/** Middleware Socket.IO: xác thực token trong handshake. */
function socketAuth(socket, next) {
  try {
    const token = socket.handshake.auth && socket.handshake.auth.token;
    if (!token) return next(new Error('UNAUTHORIZED'));
    const payload = verifyToken(token);
    const user = getUserById(payload.sub);
    if (!user || !isTokenVersionValid(payload, user)) return next(new Error('UNAUTHORIZED'));
    if (user.is_locked) return next(new Error('LOCKED'));
    socket.data.userId = user.id;
    socket.data.role = user.role;
    return next();
  } catch (err) {
    return next(new Error('UNAUTHORIZED'));
  }
}

/** Sinh mật khẩu ngẫu nhiên mạnh (dùng cho script seed admin). */
function generateStrongPassword(length = 18) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%&*';
  const crypto = require('node:crypto');
  let out = '';
  for (let i = 0; i < length; i += 1) out += chars[crypto.randomInt(chars.length)];
  return out;
}

module.exports = {
  AVATARS,
  AVATAR_MAX_BYTES,
  validateAvatar,
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  sanitizeUser,
  getUserById,
  requireAuth,
  requireAdmin,
  socketAuth,
  generateStrongPassword,
};
