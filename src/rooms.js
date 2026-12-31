'use strict';

/**
 * Quản lý phòng chơi & đồng bộ real-time.
 *
 * - Mỗi phòng giữ một PokerEngine (luật chơi) + đồng hồ lượt + chat + subscriber sockets.
 * - Mọi thay đổi chip (buy-in, cash-out, thắng thua, admin chỉnh số dư) đều được ghi DB.
 * - Trạng thái gửi cho từng socket được "cá nhân hóa": chỉ chứa bài tẩy của chính người đó
 *   hoặc bài đã lật ở Showdown.
 */
const config = require('./config');
const { db, transaction, stmts } = require('./db');
const { AppError } = require('./errors');
const { PokerEngine, GameError } = require('./game/engine');
const { formatChips, parseInteger, cleanText, nowIso } = require('./util');
const { sanitizeUser } = require('./auth');

const MAX_CHAT_HISTORY = 80;
const MAX_CHAT_LENGTH = 240;
const CHAT_COOLDOWN_MS = 450;

function roomChannel(roomId) {
  return `room:${roomId}`;
}

/** Trả về giá trị số nguyên dương từ input, hoặc `fallback` khi client không gửi (undefined/null/''). */
function optionalInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return parseInteger(value);
}

/**
 * Chuẩn hoá & kiểm tra dữ liệu tạo phòng.
 * Form tạo phòng chỉ còn tên / số ghế / mật khẩu → khi thiếu blind hoặc buy-in,
 * server tự áp dụng mức mặc định cố định trong `config.ROOM_DEFAULTS`.
 */
function validateRoomInput(data = {}) {
  const name = cleanText(data.name, 40);
  if (name.length < 2) throw new AppError('Tên phòng phải có ít nhất 2 ký tự.', 400, 'INVALID_NAME');

  const defaults = config.ROOM_DEFAULTS;
  const smallBlind = optionalInt(data.smallBlind, defaults.smallBlind);
  const bigBlind = optionalInt(data.bigBlind, smallBlind === defaults.smallBlind ? defaults.bigBlind : smallBlind * 2);
  if (!smallBlind || !bigBlind || smallBlind < 1 || bigBlind < 2) {
    throw new AppError('Mức blind không hợp lệ.', 400, 'INVALID_BLINDS');
  }
  if (bigBlind !== smallBlind * 2) {
    throw new AppError('Big Blind phải gấp đôi Small Blind.', 400, 'INVALID_BLINDS');
  }
  if (bigBlind > 200000) throw new AppError('Mức blind quá lớn.', 400, 'INVALID_BLINDS');

  const maxSeats = optionalInt(data.maxSeats, 6);
  if (!maxSeats || maxSeats < 2 || maxSeats > 9) {
    throw new AppError('Số ghế phải từ 2 đến 9.', 400, 'INVALID_SEATS');
  }

  // Bỏ giới hạn buy-in tối thiểu/tối đa: người chơi tự chọn mức buy-in > 0 và ≤ số dư hiện có.
  // Hai cột min_buyin/max_buyin trong DB chỉ còn giữ giá trị mặc định để tương thích schema cũ,
  // KHÔNG dùng để chặn khi ngồi ghế và không hiển thị trên UI.
  const minBuyIn = defaults.minBuyIn;
  const maxBuyIn = defaults.maxBuyIn;

  let password = typeof data.password === 'string' ? data.password.trim() : '';
  if (password && (password.length < 4 || password.length > 32)) {
    throw new AppError('Mật khẩu phòng phải từ 4 đến 32 ký tự.', 400, 'INVALID_PASSWORD');
  }
  password = password || null;

  return { name, smallBlind, bigBlind, maxSeats, minBuyIn, maxBuyIn, password };
}

class Room {
  constructor(manager, row, hostName = '') {
    this.manager = manager;
    this.id = row.id;
    this.name = row.name;
    this.hostId = row.host_id;
    this.hostName = hostName;
    this.smallBlind = row.small_blind;
    this.bigBlind = row.big_blind;
    this.minBuyIn = row.min_buyin;
    this.maxBuyIn = row.max_buyin;
    this.maxSeats = row.max_seats;
    this.passwordHash = row.password_hash || null;
    this.isPrivate = Boolean(row.is_private);
    this.createdAt = row.created_at;
    this.status = 'waiting';

    this.engine = new PokerEngine({
      smallBlind: this.smallBlind,
      bigBlind: this.bigBlind,
      maxSeats: this.maxSeats,
      turnTimeMs: config.TURN_TIME_MS,
    });

    /** @type {Map<string, number>} socketId → userId */
    this.subscribers = new Map();
    this.chat = [];
    this.chatSeq = 0;
    this.turnTimer = null;
    this.nextHandTimer = null;
    /** Đánh dấu phòng đã bị xóa khỏi RoomManager (tránh timer cũ ghi đè trạng thái). */
    this.deleted = false;
    /** @type {Map<number, NodeJS.Timeout>} userId → timer thu hồi ghế */
    this.graceTimers = new Map();
  }

  get channel() {
    return roomChannel(this.id);
  }

