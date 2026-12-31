'use strict';

/**
 * Bộ máy luật chơi Texas Hold'em No-Limit (server-authoritative).
 *
 * Toàn bộ trạng thái bài tẩy chỉ nằm ở server. Client chỉ nhận lá bài của chính mình
 * hoặc lá bài đã được lật ở Showdown (xem `rooms.js`).
 *
 * Các phần quan trọng:
 *   - Xoay vòng Dealer / SB / BB (heads-up: Dealer = SB, đi trước preflop).
 *   - Vòng cược Pre-Flop → Flop → Turn → River → Showdown.
 *   - Raise tối thiểu, all-in ngắn (short all-in) không mở lại quyền tố cho người đã hành động.
 *   - Main pot / Side pot, chia đều + chip lẻ, so bài đầy đủ tie-breaker.
 */
const { createDeck, shuffle } = require('./cards');
const { evaluateBest, compareEvaluated, describeHand } = require('./evaluator');
const { computePots } = require('./pots');

class GameError extends Error {
  constructor(message, code = 'GAME_ERROR') {
    super(message);
    this.name = 'GameError';
    this.code = code;
  }
}

class PokerEngine {
  /**
   * @param {object} opts
   * @param {number} opts.smallBlind
   * @param {number} opts.bigBlind
   * @param {number} opts.maxSeats 2..9
   * @param {number} [opts.turnTimeMs]
   */
  constructor({ smallBlind, bigBlind, maxSeats, turnTimeMs = 30000 }) {
    this.smallBlind = smallBlind;
    this.bigBlind = bigBlind;
    this.maxSeats = maxSeats;
    this.turnTimeMs = turnTimeMs;

    /** @type {Array<object|null>} */
    this.seats = new Array(maxSeats).fill(null);
    /** Trạng thái ván đang chạy (null nếu giữa các ván). */
    this.hand = null;
    /** Kết quả ván gần nhất (dùng để hiển thị cho tới khi ván mới bắt đầu). */
    this.lastResult = null;
    this.handNumber = 0;
    this.lastDealerSeat = -1;
  }

  // ---------------------------------------------------------------------------
  // Quản lý ghế
  // ---------------------------------------------------------------------------

  findSeatOfUser(userId) {
    return this.seats.findIndex((p) => p && String(p.userId) === String(userId));
  }

  /**
   * Thêm người chơi vào ghế. `stack` phải là số chip đã bị trừ khỏi số dư (buy-in).
   */
  addPlayer({ userId, username = null, displayName, avatar = '♠', stack, seatIndex = null, isBot = false }) {
    if (this.findSeatOfUser(userId) !== -1) {
      throw new GameError('Bạn đã ngồi ở bàn này rồi.', 'ALREADY_SEATED');
    }
    let target = seatIndex;
    if (target === null || target === undefined) {
      target = this.seats.findIndex((s) => s === null);
    }
    if (!Number.isInteger(target) || target < 0 || target >= this.maxSeats) {
      throw new GameError('Ghế không hợp lệ.', 'INVALID_SEAT');
    }
    if (this.seats[target] !== null) {
      throw new GameError('Ghế này đã có người ngồi.', 'SEAT_TAKEN');
    }
    if (!Number.isInteger(stack) || stack <= 0) {
      throw new GameError('Số chip buy-in không hợp lệ.', 'INVALID_BUYIN');
    }

    this.seats[target] = {
      seatIndex: target,
      userId,
      username: username || null,
      displayName,
      avatar,
      isBot: Boolean(isBot),
      stack,
      buyIn: stack,
      sittingOut: false,
      disconnected: false,
      disconnectedAt: null,
      leaveAfterHand: false,
      // AFK: afk = đang bị gắn nhãn AFK, afkStrikes = số ván liên tiếp hết giờ không phản hồi
      afk: false,
      afkStrikes: 0,
      timedOutThisHand: false,
      // Các trường của ván hiện tại / ván gần nhất
      inHand: false,
      holeCards: [],
      folded: false,
      allIn: false,
      bet: 0,
      committed: 0,
      acted: false,
      lastAction: null,
      revealed: false,
      handName: null,
      bestCards: [],
      won: 0,
      net: 0,
    };
    return target;
  }

