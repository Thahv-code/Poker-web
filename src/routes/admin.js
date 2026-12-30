'use strict';

const express = require('express');
const { db, transaction, stmts } = require('../db');
const { AppError } = require('../errors');
const { requireAuth, requireAdmin, sanitizeUser, hashPassword } = require('../auth');
const { parseInteger, cleanText, nowIso } = require('../util');

const MAX_BALANCE = 1_000_000_000_000;
const MAX_ADJUST = 1_000_000_000;

/**
 * API quản trị — TẤT CẢ route đều đi qua requireAuth + requireAdmin.
 * Client không thể tự nâng quyền; role được đọc từ DB ở mỗi request.
 */
function createAdminRouter({ roomManager, io }) {
  const router = express.Router();
  router.use(requireAuth, requireAdmin);

  /** Tìm tổng chip người chơi đang đặt trên bàn (stack) — chỉ để hiển thị. */
  function seatedStackOf(userId) {
    let total = 0;
    for (const room of roomManager.rooms.values()) {
      for (const p of room.engine.seats) {
        if (p && !p.isBot && String(p.userId) === String(userId)) total += p.stack;
      }
    }
    return total;
  }

  function adminUserView(row) {
    return {
      ...sanitizeUser(row),
      online: roomManager.isOnline(row.id),
      seatedStack: seatedStackOf(row.id),
    };
  }

  function getTargetUser(idParam) {
    const id = parseInteger(idParam);
    if (id === null) throw new AppError('ID người chơi không hợp lệ.', 400, 'INVALID_USER_ID');
    const user = stmts.userById.get(id);
    if (!user) throw new AppError('Không tìm thấy người chơi.', 404, 'USER_NOT_FOUND');
    return user;
  }

  // GET /api/admin/stats — thẻ thống kê tổng quan
  router.get('/stats', (req, res) => {
    const users = db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN role = 'player' THEN 1 ELSE 0 END) AS players,
                SUM(CASE WHEN is_locked = 1 THEN 1 ELSE 0 END) AS locked,
                COALESCE(SUM(CASE WHEN role = 'player' THEN balance ELSE 0 END), 0) AS chips
         FROM users`
      )
      .get();
    const hands = db.prepare('SELECT COUNT(*) AS total, COALESCE(SUM(pot), 0) AS volume FROM hands').get();

    res.json({
      totalUsers: Number(users.total) || 0,
      totalPlayers: Number(users.players) || 0,
      lockedPlayers: Number(users.locked) || 0,
      onlinePlayers: roomManager.presence.size,
      totalChips: Number(users.chips) || 0,
      totalHands: Number(hands.total) || 0,
      totalVolume: Number(hands.volume) || 0,
      activeRooms: roomManager.rooms.size,
    });
  });

  // GET /api/admin/users?search= — danh sách người chơi + trạng thái online
  router.get('/users', (req, res) => {
    const search = cleanText(req.query.search || '', 80);
    const like = `%${search}%`;
    const rows = db
      .prepare(
        `SELECT * FROM users
         WHERE (? = '' OR username LIKE ? OR email LIKE ? OR display_name LIKE ? OR CAST(id AS TEXT) LIKE ?)
         ORDER BY (role = 'admin') DESC, balance DESC, id ASC
         LIMIT 500`
      )
      .all(search, like, like, like, like);
    res.json({ users: rows.map(adminUserView) });
  });

  // POST /api/admin/users/:id/balance — cộng / trừ / đặt lại số dư chip
  router.post('/users/:id/balance', (req, res, next) => {
    try {
      const target = getTargetUser(req.params.id);
      const action = String(req.body?.action || '').toLowerCase();
      if (!['add', 'subtract', 'set'].includes(action)) {
        throw new AppError('Hành động phải là add, subtract hoặc set.', 400, 'INVALID_ACTION');
      }
      const amount = parseInteger(req.body?.amount);
      if (amount === null || amount < 0) {
        throw new AppError('Số tiền phải là số nguyên không âm.', 400, 'INVALID_AMOUNT');
      }
      if (amount > MAX_ADJUST) throw new AppError('Số tiền vượt quá giới hạn cho phép.', 400, 'AMOUNT_TOO_LARGE');
      if ((action === 'add' || action === 'subtract') && amount <= 0) {
        throw new AppError('Số tiền cộng/trừ phải lớn hơn 0.', 400, 'INVALID_AMOUNT');
      }
      const reason = cleanText(req.body?.reason || '', 200);
      if (reason.length < 2) {
        throw new AppError('Vui lòng nhập lý do/ghi chú điều chỉnh (ít nhất 2 ký tự).', 400, 'MISSING_REASON');
      }

      const result = transaction(() => {
        const fresh = stmts.userById.get(target.id);
        if (!fresh) throw new AppError('Không tìm thấy người chơi.', 404, 'USER_NOT_FOUND');
        const before = Number(fresh.balance);
        let after;
        if (action === 'add') after = before + amount;
        else if (action === 'subtract') {
          if (amount > before) {
            throw new AppError(
              `Không thể trừ ${amount} chip vì người chơi chỉ còn ${before} chip.`,
              400,
              'INSUFFICIENT_BALANCE'
            );
          }
          after = before - amount;
        } else {
          after = amount;
        }

        if (after < 0) throw new AppError('Số dư sau điều chỉnh không được âm.', 400, 'NEGATIVE_BALANCE');
        if (after > MAX_BALANCE) throw new AppError('Số dư vượt quá giới hạn hệ thống.', 400, 'BALANCE_TOO_LARGE');
        if (after === before) throw new AppError('Số dư không thay đổi.', 400, 'NO_CHANGE');

        const delta = after - before;
        const now = nowIso();
        stmts.updateBalance.run(after, fresh.id);
        const logInfo = stmts.insertBalanceLog.run(
          req.user.id,
          fresh.id,
          action,
          delta,
          before,
          after,
          reason,
          now
        );
        return { targetId: fresh.id, logId: Number(logInfo.lastInsertRowid), before, after, delta };
      });

      const updated = stmts.userById.get(result.targetId);
      const view = adminUserView(updated);

      // Đồng bộ số dư mới tới các tab đang mở của người chơi
      io.to(`user:${updated.id}`).emit('account:update', sanitizeUser(updated));

      res.json({
        ok: true,
        user: view,
        log: {
          id: result.logId,
          adminId: req.user.id,
          targetUserId: updated.id,
          action,
          amount: result.delta,
          balanceBefore: result.before,
          balanceAfter: result.after,
          reason,
          createdAt: nowIso(),
        },
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/admin/logs?search=&limit= — lịch sử điều chỉnh số dư (Audit Log)
  router.get('/logs', (req, res) => {
    const search = cleanText(req.query.search || '', 80);
    const like = `%${search}%`;
    const limitRaw = parseInteger(req.query.limit);
    const limit = Math.min(300, Math.max(1, limitRaw || 100));

    const rows = db
      .prepare(
        `SELECT l.*,
                a.username AS admin_username, a.display_name AS admin_name,
                t.username AS target_username, t.display_name AS target_name, t.email AS target_email
         FROM balance_logs l
         JOIN users a ON a.id = l.admin_id
         JOIN users t ON t.id = l.target_user_id
         WHERE (? = ''
                OR t.username LIKE ? OR t.display_name LIKE ? OR t.email LIKE ?
                OR a.username LIKE ? OR a.display_name LIKE ? OR l.reason LIKE ?
                OR CAST(t.id AS TEXT) LIKE ?)
         ORDER BY l.id DESC
         LIMIT ?`
      )
      .all(search, like, like, like, like, like, like, like, limit);

    res.json({
      logs: rows.map((row) => ({
        id: row.id,
        adminId: row.admin_id,
        adminUsername: row.admin_username,
        adminName: row.admin_name,
        targetUserId: row.target_user_id,
        targetUsername: row.target_username,
        targetName: row.target_name,
        targetEmail: row.target_email,
        action: row.action,
        amount: Number(row.amount),
        balanceBefore: Number(row.balance_before),
        balanceAfter: Number(row.balance_after),
        reason: row.reason,
        createdAt: row.created_at,
      })),
    });
  });

  // PATCH /api/admin/users/:id/lock — tạm khóa / mở khóa tài khoản
  router.patch('/users/:id/lock', (req, res, next) => {
    try {
      const target = getTargetUser(req.params.id);
      const locked = Boolean(req.body?.locked);
      if (locked && target.id === req.user.id) {
        throw new AppError('Bạn không thể tự khóa tài khoản của chính mình.', 400, 'SELF_LOCK');
      }
      // Tăng token_version để vô hiệu hóa mọi phiên cũ khi khóa/mở khóa
      db.prepare('UPDATE users SET is_locked = ?, token_version = token_version + 1 WHERE id = ?').run(
        locked ? 1 : 0,
        target.id
      );
      const updated = stmts.userById.get(target.id);

      if (locked) {
        io.to(`user:${target.id}`).emit('account:locked');
        io.in(`user:${target.id}`).disconnectSockets(true);
      } else {
        io.to(`user:${target.id}`).emit('account:update', sanitizeUser(updated));
      }
      res.json({ ok: true, user: adminUserView(updated) });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/admin/users/:id/reset-password — đặt lại mật khẩu (tùy chọn)
  router.post('/users/:id/reset-password', async (req, res, next) => {
    try {
      const target = getTargetUser(req.params.id);
      const newPassword = req.body?.newPassword;
      if (typeof newPassword !== 'string' || newPassword.length < 6) {
        throw new AppError('Mật khẩu mới phải có ít nhất 6 ký tự.', 400, 'WEAK_PASSWORD');
      }
      if (Buffer.byteLength(newPassword, 'utf8') > 72) {
        throw new AppError('Mật khẩu quá dài (tối đa 72 byte).', 400, 'PASSWORD_TOO_LONG');
      }
      const hash = await hashPassword(newPassword);
      db.prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?').run(hash, target.id);

      // Buộc các phiên đang đăng nhập của người chơi phải đăng nhập lại
      if (target.id !== req.user.id) {
        io.to(`user:${target.id}`).emit('account:locked', { reason: 'password_reset' });
        io.in(`user:${target.id}`).disconnectSockets(true);
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/admin/rooms — danh sách phòng đang hoạt động
  router.get('/rooms', (req, res) => {
    res.json({ rooms: roomManager.adminRooms() });
  });

  return router;
}

module.exports = { createAdminRouter };