  // ---------------------------------------------------------------------------
  // Tiện ích trạng thái / chat / broadcast
  // ---------------------------------------------------------------------------

  lobbyInfo() {
    const seated = this.engine.seats.filter(Boolean);
    return {
      id: this.id,
      name: this.name,
      hostId: this.hostId,
      hostName: this.hostName,
      smallBlind: this.smallBlind,
      bigBlind: this.bigBlind,
      minBuyIn: this.minBuyIn,
      maxBuyIn: this.maxBuyIn,
      maxSeats: this.maxSeats,
      isPrivate: this.isPrivate,
      seatedCount: seated.length,
      seatedAvatars: seated.slice(0, 6).map((p) => p.avatar),
      inHandCount: seated.filter((p) => p.inHand).length,
      status: this.engine.hand ? 'playing' : 'waiting',
      handNumber: this.engine.handNumber,
      createdAt: this.createdAt,
    };
  }

  adminInfo() {
    return {
      ...this.lobbyInfo(),
      totalPot: this.engine.totalPot(),
      currentTurnSeat: this.engine.hand ? this.engine.hand.currentTurnSeat : null,
      seated: this.engine.seats.filter(Boolean).map((p) => ({
        seat: p.seatIndex,
        displayName: p.displayName,
        stack: p.stack,
        inHand: p.inHand,
        sittingOut: p.sittingOut,
        disconnected: p.disconnected,
        isBot: Boolean(p.isBot),
      })),
    };
  }

  /** Ẩn bài tẩy của người khác trong kết quả ván. */
  _sanitizeResult(result, viewerId) {
    if (!result) return null;
    const isVisible = (p) => Boolean(p.revealed) || String(p.userId) === String(viewerId);
    return {
      handNumber: result.handNumber,
      handId: result.handId || null,
      board: result.board.slice(),
      street: result.street,
      totalPot: result.totalPot,
      pots: result.pots,
      startedAt: result.startedAt,
      endedAt: result.endedAt,
      winners: result.winners.map((w) => ({
        ...w,
        holeCards: isVisible(w) ? w.holeCards.slice() : [],
      })),
      players: result.players.map((p) => ({
        ...p,
        holeCards: isVisible(p) ? p.holeCards.slice() : [],
      })),
    };
  }

  /**
   * Tạo snapshot trạng thái phòng dành riêng cho một người xem.
   * Tuyệt đối không đưa bài tẩy của người khác (trừ khi đã showdown) vào payload.
   */
  serializeFor(viewerId) {
    const hand = this.engine.hand;
    const viewerSeatIdx = this.engine.findSeatOfUser(viewerId);
    const viewerRow = stmts.userById.get(viewerId);

    const seats = this.engine.seats.map((p) => {
      if (!p) return null;
      const isViewer = String(p.userId) === String(viewerId);
      const canSeeCards = isViewer || Boolean(p.revealed);
      return {
        seatIndex: p.seatIndex,
        userId: p.userId,
        displayName: p.displayName,
        avatar: p.avatar,
        isBot: Boolean(p.isBot),
        stack: p.stack,
        bet: p.bet,
        committed: p.committed,
        inHand: p.inHand,
        folded: p.folded,
        allIn: p.allIn,
        sittingOut: p.sittingOut,
        disconnected: p.disconnected,
        afk: Boolean(p.afk),
        afkStrikes: Number(p.afkStrikes) || 0,
        leaveAfterHand: p.leaveAfterHand,
        lastAction: p.lastAction,
        revealed: Boolean(p.revealed),
        handName: p.handName || null,
        bestCards: p.bestCards ? p.bestCards.slice() : [],
        holeCards: canSeeCards ? p.holeCards.slice() : [],
        hasCards: p.holeCards.length > 0,
        isViewer,
      };
    });

    const legalActions = viewerSeatIdx >= 0 ? this.engine.getLegalActions(viewerSeatIdx) : null;
    const viewerSeat = viewerSeatIdx >= 0 ? this.engine.seats[viewerSeatIdx] : null;

    return {
      id: this.id,
      name: this.name,
      hostId: this.hostId,
      hostName: this.hostName,
      smallBlind: this.smallBlind,
      bigBlind: this.bigBlind,
      minBuyIn: this.minBuyIn,
      maxBuyIn: this.maxBuyIn,
      maxSeats: this.maxSeats,
      isPrivate: this.isPrivate,
      hand: hand
        ? {
            handNumber: hand.number,
            street: hand.street,
            board: hand.board.slice(),
            pot: this.engine.totalPot(),
            currentBet: hand.currentBet,
            minRaise: hand.minRaise,
            dealerSeat: hand.dealerSeat,
            sbSeat: hand.sbSeat,
            bbSeat: hand.bbSeat,
            currentTurnSeat: hand.currentTurnSeat,
            turnDeadline: hand.turnDeadline,
            turnTimeMs: this.engine.turnTimeMs,
            startedAt: hand.startedAt,
          }
        : null,
      seats,
      me: {
        userId: viewerId,
        balance: viewerRow ? Number(viewerRow.balance) : 0,
        seatIndex: viewerSeatIdx >= 0 ? viewerSeatIdx : null,
        holeCards: viewerSeat ? viewerSeat.holeCards.slice() : [],
        handHint: viewerSeat ? this.engine.getHandHint(viewerSeatIdx) : '',
        legalActions,
        isTurn: Boolean(hand && viewerSeatIdx >= 0 && hand.currentTurnSeat === viewerSeatIdx),
      },
      lastResult: this._sanitizeResult(this.engine.lastResult, viewerId),
      serverTime: Date.now(),
    };
  }

