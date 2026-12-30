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
    totalHands,
    handsWon,
    winRate: totalHands > 0 ? Math.round((handsWon / totalHands) * 1000) / 10 : 0,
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
