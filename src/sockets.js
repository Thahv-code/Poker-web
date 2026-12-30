'use strict';

/**
 * Tầng Socket.IO: cầu nối giữa client và RoomManager.
 * Mọi event đều trả kết quả qua callback ack: { ok: true, ... } hoặc { ok: false, error, code }.
 */
const { socketAuth } = require('./auth');
const { AppError } = require('./errors');
const { stmts } = require('./db');
const { nowIso, parseInteger } = require('./util');

function respond(ack, payload) {
  if (typeof ack === 'function') ack(payload);
}

function fail(ack, err) {
  if (err instanceof AppError) {
    respond(ack, { ok: false, error: err.message, code: err.code });
    return;
  }
  console.error('[socket] Lỗi không mong đợi:', err);
  respond(ack, { ok: false, error: 'Đã xảy ra lỗi máy chủ. Vui lòng thử lại.', code: 'SERVER_ERROR' });
}

function requireCurrentRoom(socket, roomManager, roomId) {
  const current = socket.data.roomId;
  if (!current) throw new AppError('Bạn chưa vào phòng nào.', 400, 'NOT_IN_ROOM');
  if (roomId !== undefined && roomId !== null && parseInteger(roomId) !== Number(current)) {
    throw new AppError('Bạn đang ở phòng khác.', 400, 'ROOM_MISMATCH');
  }
  return roomManager.getRoom(current);
}

function registerSocketHandlers(io, roomManager) {
  io.use(socketAuth);

  io.on('connection', (socket) => {
    const userId = socket.data.userId;
    roomManager.addPresence(userId);
    socket.join(`user:${userId}`);
    try {
      stmts.touchUser.run(nowIso(), userId);
    } catch (_) {
      // bỏ qua lỗi cập nhật last_seen
    }

    // Vào phòng (xác thực mật khẩu phòng nếu có)
    socket.on('room:subscribe', async (payload, ack) => {
      try {
        const result = await roomManager.subscribe(socket, payload || {});
        respond(ack, { ok: true, ...result });
      } catch (err) {
        fail(ack, err);
      }
    });

    // Rời phòng (bao gồm đứng dậy / hẹn rời sau ván nếu đang trong ván)
    socket.on('room:leave', (payload, ack) => {
      try {
        const result = roomManager.leaveRoom(socket);
        respond(ack, { ok: true, ...result });
      } catch (err) {
        fail(ack, err);
      }
    });

    // Ngồi vào ghế trống + chọn buy-in
    socket.on('room:sit', (payload, ack) => {
      try {
        const room = requireCurrentRoom(socket, roomManager, payload?.roomId);
        const result = room.sit(userId, payload?.buyIn, payload?.seatIndex ?? null);
        respond(ack, { ok: true, ...result });
      } catch (err) {
        fail(ack, err);
      }
    });

    // Đứng dậy khỏi ghế
    socket.on('room:stand', (payload, ack) => {
      try {
        const room = requireCurrentRoom(socket, roomManager, payload?.roomId);
        const result = room.stand(userId);
        respond(ack, { ok: true, ...result });
      } catch (err) {
        fail(ack, err);
      }
    });

    // Hành động trong ván: fold / check / call / raise / allin
    socket.on('game:action', (payload, ack) => {
      try {
        const room = requireCurrentRoom(socket, roomManager, payload?.roomId);
        const result = room.handleAction(userId, payload?.action, payload?.amount);
        respond(ack, { ok: true, ...result });
      } catch (err) {
        fail(ack, err);
      }
    });

    // Chat trong phòng
    socket.on('chat:send', (payload, ack) => {
      try {
        const room = requireCurrentRoom(socket, roomManager, payload?.roomId);
        const message = room.handleChat(socket, payload?.text);
        respond(ack, { ok: true, message });
      } catch (err) {
        fail(ack, err);
      }
    });

    // Yêu cầu đồng bộ lại trạng thái phòng (dùng khi tab quay lại foreground)
    socket.on('room:sync', (payload, ack) => {
      try {
        const room = requireCurrentRoom(socket, roomManager, payload?.roomId);
        const state = room.serializeFor(userId);
        socket.emit('room:state', state);
        respond(ack, { ok: true });
      } catch (err) {
        fail(ack, err);
      }
    });

    socket.on('disconnect', () => {
      roomManager.handleSocketDisconnect(socket);
    });
  });
}

module.exports = { registerSocketHandlers };