  broadcastState() {
    if (this.deleted) return;
    for (const [socketId, userId] of this.subscribers) {
      const socket = this.manager.io.sockets.sockets.get(socketId);
      if (socket && socket.connected) {
        socket.emit('room:state', this.serializeFor(userId));
      }
    }
    // Bản sao công khai (read-only) trên Firebase Realtime Database
    if (this.manager.realtime) this.manager.realtime.syncRoom(this);
  }

  pushChat(message) {
    const msg = {
      id: ++this.chatSeq,
      type: message.type || 'user',
      userId: message.userId ?? null,
      displayName: message.displayName || null,
      avatar: message.avatar || null,
      text: message.text,
      at: message.at || nowIso(),
    };
    this.chat.push(msg);
    if (this.chat.length > MAX_CHAT_HISTORY) this.chat.splice(0, this.chat.length - MAX_CHAT_HISTORY);
    this.manager.io.to(this.channel).emit('room:chat', msg);
    if (this.manager.realtime) this.manager.realtime.syncRoom(this);
    return msg;
  }

  _setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    try {
      stmts.updateRoomStatus.run(status, nowIso(), this.id);
    } catch (err) {
      console.error('[room] Không cập nhật được trạng thái phòng:', err.message);
    }
  }

  // ---------------------------------------------------------------------------
  // Đồng hồ lượt & tự động hành động
  // ---------------------------------------------------------------------------

  _clearTurnTimer() {
    if (this.turnTimer) {
      clearTimeout(this.turnTimer);
      this.turnTimer = null;
    }
  }

  _scheduleTurnTimer() {
    this._clearTurnTimer();
    if (this.deleted) return;
    const hand = this.engine.hand;
    if (!hand || hand.currentTurnSeat === null || !hand.turnDeadline) return;

    const handNumber = hand.number;
    const seatIndex = hand.currentTurnSeat;
    const delay = Math.max(0, hand.turnDeadline - Date.now()) + 15;

    this.turnTimer = setTimeout(() => {
      this.turnTimer = null;
      if (this.deleted) return;
      const currentHand = this.engine.hand;
      if (!currentHand || currentHand.number !== handNumber || currentHand.currentTurnSeat !== seatIndex) return;

      const p = this.engine.seats[seatIndex];
      if (!p) return;

      try {
        let res;
        if (p.leaveAfterHand || p.disconnected) {
          // Người chơi đã yêu cầu rời bàn / mất kết nối: tự động úp bài
          res = this.engine.act(seatIndex, 'fold');
        } else {
          // Hết giờ (AFK): tự động Check nếu không phải theo cược, ngược lại Fold dứt khoát
          res = this.engine.autoAct(seatIndex);
          // Gắn nhãn AFK ngay khi hết giờ; số ván liên tiếp được chốt ở cuối ván
          p.timedOutThisHand = true;
          p.afk = true;
        }

        if (res.handEnded) {
          this._handleHandEnded(res.result);
          return;
        }
        const ended = this.processAutoActions();
        if (!ended) this.broadcastState();
      } catch (err) {
        console.error('[room] Lỗi xử lý hết giờ:', err.message);
      }
    }, delay);
  }

  /**
   * Tự động Fold cho người đã rời bàn / mất kết nối nếu đang đến lượt họ.
   * Trả về true nếu ván đã kết thúc (và đã được xử lý + broadcast bên trong).
   */
  processAutoActions() {
    if (this.deleted) return true;
    let guard = 0;
    while (this.engine.hand && guard < 60) {
      guard += 1;
      const hand = this.engine.hand;
      const seatIndex = hand.currentTurnSeat;
      const p = seatIndex !== null ? this.engine.seats[seatIndex] : null;
      if (!p || !p.inHand || p.folded || p.allIn) break;
      if (!(p.leaveAfterHand || p.disconnected)) break;

      let res;
      try {
        res = this.engine.act(seatIndex, 'fold');
      } catch (err) {
        console.error('[room] Không thể tự động fold:', err.message);
        break;
      }
      if (res.handEnded) {
        this._handleHandEnded(res.result);
        return true;
      }
    }
    this._scheduleTurnTimer();
    return false;
  }

  // ---------------------------------------------------------------------------
  // Bắt đầu ván & kết thúc ván
  // ---------------------------------------------------------------------------

  _cancelNextHand() {
    if (this.nextHandTimer) {
      clearTimeout(this.nextHandTimer);
      this.nextHandTimer = null;
    }
  }

  _scheduleNextHand(delay) {
    if (this.nextHandTimer || this.deleted) return;
    if (!this.engine.canStartHand()) return;

    this.nextHandTimer = setTimeout(() => {
      this.nextHandTimer = null;
      if (this.deleted || !this.engine.canStartHand()) return;

      let res;
      try {
        res = this.engine.startHand();
      } catch (err) {
        console.error('[room] Không thể bắt đầu ván:', err.message);
        return;
      }
      if (!res.started) return;

      this._setStatus('active');
      if (res.handEnded) {
        this._handleHandEnded(res.result);
        return;
      }
      const ended = this.processAutoActions();
      if (!ended) this.broadcastState();
      this.manager.broadcastLobby();
    }, Math.max(0, delay));
  }

  /** Lưu lịch sử ván, cập nhật thống kê, dọn ghế và hẹn ván kế tiếp. */
  _handleHandEnded(result) {
    this._clearTurnTimer();

    const winnerSeats = new Set(result.winners.map((w) => w.seat));
    // Mã ván duy nhất toàn hệ thống: roomId + số ván + thời điểm bắt đầu (ms)
    const handId = `r${this.id}-h${result.handNumber}-${Date.parse(result.startedAt) || Date.now()}`;
    result.handId = handId;

    try {
      transaction(() => {
        // Ghi lịch sử ván. INSERT OR IGNORE theo unique index(hand_id): nếu ván này đã được ghi
        // (ví dụ _handleHandEnded bị gọi lặp do timer/socket) thì changes = 0 → KHÔNG cộng thống kê lần nữa.
        const info = stmts.insertHand.run(
          handId,
          this.id,
          result.handNumber,
          this.name,
          JSON.stringify(result),
          result.totalPot,
          JSON.stringify(result.board),
          result.startedAt,
          result.endedAt
        );
        if (Number(info.changes) > 0) {
          // Chỉ cộng thống kê đúng 1 lần cho mỗi ván: gamesPlayed +1 cho mọi người tham gia,
          // gamesWon +1 cho người thắng (kể cả chia pot — mỗi người thắng trong winners đều được +1).
          for (const p of result.players) {
            if (p.isBot) continue;
            stmts.addHandStats.run(winnerSeats.has(p.seat) ? 1 : 0, p.userId);
          }
        }
      });
    } catch (err) {
      console.error('[room] Lỗi lưu lịch sử ván:', err.message);
    }

    // Dọn những người hết chip / đã yêu cầu rời bàn / AFK quá số ván cho phép
    const leaveMessages = [];
    for (let i = 0; i < this.maxSeats; i += 1) {
      const p = this.engine.seats[i];
      if (!p) continue;

      // Cập nhật bộ đếm AFK: hết giờ trong ván này → tăng chuỗi; có phản hồi → reset
      if (p.timedOutThisHand) {
        p.afkStrikes = (Number(p.afkStrikes) || 0) + 1;
        p.afk = true;
      } else {
        p.afkStrikes = 0;
        p.afk = false;
      }
      const afkLeave = p.afkStrikes >= config.AFK_LEAVE_AFTER;

      if (p.stack <= 0) {
        this.engine.removePlayer(i);
        if (!p.isBot) leaveMessages.push(`${p.displayName} đã hết chip và rời bàn.`);
      } else if (p.leaveAfterHand) {
        this._cashoutSeat(i);
        if (!p.isBot) leaveMessages.push(`${p.displayName} đã rời bàn.`);
      } else if (afkLeave) {
        // AFK liên tiếp 2–3 ván không phản hồi → tự động đứng dậy, hoàn chip về số dư
        this._cashoutSeat(i);
        if (!p.isBot) leaveMessages.push(`${p.displayName} đã tự động rời bàn do AFK quá lâu.`);
      }
    }

    // Phòng không còn người chơi thực tế nào đang kết nối → xóa phòng khỏi DB & sảnh
    if (this._maybeCleanupEmpty()) return;

    // Thông báo kết quả vào chat hệ thống
    const winnerText = result.winners
      .map((w) => {
        const handText = result.street === 'showdown' && w.handName ? ` (${w.handName})` : '';
        return `${w.displayName}${handText}`;
      })
      .join(', ');
    const totalAward = result.winners.reduce((sum, w) => sum + w.amount, 0);
    this.pushChat({
      type: 'system',
      text: `🏆 Ván #${result.handNumber}: ${winnerText} thắng ${formatChips(totalAward)} chip.`,
    });
    for (const text of leaveMessages) this.pushChat({ type: 'system', text });

    this._setStatus('waiting');

    if (this.engine.canStartHand()) {
      this._scheduleNextHand(config.NEXT_HAND_DELAY_MS);
    } else {
      this._cancelNextHand();
    }

    this.broadcastState();
    this.manager.broadcastLobby();
  }

  // ---------------------------------------------------------------------------
  // Ghế chơi: ngồi / đứng dậy / thu hồi khi mất kết nối
  // ---------------------------------------------------------------------------

  /** Số người chơi thực (không tính bot) đang ngồi trên bàn. */
  _realSeatedCount() {
    return this.engine.seats.filter((p) => p && !p.isBot).length;
  }

  /**
   * Tự xóa phòng khi không còn người thực tế nào trong phòng:
   *   - Không còn người chơi thực nào ngồi trên ghế, VÀ
   *   - Không còn socket nào đang theo dõi (xem) phòng.
   * Khi đó gỡ khỏi RoomManager, xóa khỏi DB, xóa bản sao RTDB và cập nhật sảnh ngay.
   * @returns {boolean} true nếu phòng vừa bị xóa
   */
  _maybeCleanupEmpty() {
    if (this.deleted) return true;
    if (this._realSeatedCount() > 0) return false;
    if (this.subscribers.size > 0) return false;
    this.manager.deleteRoom(this.id);
    return true;
  }

  /** Hoàn trả chip còn lại trên ghế về số dư tài khoản và gỡ ghế. */
  _cashoutSeat(seatIndex) {
    const p = this.engine.seats[seatIndex];
    if (!p) return null;
    // Nếu ghế đang trong ván, phải chờ ván kết thúc (engine không cho gỡ khi còn inHand)
    if (this.engine.hand && p.inHand) {
      p.leaveAfterHand = true;
      return p;
    }
    if (!p.isBot && p.stack > 0) {
      transaction(() => {
        const user = stmts.userById.get(p.userId);
        if (user) stmts.updateBalance.run(Number(user.balance) + p.stack, p.userId);
      });
    }
    this.engine.removePlayer(seatIndex);
    return p;
  }

  sit(userId, buyInInput, seatIndexInput = null) {
    const buyIn = parseInteger(buyInInput);
    // Bỏ giới hạn min/max buy-in: chỉ yêu cầu số nguyên dương và không vượt quá số dư hiện có
    if (!buyIn || buyIn <= 0) throw new AppError('Mức buy-in phải là số nguyên dương.', 400, 'INVALID_BUYIN');
    if (this.engine.findSeatOfUser(userId) !== -1) {
      throw new AppError('Bạn đã ngồi ở bàn này rồi.', 409, 'ALREADY_SEATED');
    }

    // Xác định ghế trống trước khi trừ tiền
    let targetSeat = null;
    if (seatIndexInput !== null && seatIndexInput !== undefined) {
      const idx = parseInteger(seatIndexInput);
      if (idx === null || idx < 0 || idx >= this.maxSeats) {
        throw new AppError('Ghế không hợp lệ.', 400, 'INVALID_SEAT');
      }
      if (this.engine.seats[idx]) throw new AppError('Ghế này đã có người ngồi.', 409, 'SEAT_TAKEN');
      targetSeat = idx;
    } else {
      targetSeat = this.engine.seats.findIndex((s) => s === null);
      if (targetSeat === -1) throw new AppError('Bàn đã đầy.', 409, 'ROOM_FULL');
    }

    // Trừ chip buy-in khỏi số dư (kiểm tra lại số dư trong transaction)
    let user;
    transaction(() => {
      user = stmts.userById.get(userId);
      if (!user) throw new AppError('Không tìm thấy tài khoản.', 404, 'USER_NOT_FOUND');
      if (user.is_locked) throw new AppError('Tài khoản đang bị khóa.', 403, 'LOCKED');
      if (Number(user.balance) < buyIn) {
        throw new AppError('Số dư chip không đủ để buy-in.', 400, 'INSUFFICIENT_BALANCE');
      }
      stmts.updateBalance.run(Number(user.balance) - buyIn, userId);
    });

    try {
      this.engine.addPlayer({
        userId: user.id,
        username: user.username || null,
        displayName: user.display_name,
        avatar: user.avatar || '♠',
        stack: buyIn,
        seatIndex: targetSeat,
      });
    } catch (err) {
      // Hoàn tiền nếu không thể thêm người chơi
      transaction(() => {
        const fresh = stmts.userById.get(userId);
        if (fresh) stmts.updateBalance.run(Number(fresh.balance) + buyIn, userId);
      });
      throw new AppError(err.message || 'Không thể ngồi vào bàn.', 400, 'SIT_FAILED');
    }

    this.pushChat({
      type: 'system',
      text: `👋 ${user.display_name} đã ngồi vào bàn với ${formatChips(buyIn)} chip.`,
    });

    if (this.engine.canStartHand()) this._scheduleNextHand(config.START_DELAY_MS);

    this.broadcastState();
    this.manager.broadcastLobby();
    return { seatIndex: targetSeat, buyIn };
  }

  stand(userId) {
    if (this.deleted) return { pending: false, notSeated: true };
    const idx = this.engine.findSeatOfUser(userId);
    if (idx === -1) {
      this._maybeCleanupEmpty();
      return { pending: false, notSeated: true };
    }
    const p = this.engine.seats[idx];

    if (this.engine.hand && p.inHand) {
      // Đang trong ván: đánh dấu rời sau ván + ÉP ÚP BÀI NGAY (kể cả khi chưa đến lượt)
      // để không biến thành ghost player; ghế được gỡ & hoàn chip khi ván kết thúc.
      p.leaveAfterHand = true;
      this.pushChat({ type: 'system', text: `${p.displayName} sẽ rời bàn sau ván này.` });
      const res = this.engine.forceFoldSeat(idx);
      if (res.handEnded) {
        this._handleHandEnded(res.result);
        this.manager.broadcastLobby();
        return { pending: true, seatIndex: idx };
      }
      const ended = this.processAutoActions();
      if (!ended) this.broadcastState();
      this.manager.broadcastLobby();
      return { pending: true, seatIndex: idx };
    }

    // Không ở trong ván → hoàn trả chip và rời ngay
    this._cashoutSeat(idx);
    this.pushChat({ type: 'system', text: `${p.displayName} đã rời bàn.` });

    if (this.engine.eligibleSeats().length < 2) {
      this._cancelNextHand();
    } else if (this.engine.canStartHand()) {
      this._scheduleNextHand(config.START_DELAY_MS);
    }

    if (this._maybeCleanupEmpty()) return { pending: false, seatIndex: idx };
    this.broadcastState();
    this.manager.broadcastLobby();
    return { pending: false, seatIndex: idx };
  }

  /** Người xem cuối cùng của tài khoản rời phòng / mất kết nối. */
  onViewerLeft(userId) {
    if (this.deleted) return;
    const stillViewing = Array.from(this.subscribers.values()).some((id) => String(id) === String(userId));
    if (stillViewing) return;

    const idx = this.engine.findSeatOfUser(userId);
    if (idx === -1) {
      // Không ngồi ghế nào (chỉ xem) → nếu phòng không còn ai thì xóa
      this._maybeCleanupEmpty();
      return;
    }
    const p = this.engine.seats[idx];
    if (!p || p.isBot || p.leaveAfterHand) return;
    if (p.disconnected) return;

    // Đánh dấu mất kết nối và hẹn thu hồi ghế sau DISCONNECT_GRACE_MS (~12 giây)
    p.disconnected = true;
    p.sittingOut = true;
    p.disconnectedAt = Date.now();
    p.afk = false;

    const existing = this.graceTimers.get(Number(userId));
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => this._onGraceExpired(Number(userId)), config.DISCONNECT_GRACE_MS);
    if (typeof timer.unref === 'function') timer.unref();
    this.graceTimers.set(Number(userId), timer);

    // Ghost player: đang trong ván thì ÉP ÚP BÀI NGAY, chuyển lượt / kết thúc ván nếu còn 1 người
    if (this.engine.hand && p.inHand && !p.folded) {
      try {
        const res = this.engine.forceFoldSeat(idx);
        if (res.handEnded) {
          this._handleHandEnded(res.result);
          this.manager.broadcastLobby();
          return;
        }
      } catch (err) {
        console.error('[room] Không thể ép úp người mất kết nối:', err.message);
      }
    }

    const ended = this.processAutoActions();
    if (!ended) this.broadcastState();
    this.manager.broadcastLobby();
  }

  _onGraceExpired(userId) {
    this.graceTimers.delete(Number(userId));
    if (this.deleted) return;
    const idx = this.engine.findSeatOfUser(userId);
    if (idx === -1) {
      this._maybeCleanupEmpty();
      return;
    }
    const p = this.engine.seats[idx];
    if (!p || !p.disconnected) return;

    // Hết thời gian giữ ghế: đánh dấu rời bàn (hoàn chip ngay nếu không trong ván)
    p.leaveAfterHand = true;
    this.pushChat({ type: 'system', text: `${p.displayName} đã mất kết nối quá lâu và rời bàn.` });

    if (this.engine.hand && p.inHand) {
      // Đang trong ván: ép úp nếu chưa úp, ghế sẽ được gỡ ở cuối ván (_handleHandEnded)
      if (!p.folded) {
        try {
          const res = this.engine.forceFoldSeat(idx);
          if (res.handEnded) {
            this._handleHandEnded(res.result);
            this.manager.broadcastLobby();
            return;
          }
        } catch (err) {
          console.error('[room] Không thể ép úp khi hết hạn giữ ghế:', err.message);
        }
      }
      const ended = this.processAutoActions();
      if (!ended) this.broadcastState();
      this.manager.broadcastLobby();
      return;
    }

    this._cashoutSeat(idx);
    if (this.engine.eligibleSeats().length < 2) this._cancelNextHand();
    else if (this.engine.canStartHand()) this._scheduleNextHand(config.START_DELAY_MS);

    if (this._maybeCleanupEmpty()) return;
    this.broadcastState();
    this.manager.broadcastLobby();
  }

  /** Người chơi quay lại phòng trong thời gian giữ ghế. */
  _handleReconnect(userId) {
    const idx = this.engine.findSeatOfUser(userId);
    if (idx === -1) return;
    const p = this.engine.seats[idx];
    if (!p) return;

    const timer = this.graceTimers.get(Number(userId));
    if (timer) {
      clearTimeout(timer);
      this.graceTimers.delete(Number(userId));
    }
    if (p.leaveAfterHand) return;

    p.disconnected = false;
    p.sittingOut = false;
    p.disconnectedAt = null;

    if (this.engine.canStartHand()) this._scheduleNextHand(config.START_DELAY_MS);
  }

  // ---------------------------------------------------------------------------
  // Xử lý hành động & chat
  // ---------------------------------------------------------------------------

  handleAction(userId, action, amount) {
    if (!this.engine.hand) throw new AppError('Không có ván nào đang diễn ra.', 400, 'NO_HAND');
    const idx = this.engine.findSeatOfUser(userId);
    if (idx === -1) throw new AppError('Bạn chưa ngồi vào bàn.', 400, 'NOT_SEATED');
    const p = this.engine.seats[idx];
    if (p.leaveAfterHand) throw new AppError('Bạn đã yêu cầu rời bàn.', 400, 'LEAVING');

    let res;
    try {
      res = this.engine.act(idx, action, amount);
    } catch (err) {
      if (err instanceof GameError) throw new AppError(err.message, 400, err.code);
      throw err;
    }

    // Người chơi vừa hành động thủ công → có phản hồi, xóa nhãn AFK và reset chuỗi AFK
    p.afk = false;
    p.afkStrikes = 0;
    p.timedOutThisHand = false;

    if (res.handEnded) {
      this._handleHandEnded(res.result);
      return { handEnded: true };
    }

    const ended = this.processAutoActions();
    if (!ended) this.broadcastState();
    return { handEnded: false };
  }

  handleChat(socket, rawText) {
    const userId = socket.data.userId;
    const now = Date.now();
    if (socket.data.lastChatAt && now - socket.data.lastChatAt < CHAT_COOLDOWN_MS) {
      throw new AppError('Bạn gửi tin nhắn quá nhanh, thử lại sau một chút.', 429, 'CHAT_TOO_FAST');
    }
    const text = cleanText(rawText, MAX_CHAT_LENGTH);
    if (!text) throw new AppError('Tin nhắn không được để trống.', 400, 'EMPTY_MESSAGE');

    const user = stmts.userById.get(userId);
    if (!user) throw new AppError('Không tìm thấy tài khoản.', 404, 'USER_NOT_FOUND');
    socket.data.lastChatAt = now;

    return this.pushChat({
      type: 'user',
      userId: user.id,
      displayName: user.display_name,
      avatar: user.avatar || '♠',
      text,
    });
  }

  /** Dọn toàn bộ timer khi tắt server hoặc khi phòng bị xóa. */
  destroy() {
    this.deleted = true;
    this._clearTurnTimer();
    this._cancelNextHand();
    for (const timer of this.graceTimers.values()) clearTimeout(timer);
    this.graceTimers.clear();
  }
}