  /** Gỡ người chơi khỏi ghế. Chỉ gọi khi họ không còn trong ván. */
  removePlayer(seatIndex) {
    const p = this.seats[seatIndex];
    if (!p) return null;
    if (this.hand && p.inHand) {
      throw new GameError('Không thể rời ghế khi đang trong ván.', 'IN_HAND');
    }
    this.seats[seatIndex] = null;
    return p;
  }

  /** Những người đủ điều kiện được chia bài ở ván kế tiếp. */
  eligibleSeats() {
    const list = [];
    for (const p of this.seats) {
      if (p && p.stack > 0 && !p.sittingOut && !p.leaveAfterHand) list.push(p.seatIndex);
    }
    return list.sort((a, b) => a - b);
  }

  canStartHand() {
    return !this.hand && this.eligibleSeats().length >= 2;
  }

  /** Tổng chip đang nằm trong pot của ván hiện tại. */
  totalPot() {
    if (!this.hand) return 0;
    return this.seats.reduce((sum, p) => sum + (p && p.inHand ? p.committed : 0), 0);
  }

  // ---------------------------------------------------------------------------
  // Bắt đầu ván
  // ---------------------------------------------------------------------------

  _resetForNewHand(p) {
    p.inHand = false;
    p.holeCards = [];
    p.folded = false;
    p.allIn = false;
    p.bet = 0;
    p.committed = 0;
    p.acted = false;
    p.lastAction = null;
    p.revealed = false;
    p.handName = null;
    p.bestCards = [];
    p.won = 0;
    p.net = 0;
    // Mỗi ván mới bắt đầu lại cờ "hết giờ trong ván này" (afkStrikes vẫn được giữ qua các ván)
    p.timedOutThisHand = false;
  }

  /** Tìm ghế kế tiếp trong danh sách `list` sau `fromSeat` (vòng tròn). */
  _nextSeatInList(fromSeat, list) {
    if (list.length === 0) return null;
    for (const seat of list) {
      if (seat > fromSeat) return seat;
    }
    return list[0];
  }

  _isActable(p) {
    return Boolean(p && p.inHand && !p.folded && !p.allIn);
  }

  _needsAction(p, hand = this.hand) {
    return this._isActable(p) && (!p.acted || p.bet < hand.currentBet);
  }

  _findNextToActFrom(startExclusive) {
    const hand = this.hand;
    for (let offset = 1; offset <= this.maxSeats; offset += 1) {
      const idx = (startExclusive + offset + this.maxSeats) % this.maxSeats;
      const p = this.seats[idx];
      if (this._needsAction(p, hand)) return idx;
    }
    return null;
  }

  _postBlind(p, amount, label) {
    const pay = Math.min(amount, p.stack);
    p.stack -= pay;
    p.bet += pay;
    p.committed += pay;
    if (p.stack === 0) p.allIn = true;
    p.acted = false;
    p.lastAction = label;
  }

  _dealBoard(count) {
    for (let i = 0; i < count; i += 1) {
      this.hand.board.push(this.hand.deck.pop());
    }
  }

  _runoutBoard() {
    while (this.hand.board.length < 5) {
      this.hand.board.push(this.hand.deck.pop());
    }
  }

