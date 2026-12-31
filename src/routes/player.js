'use strict';

const express = require('express');
const { db, stmts } = require('../db');
const { requireAuth } = require('../auth');
const { AppError } = require('../errors');
const { parseInteger } = require('../util');

/**
 * Các API dành cho người chơi đã đăng nhập:
 *   - Danh sách / tạo phòng
 *   - Bảng xếp hạng
 *   - Lịch sử ván đấu (đã ẩn bài tẩy của người khác nếu không được lật)
 */
function createPlayerRouter({ roomManager }) {
  const router = express.Router();
  router.use(requireAuth);

  // GET /api/rooms — sảnh chờ
  router.get('/rooms', (req, res) => {
    res.json({ rooms: roomManager.listRooms() });
  });

  // POST /api/rooms — tạo phòng mới
  router.post('/rooms', async (req, res, next) => {
    try {
      const room = await roomManager.createRoom(req.user, req.body || {});
      res.status(201).json({ room });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/leaderboard — xếp hạng theo số chip khả dụng
  router.get('/leaderboard', (req, res) => {
    const limitRaw = parseInteger(req.query.limit);
    const limit = Math.min(100, Math.max(1, limitRaw || 50));
    const rows = db
      .prepare(
        `SELECT id, username, display_name, avatar, balance, total_hands, hands_won, is_locked
         FROM users
         WHERE role = 'player'
         ORDER BY balance DESC, hands_won DESC, id ASC
         LIMIT ?`
      )
      .all(limit);

    const players = rows.map((row, index) => {
      const totalHands = Number(row.total_hands) || 0;
      const handsWon = Number(row.hands_won) || 0;
      return {
        rank: index + 1,
        id: row.id,
        username: row.username,
        displayName: row.display_name,
        avatar: row.avatar || '♠',
        balance: Number(row.balance),
        totalHands,
        handsWon,
        // Tỷ lệ thắng làm tròn thành số nguyên phần trăm (thống nhất với sanitizeUser / Hồ sơ)
        winRate: totalHands > 0 ? Math.round((handsWon / totalHands) * 100) : 0,
        isLocked: Boolean(row.is_locked),
        isMe: row.id === req.user.id,
      };
    });

    res.json({ players, me: { rank: players.find((p) => p.isMe)?.rank ?? null } });
  });

  // GET /api/history?roomId=&limit= — lịch sử ván của chính người chơi
  router.get('/history', (req, res) => {
    const limitRaw = parseInteger(req.query.limit);
    const limit = Math.min(100, Math.max(1, limitRaw || 30));
    const roomIdRaw = req.query.roomId;
    let rows;

    if (roomIdRaw !== undefined && roomIdRaw !== '') {
      const roomId = parseInteger(roomIdRaw);
      if (roomId === null) throw new AppError('roomId không hợp lệ.', 400, 'INVALID_ROOM');
      rows = stmts.handsByUserAndRoom.all(roomId, req.user.id, limit);
    } else {
      rows = stmts.handsByUser.all(req.user.id, limit);
    }

    const hands = rows
      .map((row) => {
        let summary;
        try {
          summary = JSON.parse(row.summary);
        } catch (_) {
          return null;
        }
        const players = Array.isArray(summary.players) ? summary.players : [];
        const me = players.find((p) => String(p.userId) === String(req.user.id)) || null;
        // Ẩn bài tẩy của đối thủ nếu họ không lật bài ở showdown
        const sanitized = {
          ...summary,
          handId: row.hand_id || summary.handId || null,
          winners: (summary.winners || []).map((w) => ({
            ...w,
            // Thống nhất tên field người thắng + số chip thắng giữa Node / serverless / UI
            uid: w.uid ?? w.userId ?? null,
            amount: Number(w.amount ?? w.amountWon ?? 0),
            amountWon: Number(w.amountWon ?? w.amount ?? 0),
            holeCards: w.revealed || String(w.userId) === String(req.user.id) ? w.holeCards || [] : [],
          })),
          players: players.map((p) => ({
            ...p,
            holeCards: p.revealed || String(p.userId) === String(req.user.id) ? p.holeCards || [] : [],
          })),
        };
        return {
          id: row.id,
          handId: row.hand_id || summary.handId || null,
          roomId: row.room_id,
          roomName: row.room_name,
          handNumber: row.hand_number,
          pot: row.pot,
          board: summary.board || [],
          startedAt: row.started_at,
          endedAt: row.ended_at,
          me: me
            ? {
                seat: me.seat,
                net: me.net,
                won: me.won,
                committed: me.committed,
                folded: me.folded,
                handName: me.handName,
                bestCards: me.bestCards || [],
                holeCards: me.holeCards || [],
              }
            : null,
          summary: sanitized,
        };
      })
      .filter(Boolean);

    res.json({ hands });
  });

  return router;
}

module.exports = { createPlayerRouter };