class RoomManager {
  constructor(io, options = {}) {
    this.io = io;
    /** @type {Map<number, Room>} */
    this.rooms = new Map();
    /** @type {Map<number, number>} userId → số socket đang online */
    this.presence = new Map();
    /** Đồng bộ read-only lên Firebase Realtime Database (có thể null/disabled) */
    this.realtime = options.realtime || null;
    this._loadRooms();
  }

  _loadRooms() {
    // Ghế chơi chỉ nằm trong bộ nhớ nên sau khi khởi động lại mọi phòng trong DB đều rỗng.
    // Tự xóa các phòng rỗng còn sót lại để sảnh không hiển thị phòng "ma".
    const rows = stmts.activeRooms.all();
    for (const row of rows) {
      try {
        stmts.deleteRoom.run(row.id);
      } catch (err) {
        console.error('[room] Không xóa được phòng rỗng cũ:', err.message);
      }
      if (this.realtime) {
        try {
          this.realtime.removeRoom(row.id);
        } catch (_) {
          // bỏ qua
        }
      }
    }
  }

  getRoom(roomId) {
    const room = this.rooms.get(Number(roomId));
    if (!room) throw new AppError('Phòng không tồn tại hoặc đã đóng.', 404, 'ROOM_NOT_FOUND');
    return room;
  }