  /**
   * Bắt đầu ván mới.
   * @param {object} [opts]
   * @param {string[]} [opts.deck] Bộ bài cố định (dùng cho unit test)
   */
  startHand({ deck: fixedDeck } = {}) {
    if (this.hand) throw new GameError('Đang có ván diễn ra.', 'HAND_ACTIVE');

    const eligible = this.eligibleSeats();
    if (eligible.length < 2) {
      return { started: false, reason: 'NOT_ENOUGH_PLAYERS' };
    }

    // Dọn toàn bộ ghế trước khi chia ván mới
    for (const p of this.seats) {
      if (p) this._resetForNewHand(p);
    }

    // 1) Xoay vòng Dealer
    const dealerSeat = this._nextSeatInList(this.lastDealerSeat, eligible);
    this.lastDealerSeat = dealerSeat;

    // 2) Xác định SB / BB (heads-up: Dealer là SB)
    let sbSeat;
    let bbSeat;
    if (eligible.length === 2) {
      sbSeat = dealerSeat;
      bbSeat = this._nextSeatInList(sbSeat, eligible);
    } else {
      sbSeat = this._nextSeatInList(dealerSeat, eligible);
      bbSeat = this._nextSeatInList(sbSeat, eligible);
    }

    this.handNumber += 1;

    // 3) Chuẩn bị bộ bài
    const deck = fixedDeck ? fixedDeck.slice() : shuffle(createDeck());
    if (deck.length < 52) throw new GameError('Bộ bài không hợp lệ.');

    const hand = {
      number: this.handNumber,
      deck,
      board: [],
      street: 'preflop',
      dealerSeat,
      sbSeat,
      bbSeat,
      currentBet: this.bigBlind,
      minRaise: this.bigBlind,
      currentTurnSeat: null,
      turnDeadline: null,
      startedAt: new Date().toISOString(),
    };

    this.hand = hand;
    this.lastResult = null;

    for (const seat of eligible) {
      this.seats[seat].inHand = true;
    }

    // 4) Chia bài tẩy: 2 vòng, mỗi vòng bắt đầu từ người bên trái Dealer
    for (let round = 0; round < 2; round += 1) {
      let cursor = dealerSeat;
      for (let i = 0; i < eligible.length; i += 1) {
        cursor = this._nextSeatInList(cursor, eligible);
        this.seats[cursor].holeCards.push(hand.deck.pop());
      }
    }

    // 5) Đặt blind
    this._postBlind(this.seats[sbSeat], this.smallBlind, 'SB');
    this._postBlind(this.seats[bbSeat], this.bigBlind, 'BB');

    // 6) Xác định người hành động đầu tiên
    let firstSeat;
    if (eligible.length === 2) {
      // Heads-up preflop: Dealer/SB hành động trước
      firstSeat = this._isActable(this.seats[dealerSeat]) && this._needsAction(this.seats[dealerSeat], hand)
        ? dealerSeat
        : this._findNextToActFrom(dealerSeat);
    } else {
      firstSeat = this._findNextToActFrom(bbSeat);
    }

    if (firstSeat !== null) {
      hand.currentTurnSeat = firstSeat;
      hand.turnDeadline = Date.now() + this.turnTimeMs;
      return { started: true, handEnded: false, handNumber: hand.number };
    }

    // Hiếm gặp: mọi người đều all-in từ blind → chia nốt board và so bài
    this._runoutBoard();
    const finish = this._finishHand({ showdown: true });
    return { started: true, handEnded: true, handNumber: hand.number, result: finish.result };
  }

  // ---------------------------------------------------------------------------
  // Hành động hợp lệ
  // ---------------------------------------------------------------------------

  /**
   * Trả về các hành động hợp lệ của người chơi đang đến lượt.
   * Client dùng dữ liệu này để dựng thanh trượt tố và nút bấm.
   */
  getLegalActions(seatIndex) {
    const hand = this.hand;
    if (!hand || hand.currentTurnSeat !== seatIndex) return null;
    const p = this.seats[seatIndex];
    if (!p || !p.inHand || p.folded || p.allIn) return null;

    const toCall = Math.max(0, hand.currentBet - p.bet);
    const maxRaiseTo = p.bet + p.stack;
    const canCheck = toCall === 0;
    const canCall = toCall > 0;
    const callAmount = Math.min(toCall, p.stack);

    // Chỉ được tố nếu chưa hành động kể từ lần raise đầy đủ gần nhất
    // (short all-in không mở lại quyền tố cho người đã hành động).
    const canRaise = maxRaiseTo > hand.currentBet && !p.acted;
    let minRaiseTo = 0;
    if (canRaise) {
      const fullMin = hand.currentBet === 0 ? this.bigBlind : hand.currentBet + hand.minRaise;
      minRaiseTo = Math.min(maxRaiseTo, Math.max(hand.currentBet + 1, fullMin));
    }

    return {
      canFold: true,
      canCheck,
      canCall,
      callAmount,
      toCall,
      canRaise,
      minRaiseTo,
      maxRaiseTo,
      canAllIn: canRaise,
      allInIsCall: maxRaiseTo <= hand.currentBet,
      stack: p.stack,
      currentBet: hand.currentBet,
      minRaise: hand.minRaise,
      pot: this.totalPot(),
    };
  }

