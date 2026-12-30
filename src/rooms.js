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

function validateRoomInput(data = {}) {
  const name = cleanText(data.name, 40);
  if (name.length < 2) throw new AppError('Tên phòng phải có ít nhất 2 ký tự.', 400, 'INVALID_NAME');

  const smallBlind = parseInteger(data.smallBlind);
  const bigBlind = parseInteger(data.bigBlind);
  if (!smallBlind || !bigBlind || smallBlind < 1 || bigBlind < 2) {
    throw new AppError('Mức blind không hợp lệ.', 400, 'INVALID_BLINDS');
  }
  if (bigBlind !== smallBlind * 2) {
    throw new AppError('Big Blind phải gấp đôi Small Blind.', 400, 'INVALID_BLINDS');
  }
  if (bigBlind > 200000) throw new AppError('Mức blind quá lớn.', 400, 'INVALID_BLINDS');

  const maxSeats = parseInteger(data.maxSeats);
  if (!maxSeats || maxSeats < 2 || maxSeats > 9) {
    throw new AppError('Số ghế phải từ 2 đến 9.', 400, 'INVALID_SEATS');
  }

  const minBuyIn = parseInteger(data.minBuyIn);
  const maxBuyIn = parseInteger(data.maxBuyIn);
  if (!minBuyIn || !maxBuyIn || minBuyIn < bigBlind || maxBuyIn < minBuyIn) {
    throw new AppError('Mức buy-in không hợp lệ (tối thiểu phải ≥ Big Blind).', 400, 'INVALID_BUYIN');
  }
  if (maxBuyIn > 1_000_000_000) throw new AppError('Mức buy-in quá lớn.', 400, 'INVALID_BUYIN');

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
    const hand = this.engine.hand;
    if (!hand || hand.currentTurnSeat === null || !hand.turnDeadline) return;

    const handNumber = hand.number;
    const seatIndex = hand.currentTurnSeat;
    const delay = Math.max(0, hand.turnDeadline - Date.now()) + 15;

    this.turnTimer = setTimeout(() => {
      this.turnTimer = null;
      const currentHand = this.engine.hand;
      if (!currentHand || currentHand.number !== handNumber || currentHand.currentTurnSeat !== seatIndex) return;

      const p = this.engine.seats[seatIndex];
      if (!p) return;

      try {
        let res;
        if (p.leaveAfterHand || p.disconnected) {
          // Người chơi đã rời bàn / mất kết nối: tự động úp bài
          res = this.engine.act(seatIndex, 'fold');
        } else {
          // Hết giờ: Check nếu được phép, ngược lại Fold
          res = this.engine.autoAct(seatIndex);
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
    let guard = 0;
    while (this.engine.hand && guard < 60) {
      guard += 1;
      const hand = this.engine.hand;
      const seatIndex = hand.currentTurnSeat;
      const p = seatIndex !== null ? this.engine.seats[seatIndex] : null;
      if (!p) break;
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
    if (this.nextHandTimer) return;
    if (!this.engine.canStartHand()) return;

    this.nextHandTimer = setTimeout(() => {
      this.nextHandTimer = null;
      if (!this.engine.canStartHand()) return;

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

    try {
      transaction(() => {
        stmts.insertHand.run(
          this.id,
          result.handNumber,
          this.name,
          JSON.stringify(result),
          result.totalPot,
          JSON.stringify(result.board),
          result.startedAt,
          result.endedAt
        );
        for (const p of result.players) {
          if (p.isBot) continue;
          stmts.addHandStats.run(winnerSeats.has(p.seat) ? 1 : 0, p.userId);
        }
      });
    } catch (err) {
      console.error('[room] Lỗi lưu lịch sử ván:', err.message);
    }

    // Dọn những người hết chip hoặc đã yêu cầu rời bàn
    const leaveMessages = [];
    for (let i = 0; i < this.maxSeats; i += 1) {
      const p = this.engine.seats[i];
      if (!p) continue;
      if (p.stack <= 0) {
        this.engine.removePlayer(i);
        if (!p.isBot) leaveMessages.push(`${p.displayName} đã hết chip và rời bàn.`);
      } else if (p.leaveAfterHand) {
        this._cashoutSeat(i);
        if (!p.isBot) leaveMessages.push(`${p.displayName} đã rời bàn.`);
      }
    }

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

  /** Hoàn trả chip còn lại trên ghế về số dư tài khoản và gỡ ghế. */
  _cashoutSeat(seatIndex) {
    const p = this.engine.seats[seatIndex];
    if (!p) return null;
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
    if (!buyIn || buyIn <= 0) throw new AppError('Mức buy-in không hợp lệ.', 400, 'INVALID_BUYIN');
    if (buyIn < this.minBuyIn || buyIn > this.maxBuyIn) {
      throw new AppError(
        `Buy-in phải từ ${formatChips(this.minBuyIn)} đến ${formatChips(this.maxBuyIn)} chip.`,
        400,
        'BUYIN_OUT_OF_RANGE'
      );
    }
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
    const idx = this.engine.findSeatOfUser(userId);
    if (idx === -1) return { pending: false, notSeated: true };
    const p = this.engine.seats[idx];

    if (this.engine.hand && p.inHand) {
      // Đang trong ván: đánh dấu rời sau ván, tự động úp bài khi đến lượt
      p.leaveAfterHand = true;
      this.pushChat({ type: 'system', text: `${p.displayName} sẽ rời bàn sau ván này.` });
      let ended = false;
      if (this.engine.hand.currentTurnSeat === idx) {
        ended = this.processAutoActions();
      }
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

    this.broadcastState();
    this.manager.broadcastLobby();
    return { pending: false, seatIndex: idx };
  }

  /** Người xem cuối cùng của tài khoản rời phòng / mất kết nối. */
  onViewerLeft(userId) {
    const stillViewing = Array.from(this.subscribers.values()).some((id) => String(id) === String(userId));
    if (stillViewing) return;

    const idx = this.engine.findSeatOfUser(userId);
    if (idx === -1) return;
    const p = this.engine.seats[idx];
    if (!p || p.isBot || p.leaveAfterHand) return;
    if (p.disconnected) return;

    // Giữ ghế tạm thời; tự động fold nếu đang đến lượt
    p.disconnected = true;
    p.sittingOut = true;
    p.disconnectedAt = Date.now();

    const existing = this.graceTimers.get(Number(userId));
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => this._onGraceExpired(Number(userId)), config.DISCONNECT_GRACE_MS);
    if (typeof timer.unref === 'function') timer.unref();
    this.graceTimers.set(Number(userId), timer);

    const ended = this.processAutoActions();
    if (!ended) this.broadcastState();
    this.manager.broadcastLobby();
  }

  _onGraceExpired(userId) {
    this.graceTimers.delete(Number(userId));
    const idx = this.engine.findSeatOfUser(userId);
    if (idx === -1) return;
    const p = this.engine.seats[idx];
    if (!p || !p.disconnected) return;

    // Hết thời gian giữ ghế: rời bàn (hoàn chip khi ván kết thúc)
    p.leaveAfterHand = true;
    this.pushChat({ type: 'system', text: `${p.displayName} đã mất kết nối quá lâu và rời bàn.` });

    if (this.engine.hand && p.inHand) {
      const ended = this.processAutoActions();
      if (!ended) this.broadcastState();
    } else {
      this._cashoutSeat(idx);
      if (this.engine.eligibleSeats().length < 2) this._cancelNextHand();
      else if (this.engine.canStartHand()) this._scheduleNextHand(config.START_DELAY_MS);
      this.broadcastState();
    }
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

  /** Dọn toàn bộ timer khi tắt server. */
  destroy() {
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
    const rows = stmts.activeRooms.all();
    for (const row of rows) {
      const host = stmts.userById.get(row.host_id);
      const room = new Room(this, row, host ? host.display_name : '');
      this.rooms.set(room.id, room);
      // Sau khi khởi động lại, ghế trống nên phòng quay về trạng thái chờ
      if (row.status !== 'waiting') {
        try {
          stmts.updateRoomStatus.run('waiting', nowIso(), row.id);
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
      room.broadcastState();
    }

    socket.data.roomId = null;
    return result;
  }

  /** Gọi khi một socket ngắt kết nối. */
  handleSocketDisconnect(socket) {
    const userId = socket.data.userId;
    if (!userId) return;
    this.removePresence(userId);

    for (const room of this.rooms.values()) {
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