  listRooms() {
    return Array.from(this.rooms.values())
      .map((r) => r.lobbyInfo())
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  adminRooms() {
    return Array.from(this.rooms.values()).map((r) => r.adminInfo());
  }

  broadcastLobby() {
    const rooms = this.listRooms();
    this.io.emit('lobby:update', rooms);
    if (this.realtime) this.realtime.syncLobby(rooms);
  }

  // ----- Hiện diện online -----

  addPresence(userId) {
    const key = Number(userId);
    this.presence.set(key, (this.presence.get(key) || 0) + 1);
  }

  removePresence(userId) {
    const key = Number(userId);
    const count = (this.presence.get(key) || 0) - 1;
    if (count <= 0) this.presence.delete(key);
    else this.presence.set(key, count);
  }

  isOnline(userId) {
    return this.presence.has(Number(userId));
  }

  // ----- Tạo phòng -----

  async createRoom(hostUser, data) {
    const input = validateRoomInput(data);
    const bcrypt = require('bcryptjs');
    const passwordHash = input.password ? await bcrypt.hash(input.password, config.BCRYPT_ROUNDS) : null;
    const now = nowIso();

    const info = stmts.insertRoom.run(
      input.name,
      hostUser.id,
      input.smallBlind,
      input.bigBlind,
      input.minBuyIn,
      input.maxBuyIn,
      input.maxSeats,
      passwordHash,
      input.password ? 1 : 0,
      now,
      now
    );
    const roomId = Number(info.lastInsertRowid);
    const row = stmts.roomById.get(roomId);
    const room = new Room(this, row, hostUser.display_name);
    this.rooms.set(roomId, room);
    this.broadcastLobby();
    return room.lobbyInfo();
  }

  /**
   * Xóa phòng rỗng hoàn toàn: dừng timer, gỡ khỏi bộ nhớ, xóa khỏi DB,
   * xóa bản sao RTDB (nếu bật) và phát lobby:update ngay cho mọi người.
   */
  deleteRoom(roomId) {
    const id = Number(roomId);
    const room = this.rooms.get(id);
    if (!room) return false;
    room.destroy();
    this.rooms.delete(id);
    try {
      stmts.deleteRoom.run(id);
    } catch (err) {
      console.error('[room] Không xóa được phòng rỗng khỏi DB:', err.message);
    }
    if (this.realtime) {
      try {
        this.realtime.removeRoom(id);
      } catch (_) {
        // bỏ qua
      }
    }
    this.broadcastLobby();
    return true;
  }

  // ----- Vào / rời phòng (socket) -----

  async subscribe(socket, payload = {}) {
    const userId = socket.data.userId;
    const roomId = parseInteger(payload.roomId);
    if (roomId === null) throw new AppError('Phòng không hợp lệ.', 400, 'INVALID_ROOM');
    const room = this.getRoom(roomId);

    if (room.passwordHash) {
      const bcrypt = require('bcryptjs');
      const password = typeof payload.password === 'string' ? payload.password : '';
      const ok = await bcrypt.compare(password, room.passwordHash);
      if (!ok) throw new AppError('Mật khẩu phòng không đúng.', 403, 'WRONG_PASSWORD');
    }

    // Nếu socket đang ở phòng khác thì rời phòng cũ trước
    if (socket.data.roomId && socket.data.roomId !== room.id) {
      await this.leaveRoom(socket);
    }

    socket.join(room.channel);
    socket.data.roomId = room.id;
    room.subscribers.set(socket.id, userId);

    room._handleReconnect(userId);
    room.broadcastState();

    return { state: room.serializeFor(userId), chat: room.chat.slice(-MAX_CHAT_HISTORY) };
  }

  leaveRoom(socket) {
    const roomId = socket.data.roomId;
    if (!roomId) return { ok: true, pending: false };
    const room = this.rooms.get(Number(roomId));
    let result = { ok: true, pending: false };

    if (room) {
      const userId = socket.data.userId;
      try {
        result = { ok: true, ...room.stand(userId) };
      } catch (err) {
        console.error('[room] Lỗi khi rời phòng:', err.message);
      }
      room.subscribers.delete(socket.id);
      socket.leave(room.channel);
      // Sau khi rời ghế + ngừng theo dõi: nếu phòng còn 0 người thực tế → xóa phòng
      if (!room._maybeCleanupEmpty()) {
        room.broadcastState();
      }
    }

    socket.data.roomId = null;
    return result;
  }

  /**
   * Đồng bộ hồ sơ (avatar / tên hiển thị) mới cập nhật vào mọi ghế người chơi đang ngồi
   * ở bất kỳ phòng nào, rồi phát lại trạng thái để ghế, chat bubble, sảnh cập nhật ngay.
   */
  syncUserProfile(userId, profile = {}) {
    let anyChanged = false;
    for (const room of this.rooms.values()) {
      if (room.deleted) continue;
      const idx = room.engine.findSeatOfUser(userId);
      if (idx === -1) continue;
      const seat = room.engine.seats[idx];
      if (!seat) continue;
      let roomChanged = false;
      if (profile.avatar && seat.avatar !== profile.avatar) {
        seat.avatar = profile.avatar;
        roomChanged = true;
      }
      if (profile.displayName && seat.displayName !== profile.displayName) {
        seat.displayName = profile.displayName;
        roomChanged = true;
      }
      if (roomChanged) {
        anyChanged = true;
        room.broadcastState();
      }
    }
    if (anyChanged) this.broadcastLobby();
    return anyChanged;
  }

  /** Gọi khi một socket ngắt kết nối. */
  handleSocketDisconnect(socket) {
    const userId = socket.data.userId;
    if (!userId) return;
    this.removePresence(userId);

    // Duyệt bản sao danh sách vì phòng rỗng có thể bị xóa ngay trong onViewerLeft
    for (const room of Array.from(this.rooms.values())) {
      if (room.subscribers.has(socket.id)) {
        room.subscribers.delete(socket.id);
        room.onViewerLeft(userId);
      }
    }
  }

  destroy() {
    for (const room of this.rooms.values()) room.destroy();
    if (this.realtime) this.realtime.shutdown();
  }
}

module.exports = { RoomManager, Room, validateRoomInput };