  /** Gợi ý tên tay bài hiện tại của một ghế (chỉ dùng cho chính người chơi đó). */
  getHandHint(seatIndex) {
    const p = this.seats[seatIndex];
    if (!p) return '';
    const board = this.hand ? this.hand.board : this.lastResult ? this.lastResult.board : [];
    return describeHand(p.holeCards, board);
  }

  _takeChips(p, amount) {
    if (amount < 0 || amount > p.stack) throw new GameError('Không đủ chip.');
    p.stack -= amount;
    if (p.stack === 0) p.allIn = true;
  }

  _call(p, hand, toCall) {
    if (toCall <= 0) {
      p.acted = true;
      p.lastAction = 'check';
      return;
    }
    const pay = Math.min(toCall, p.stack);
    this._takeChips(p, pay);
    p.bet += pay;
    p.committed += pay;
    p.acted = true;
    p.lastAction = p.allIn ? 'call_allin' : 'call';
  }

  _raiseTo(p, hand, raiseTo, isAllIn) {
    if (p.acted) {
      throw new GameError('Bạn không thể tố thêm khi lượt cược chưa được mở lại.', 'RAISE_NOT_REOPENED');
    }
    const previousBet = hand.currentBet;
    const maxRaiseTo = p.bet + p.stack;
    if (!Number.isInteger(raiseTo) || raiseTo <= previousBet) {
      throw new GameError('Mức tố phải lớn hơn mức cược hiện tại.', 'INVALID_RAISE');
    }
    if (raiseTo > maxRaiseTo) {
      throw new GameError('Bạn không đủ chip để tố mức này.', 'INSUFFICIENT_CHIPS');
    }

    const increment = raiseTo - previousBet;
    const fullMin = previousBet === 0 ? this.bigBlind : previousBet + hand.minRaise;
    if (raiseTo < fullMin && !isAllIn) {
      throw new GameError(`Mức tố tối thiểu là ${fullMin}.`, 'RAISE_TOO_SMALL');
    }

    const pay = raiseTo - p.bet;
    this._takeChips(p, pay);
    p.bet = raiseTo;
    p.committed += pay;

    // Raise đầy đủ (>= mức raise tối thiểu) mới mở lại quyền tố cho tất cả mọi người.
    const isFullRaise = increment >= hand.minRaise;
    if (isFullRaise) {
      hand.minRaise = increment;
      for (const q of this.seats) {
        if (q && q.inHand && !q.folded && !q.allIn && q !== p) {
          q.acted = false;
        }
      }
    }

    hand.currentBet = raiseTo;
    p.acted = true;
    if (isAllIn) p.lastAction = 'allin';
    else p.lastAction = previousBet === 0 ? 'bet' : 'raise';
  }

  /**
   * Thực hiện hành động của người chơi đang đến lượt.
   * @param {number} seatIndex
   * @param {'fold'|'check'|'call'|'raise'|'allin'} action
   * @param {number} [amount] với action='raise': tổng mức cược muốn đặt trong street hiện tại (raise-to)
   */
  act(seatIndex, action, amount) {
    const hand = this.hand;
    if (!hand) throw new GameError('Không có ván nào đang diễn ra.', 'NO_HAND');
    if (hand.currentTurnSeat !== seatIndex) {
      throw new GameError('Chưa đến lượt của bạn.', 'NOT_YOUR_TURN');
    }
    const p = this.seats[seatIndex];
    if (!p || !p.inHand || p.folded || p.allIn) {
      throw new GameError('Bạn không thể hành động lúc này.', 'CANNOT_ACT');
    }

    const normalized = String(action || '').toLowerCase();
    const toCall = Math.max(0, hand.currentBet - p.bet);

    switch (normalized) {
      case 'fold': {
        p.folded = true;
        p.acted = true;
        p.lastAction = 'fold';
        break;
      }
      case 'check': {
        if (toCall > 0) throw new GameError('Không thể xem khi đang có cược cần theo.', 'CANNOT_CHECK');
        p.acted = true;
        p.lastAction = 'check';
        break;
      }
      case 'call': {
        this._call(p, hand, toCall);
        break;
      }
      case 'allin':
      case 'all-in':
      case 'all_in': {
        const maxRaiseTo = p.bet + p.stack;
        if (maxRaiseTo <= hand.currentBet) {
          // All-in chỉ đủ để theo → xử lý như call all-in
          this._call(p, hand, toCall);
        } else {
          this._raiseTo(p, hand, maxRaiseTo, true);
        }
        break;
      }
      case 'raise':
      case 'bet': {
        if (p.acted) {
          throw new GameError('Bạn không thể tố thêm khi lượt cược chưa được mở lại.', 'RAISE_NOT_REOPENED');
        }
        const raiseTo = Number(amount);
        if (!Number.isInteger(raiseTo)) throw new GameError('Mức tố không hợp lệ.', 'INVALID_RAISE');
        const maxRaiseTo = p.bet + p.stack;
        this._raiseTo(p, hand, raiseTo, raiseTo === maxRaiseTo);
        break;
      }
      default:
        throw new GameError('Hành động không hợp lệ.', 'UNKNOWN_ACTION');
    }

    return this._afterAction(p, seatIndex);
  }

  /** Tự động Check nếu có thể, ngược lại Fold (dùng khi hết giờ). */
  autoAct(seatIndex) {
    const legal = this.getLegalActions(seatIndex);
    if (!legal) throw new GameError('Chưa đến lượt.', 'NOT_YOUR_TURN');
    return this.act(seatIndex, legal.canCheck ? 'check' : 'fold');
  }

  /**
   * Ép một người chơi úp bài ngay lập tức dù có đang đến lượt hay không.
   * Dùng khi người chơi rời bàn / mất kết nối / AFK (ghost player) — không chờ tới lượt họ.
   * - Nếu chỉ còn 1 người chưa úp → kết thúc ván và trao toàn bộ pot cho người đó.
   * - Nếu đúng người đang đến lượt bị ép úp → chuyển lượt / sang vòng kế tiếp như bình thường.
   */
  forceFoldSeat(seatIndex) {
    const hand = this.hand;
    if (!hand) return { handEnded: false };
    const p = this.seats[seatIndex];
    if (!p || !p.inHand || p.folded || p.allIn) return { handEnded: false };

    p.folded = true;
    p.acted = true;
    p.lastAction = 'fold';

    const active = this.seats.filter((q) => q && q.inHand && !q.folded);
    if (active.length <= 1) {
      return this._finishHand({ showdown: false });
    }

    // Chỉ cần chuyển lượt nếu người bị ép úp đang là người tới lượt
    if (hand.currentTurnSeat !== seatIndex) {
      return { handEnded: false, nextTurnSeat: hand.currentTurnSeat };
    }
    const nextSeat = this._findNextToActFrom(seatIndex);
    if (nextSeat !== null) {
      hand.currentTurnSeat = nextSeat;
      hand.turnDeadline = Date.now() + this.turnTimeMs;
      return { handEnded: false, nextTurnSeat: nextSeat };
    }
    return this._advanceStreet();
  }

  _afterAction(p, seatIndex) {
    const hand = this.hand;
    const active = this.seats.filter((q) => q && q.inHand && !q.folded);

    // Chỉ còn một người chưa úp → thắng toàn bộ pot, không cần lật bài
    if (active.length === 1) {
      return this._finishHand({ showdown: false });
    }

    const nextSeat = this._findNextToActFrom(seatIndex);
    if (nextSeat !== null) {
      hand.currentTurnSeat = nextSeat;
      hand.turnDeadline = Date.now() + this.turnTimeMs;
      return { handEnded: false, nextTurnSeat: nextSeat };
    }

    return this._advanceStreet();
  }

  /** Kết thúc vòng cược hiện tại: mở lá tiếp theo hoặc chạy nốt board nếu hết người cược được. */
  _advanceStreet() {
    const hand = this.hand;

    if (hand.street === 'river') {
      return this._finishHand({ showdown: true });
    }

    const nextStreet = { preflop: 'flop', flop: 'turn', turn: 'river' }[hand.street];
    hand.street = nextStreet;

    for (const p of this.seats) {
      if (p && p.inHand) {
        p.bet = 0;
        p.acted = false;
        p.lastAction = null;
      }
    }
    hand.currentBet = 0;
    hand.minRaise = this.bigBlind;

    this._dealBoard(nextStreet === 'flop' ? 3 : 1);

    const actable = this.seats.filter((p) => this._isActable(p));
    if (actable.length <= 1) {
      // Không còn đủ 2 người có thể cược → tự động chia nốt board và so bài
      this._runoutBoard();
      return this._finishHand({ showdown: true });
    }

    const firstSeat = this._findNextToActFrom(hand.dealerSeat);
    if (firstSeat === null) {
      this._runoutBoard();
      return this._finishHand({ showdown: true });
    }

    hand.currentTurnSeat = firstSeat;
    hand.turnDeadline = Date.now() + this.turnTimeMs;
    return { handEnded: false, nextTurnSeat: firstSeat, street: nextStreet };
  }

  // ---------------------------------------------------------------------------
  // Kết thúc ván, chia pot
  // ---------------------------------------------------------------------------

  /** Sắp xếp các ghế theo thứ tự từ người bên trái Dealer (dùng chia chip lẻ). */
  _orderFromLeftOfDealer(seatList) {
    const dealer = this.hand.dealerSeat;
    const distance = (seat) => {
      const d = (seat - dealer + this.maxSeats) % this.maxSeats;
      return d === 0 ? this.maxSeats : d;
    };
    return seatList.slice().sort((a, b) => distance(a) - distance(b));
  }

  /**
   * Kết thúc ván:
   *   - showdown=false: chỉ còn 1 người chưa fold, nhận toàn bộ pot.
   *   - showdown=true: so bài, tính main/side pot, chia đều + chip lẻ.
   */
  _finishHand({ showdown }) {
    const hand = this.hand;
    const inHandPlayers = this.seats.filter((p) => p && p.inHand);
    const active = inHandPlayers.filter((p) => !p.folded);
    const totalPot = inHandPlayers.reduce((sum, p) => sum + p.committed, 0);

    const pots = [];
    let winnerSeats = [];

    if (!showdown) {
      // Thắng do những người khác fold
      const winner = active[0];
      if (!winner) throw new GameError('Lỗi trạng thái ván: không còn người chơi.');
      winner.stack += totalPot;
      winner.won = totalPot;
      for (const p of inHandPlayers) {
        p.net = (p === winner ? totalPot : 0) - p.committed;
        if (p !== winner) p.won = 0;
      }
      winnerSeats = [winner.seatIndex];
      pots.push({
        amount: totalPot,
        eligible: [winner.seatIndex],
        contested: false,
        winners: [{ seat: winner.seatIndex, amount: totalPot }],
      });
    } else {
      // 1) Chấm điểm tất cả người chơi còn lại
      const evaluations = new Map();
      for (const p of active) {
        const evaluated = evaluateBest([...p.holeCards, ...hand.board]);
        evaluations.set(p.seatIndex, evaluated);
        p.handName = evaluated.name;
        p.bestCards = evaluated.cards.slice();
        p.revealed = true;
      }
      for (const p of inHandPlayers) {
        p.won = 0;
        p.net = 0;
        if (p.folded) p.revealed = false;
      }

      // 2) Tính Main Pot + Side Pot từ committed
      const potDefs = computePots(
        inHandPlayers.map((p) => ({ seat: p.seatIndex, committed: p.committed, folded: p.folded }))
      );

      const contestedWinners = new Set();

      // 3) Với từng pot: tìm người thắng, chia đều, chip lẻ ưu tiên người gần trái Dealer nhất
      for (const def of potDefs) {
        const eligible = def.eligible.map((s) => this.seats[s]).filter(Boolean);
        if (eligible.length === 0) continue;

        let bestEval = null;
        for (const p of eligible) {
          const ev = evaluations.get(p.seatIndex);
          if (!bestEval || compareEvaluated(ev, bestEval) > 0) bestEval = ev;
        }
        const winners = eligible.filter((p) => compareEvaluated(evaluations.get(p.seatIndex), bestEval) === 0);
        const ordered = this._orderFromLeftOfDealer(winners.map((p) => p.seatIndex));

        const share = Math.floor(def.amount / ordered.length);
        let remainder = def.amount % ordered.length;
        const potWinners = ordered.map((seat) => {
          let amt = share;
          if (remainder > 0) {
            amt += 1;
            remainder -= 1;
          }
          const p = this.seats[seat];
          p.stack += amt;
          p.won += amt;
          return { seat, amount: amt };
        });

        const contested = eligible.length >= 2;
        pots.push({ amount: def.amount, eligible: def.eligible, contested, winners: potWinners });
        if (contested) {
          for (const w of potWinners) contestedWinners.add(w.seat);
        }
      }

      if (contestedWinners.size > 0) {
        winnerSeats = Array.from(contestedWinners);
      } else {
        // Dự phòng: nếu không có pot tranh chấp, chọn người nhận nhiều chip nhất
        let maxWon = -1;
        for (const p of active) {
          if (p.won > maxWon) {
            maxWon = p.won;
            winnerSeats = [p.seatIndex];
          } else if (p.won === maxWon) {
            winnerSeats.push(p.seatIndex);
          }
        }
      }

      for (const p of inHandPlayers) {
        p.net = p.won - p.committed;
      }
    }

    // 4) Tổng hợp kết quả trả về cho UI / lịch sử
    const winners = winnerSeats
      .map((seat) => this.seats[seat])
      .filter(Boolean)
      .map((p) => ({
        seat: p.seatIndex,
        userId: p.userId,
        // `uid` là alias thống nhất với lịch sử ván; `userId` giữ cho state/socket hiện tại
        uid: p.userId,
        username: p.username || null,
        displayName: p.displayName,
        avatar: p.avatar,
        isBot: Boolean(p.isBot),
        // `amount` giữ tương thích UI cũ, `amountWon` là tên chuẩn thống nhất với lịch sử/serverless
        amount: p.won,
        amountWon: p.won,
        net: p.net,
        handName: p.handName || null,
        bestCards: p.bestCards ? p.bestCards.slice() : [],
        holeCards: p.holeCards.slice(),
        revealed: Boolean(p.revealed),
      }))
      .sort((a, b) => b.amount - a.amount);

    const players = inHandPlayers
      .slice()
      .sort((a, b) => a.seatIndex - b.seatIndex)
      .map((p) => ({
        seat: p.seatIndex,
        userId: p.userId,
        username: p.username || null,
        displayName: p.displayName,
        avatar: p.avatar,
        isBot: Boolean(p.isBot),
        holeCards: p.holeCards.slice(),
        revealed: Boolean(p.revealed),
        folded: p.folded,
        allIn: p.allIn,
        committed: p.committed,
        won: p.won,
        net: p.net,
        handName: p.handName || null,
        bestCards: p.bestCards ? p.bestCards.slice() : [],
        lastAction: p.lastAction,
      }));

    const result = {
      handNumber: hand.number,
      // Mã ván duy nhất (room sẽ ghép thêm roomId ở _handleHandEnded để lưu DB chống trùng)
      handKey: `${hand.number}-${Date.parse(hand.startedAt) || Date.now()}`,
      board: hand.board.slice(),
      street: showdown ? 'showdown' : 'fold',
      totalPot,
      pots,
      winners,
      players,
      startedAt: hand.startedAt,
      endedAt: new Date().toISOString(),
    };

    // 5) Dọn cờ ván hiện tại: reset inHand/allIn/bet/committed/acted ngay khi kết thúc
    //    (giữ folded/revealed/handName tới ván sau để UI hiển thị kết quả; _resetForNewHand
    //    sẽ reset TOÀN BỘ cờ khi bắt đầu ván mới → không bao giờ kẹt ALL-IN sang ván kế tiếp).
    for (const p of inHandPlayers) {
      p.inHand = false;
      p.allIn = false;
      p.bet = 0;
      p.committed = 0;
      p.acted = false;
    }

    this.hand = null;
    this.lastResult = result;
    return { handEnded: true, result };
  }
}

module.exports = { PokerEngine, GameError };
