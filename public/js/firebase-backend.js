/**
 * Serverless Backend chạy 100% trên Firebase Realtime Database (không cần server Node.js).
 * Tự động kích hoạt trên static host (Vercel / GitHub Pages) khi `POKER_CONFIG.apiBase` rỗng.
 * Khi có `BACKEND_URL` hoặc chạy localhost (Node server), module này ở trạng thái ngủ yên.
 *
 * Lưu ý bảo mật: chế độ này KHÔNG dùng server riêng và KHÔNG dùng Firebase Auth nên chỉ phù
 * hợp chơi giải trí cùng bạn bè. Nếu cần chống gian lận chặt chẽ, hãy cấu hình BACKEND_URL.
 */
(function () {
  'use strict';

  const STARTING_CHIPS = 100000;
  const NEXT_HAND_DELAY_MS = 5000;
  const START_DELAY_MS = 2000;
  const MAX_CHAT = 40;
  const MAX_HISTORY_PER_ROOM = 30;
  const TURN_TIME_MS = 30000;

  const RANKS = '23456789TJQKA';
  const SUITS = 'shdc';
  const RANK_VALUE = {};
  for (let i = 0; i < RANKS.length; i += 1) RANK_VALUE[RANKS[i]] = i + 2;

  const HAND_NAMES = [
    'Mậu thầu',
    'Một đôi',
    'Hai đôi',
    'Sám cô',
    'Sảnh',
    'Thùng',
    'Cù lũ',
    'Tứ quý',
    'Thùng phá sảnh',
  ];

  // ---------------------------------------------------------------------------
  // Kiểm tra chế độ hoạt động
  // ---------------------------------------------------------------------------
  const runtimeConfig = window.POKER_CONFIG || {};
  const API_BASE = String(runtimeConfig.apiBase || '').trim().replace(/\/+$/, '');
  const IS_STATIC_HOST = /\.(github\.io|vercel\.app)$/i.test(window.location.hostname);
  const ENABLED = runtimeConfig.mode === 'firebase' || (!API_BASE && IS_STATIC_HOST);

  function fb() {
    return window.FirebaseClient;
  }

  async function waitForFirebase() {
    for (let i = 0; i < 60; i += 1) {
      if (fb() && fb().isReady && fb().isReady()) return fb();
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('Không khởi tạo được Firebase SDK. Vui lòng tải lại trang.');
  }

  // ---------------------------------------------------------------------------
  // Tiện ích bảo mật & định dạng
  // ---------------------------------------------------------------------------
  function nowIso() {
    return new Date().toISOString();
  }

  function emailKey(email) {
    return String(email || '').trim().toLowerCase().replace(/[.#$[\]/]/g, ',');
  }

  function makeSalt() {
    const bytes = new Uint8Array(12);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function sha256Hex(str) {
    const enc = new TextEncoder().encode(str);
    if (window.crypto && crypto.subtle && crypto.subtle.digest) {
      const buf = await crypto.subtle.digest('SHA-256', enc);
      return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
    }
    // Fallback rất đơn giản nếu thiếu WebCrypto (ít khi xảy ra trên HTTPS)
    let h = 2166136261;
    for (let i = 0; i < str.length; i += 1) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  async function hashPassword(password, salt) {
    const s = salt || makeSalt();
    const digest = await sha256Hex(`${s}:${password}`);
    return `${s}$${digest}`;
  }

  async function verifyPassword(password, stored) {
    if (!stored || !stored.includes('$')) return false;
    const [salt, expected] = stored.split('$');
    const actual = await sha256Hex(`${salt}:${password}`);
    return actual === expected;
  }

  function sanitizeUser(u) {
    if (!u) return null;
    return {
      id: u.id,
      username: u.username,
      email: u.email,
      displayName: u.displayName || u.username,
      avatar: u.avatar || '♠',
      role: u.role || 'player',
      balance: Number(u.balance) || 0,
      status: u.status || 'active',
      createdAt: u.createdAt || nowIso(),
      stats: {
        handsPlayed: Number(u.stats && u.stats.handsPlayed) || 0,
        handsWon: Number(u.stats && u.stats.handsWon) || 0,
        netProfit: Number(u.stats && u.stats.netProfit) || 0,
      },
    };
  }

  function apiError(message, status = 400, code = 'BAD_REQUEST') {
    const err = new Error(message);
    err.status = status;
    err.code = code;
    return err;
  }

  function encodeToken(userId) {
    return `sf_${userId}_${Date.now().toString(36)}`;
  }

  function decodeTokenUserId(token) {
    if (!token || !String(token).startsWith('sf_')) return null;
    const rest = String(token).slice(3);
    const idx = rest.lastIndexOf('_');
    if (idx <= 0) return null;
    return rest.slice(0, idx);
  }

  async function getCurrentUser(token) {
    const uid = decodeTokenUserId(token);
    if (!uid) return null;
    const client = await waitForFirebase();
    const u = await client.dbGet(`sf_users/${uid}`);
    if (!u || u.status === 'locked') return null;
    return u;
  }

  // ---------------------------------------------------------------------------
  // Đánh giá tay bài Texas Hold'em (5 lá từ 7 lá)
  // ---------------------------------------------------------------------------
  function eval5(cards) {
    const values = cards.map((c) => RANK_VALUE[c[0]]).sort((a, b) => b - a);
    const suits = cards.map((c) => c[1]);
    const isFlush = suits.every((s) => s === suits[0]);

    let isStraight = false;
    let straightHigh = 0;
    const uniq = Array.from(new Set(values));
    if (uniq.length === 5) {
      if (uniq[0] - uniq[4] === 4) {
        isStraight = true;
        straightHigh = uniq[0];
      } else if (uniq[0] === 14 && uniq[1] === 5 && uniq[2] === 4 && uniq[3] === 3 && uniq[4] === 2) {
        isStraight = true;
        straightHigh = 5;
      }
    }

    const counts = new Map();
    for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
    const groups = Array.from(counts.entries()).sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : b[0] - a[0]));

    let category = 0;
    let tie = [];
    if (isStraight && isFlush) {
      category = 8;
      tie = [straightHigh];
    } else if (groups[0][1] === 4) {
      category = 7;
      tie = [groups[0][0], groups[1][0]];
    } else if (groups[0][1] === 3 && groups[1][1] === 2) {
      category = 6;
      tie = [groups[0][0], groups[1][0]];
    } else if (isFlush) {
      category = 5;
      tie = values;
    } else if (isStraight) {
      category = 4;
      tie = [straightHigh];
    } else if (groups[0][1] === 3) {
      category = 3;
      tie = [groups[0][0], groups[1][0], groups[2][0]];
    } else if (groups[0][1] === 2 && groups[1][1] === 2) {
      category = 2;
      tie = [groups[0][0], groups[1][0], groups[2][0]];
    } else if (groups[0][1] === 2) {
      category = 1;
      tie = [groups[0][0], ...groups.slice(1).map((g) => g[0])];
    } else {
      category = 0;
      tie = values;
    }
    return { category, tie, name: category === 8 && straightHigh === 14 ? 'Sảnh Rồng' : HAND_NAMES[category], cards };
  }

  function compareHands(a, b) {
    if (a.category !== b.category) return a.category - b.category;
    for (let i = 0; i < Math.max(a.tie.length, b.tie.length); i += 1) {
      const diff = (a.tie[i] || 0) - (b.tie[i] || 0);
      if (diff !== 0) return diff;
    }
    return 0;
  }

  function evaluateBest(cards) {
    if (cards.length < 5) return null;
    let best = null;
    const n = cards.length;
    for (let i = 0; i < n - 4; i += 1) {
      for (let j = i + 1; j < n - 3; j += 1) {
        for (let k = j + 1; k < n - 2; k += 1) {
          for (let l = k + 1; l < n - 1; l += 1) {
            for (let m = l + 1; m < n; m += 1) {
              const res = eval5([cards[i], cards[j], cards[k], cards[l], cards[m]]);
              if (!best || compareHands(res, best) > 0) best = res;
            }
          }
        }
      }
    }
    return best;
  }

  function makeDeck() {
    const d = [];
    for (const r of RANKS) for (const s of SUITS) d.push(r + s);
    for (let i = d.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = d[i];
      d[i] = d[j];
      d[j] = tmp;
    }
    return d;
  }

  function computePots(seats) {
    const active = seats.filter((p) => p && p.committed > 0);
    const levels = Array.from(new Set(active.map((p) => p.committed))).sort((a, b) => a - b);
    const pots = [];
    let prev = 0;
    for (const lvl of levels) {
      let amount = 0;
      const eligible = [];
      for (const p of active) {
        const contrib = Math.min(p.committed, lvl) - Math.min(p.committed, prev);
        if (contrib > 0) amount += contrib;
        if (!p.folded && p.committed >= lvl) eligible.push(p.seatIndex);
      }
      if (amount > 0) pots.push({ amount, eligible });
      prev = lvl;
    }
    return pots;
  }

  // ---------------------------------------------------------------------------
  // Động cơ bàn chơi trên dữ liệu room JSON
  // ---------------------------------------------------------------------------
  function normalizeSeats(raw, maxSeats) {
    const out = [];
    for (let i = 0; i < maxSeats; i += 1) {
      out.push(raw && raw[i] ? raw[i] : null);
    }
    return out;
  }

  function eligibleSeatsForHand(seats) {
    return seats.filter((p) => p && p.stack > 0 && !p.sittingOut && !p.leaveAfterHand).map((p) => p.seatIndex);
  }

  function nextOccupied(seats, fromSeat, predicate) {
    const n = seats.length;
    for (let step = 1; step <= n; step += 1) {
      const idx = (fromSeat + step) % n;
      const p = seats[idx];
      if (p && predicate(p)) return idx;
    }
    return null;
  }

  function computeLegalActions(room, seatIndex) {
    const hand = room.hand;
    if (!hand || seatIndex === null || seatIndex === undefined) return null;
    if (Number(hand.currentTurnSeat) !== Number(seatIndex)) return null;
    const p = room.seats[seatIndex];
    if (!p || !p.inHand || p.folded || p.allIn) return null;

    const toCall = Math.max(0, Number(hand.currentBet || 0) - Number(p.bet || 0));
    const stack = Number(p.stack) || 0;
    const canCheck = toCall === 0;
    const callAmount = Math.min(toCall, stack);
    const maxTotal = Number(p.bet || 0) + stack;
    const minRaiseTo = Math.min(maxTotal, Number(hand.currentBet || 0) + Number(hand.minRaise || room.bigBlind));
    const canRaise = stack > toCall && maxTotal > Number(hand.currentBet || 0);
    return {
      canFold: true,
      canCheck,
      canCall: toCall > 0,
      callAmount,
      canRaise,
      minRaise: minRaiseTo,
      maxRaise: maxTotal,
      pot: Number(hand.pot) || 0,
      toCall,
      isBet: Number(hand.currentBet || 0) === 0,
    };
  }

  function startNewHand(room) {
    const seats = normalizeSeats(room.seats, room.maxSeats);
    const eligible = eligibleSeatsForHand(seats);
    if (eligible.length < 2) return false;

    const deck = makeDeck();
    const handNumber = (Number(room.handNumber) || 0) + 1;
    const prevDealer = room.lastDealerSeat !== undefined && room.lastDealerSeat !== null ? room.lastDealerSeat : -1;
    const dealerSeat = nextOccupied(seats, prevDealer, (p) => eligible.includes(p.seatIndex));
    const isHeadsUp = eligible.length === 2;
    const sbSeat = isHeadsUp ? dealerSeat : nextOccupied(seats, dealerSeat, (p) => eligible.includes(p.seatIndex));
    const bbSeat = nextOccupied(seats, sbSeat, (p) => eligible.includes(p.seatIndex));

    for (let i = 0; i < seats.length; i += 1) {
      const p = seats[i];
      if (!p) continue;
      if (eligible.includes(i)) {
        p.inHand = true;
        p.folded = false;
        p.allIn = false;
        p.bet = 0;
        p.committed = 0;
        p.lastAction = null;
        p.revealed = false;
        p.handName = null;
        p.holeCards = [deck.pop(), deck.pop()];
        p.actedThisRound = false;
      } else {
        p.inHand = false;
        p.folded = false;
        p.allIn = false;
        p.bet = 0;
        p.committed = 0;
        p.holeCards = [];
        p.actedThisRound = true;
      }
    }

    const postBlind = (seatIdx, amt) => {
      const p = seats[seatIdx];
      const posted = Math.min(p.stack, amt);
      p.stack -= posted;
      p.bet += posted;
      p.committed += posted;
      if (p.stack === 0) p.allIn = true;
      return posted;
    };

    const sbAmt = postBlind(sbSeat, room.smallBlind);
    const bbAmt = postBlind(bbSeat, room.bigBlind);
    const currentBet = Math.max(sbAmt, bbAmt, room.bigBlind);
    const firstTurn = nextOccupied(seats, bbSeat, (p) => p.inHand && !p.folded && !p.allIn);

    room.seats = seats;
    room.handNumber = handNumber;
    room.lastDealerSeat = dealerSeat;
    room.status = 'playing';
    room.nextHandAt = null;
    room.lastResult = null;
    room.hand = {
      handNumber,
      street: 'preflop',
      deck,
      board: [],
      pot: seats.reduce((sum, p) => sum + (p ? p.committed : 0), 0),
      currentBet,
      minRaise: room.bigBlind,
      dealerSeat,
      sbSeat,
      bbSeat,
      currentTurnSeat: firstTurn,
      turnDeadline: firstTurn !== null ? Date.now() + TURN_TIME_MS : null,
      startedAt: nowIso(),
    };
    return true;
  }

  function finishHand(room, byFold) {
    const seats = normalizeSeats(room.seats, room.maxSeats);
    const hand = room.hand;
    const totalPot = seats.reduce((s, p) => s + (p ? Number(p.committed) || 0 : 0), 0);
    const winners = [];
    const playersSummary = [];

    if (byFold) {
      const last = seats.find((p) => p && p.inHand && !p.folded);
      if (last) {
        last.stack += totalPot;
        winners.push({
          seat: last.seatIndex,
          displayName: last.displayName,
          avatar: last.avatar,
          amount: totalPot,
          handName: 'Đối thủ úp bài',
          bestCards: [],
          revealed: false,
          holeCards: [],
        });
      }
      for (const p of seats) {
        if (!p || !p.inHand) continue;
        const won = last && last.seatIndex === p.seatIndex ? totalPot : 0;
        playersSummary.push({
          seat: p.seatIndex,
          userId: p.userId,
          displayName: p.displayName,
          avatar: p.avatar,
          folded: p.folded,
          allIn: p.allIn,
          committed: p.committed,
          won,
          net: won - p.committed,
          handName: null,
          bestCards: [],
          revealed: false,
          holeCards: [],
        });
      }
    } else {
      const evalBySeat = new Map();
      for (const p of seats) {
        if (!p || !p.inHand || p.folded) continue;
        const ev = evaluateBest([...(p.holeCards || []), ...(hand.board || [])]);
        evalBySeat.set(p.seatIndex, ev);
        p.revealed = true;
        p.handName = ev ? ev.name : null;
      }

      const pots = computePots(seats);
      const wonBySeat = new Map();
      for (const pot of pots) {
        const eligible = pot.eligible.filter((s) => evalBySeat.has(s));
        if (!eligible.length) continue;
        let bestEv = null;
        let bestSeats = [];
        for (const s of eligible) {
          const ev = evalBySeat.get(s);
          if (!bestEv || compareHands(ev, bestEv) > 0) {
            bestEv = ev;
            bestSeats = [s];
          } else if (compareHands(ev, bestEv) === 0) {
            bestSeats.push(s);
          }
        }
        const share = Math.floor(pot.amount / bestSeats.length);
        let rem = pot.amount - share * bestSeats.length;
        for (const s of bestSeats) {
          const add = share + (rem > 0 ? 1 : 0);
          if (rem > 0) rem -= 1;
          seats[s].stack += add;
          wonBySeat.set(s, (wonBySeat.get(s) || 0) + add);
        }
      }

      for (const p of seats) {
        if (!p || !p.inHand) continue;
        const ev = evalBySeat.get(p.seatIndex);
        const won = wonBySeat.get(p.seatIndex) || 0;
        if (won > 0) {
          winners.push({
            seat: p.seatIndex,
            displayName: p.displayName,
            avatar: p.avatar,
            amount: won,
            handName: ev ? ev.name : null,
            bestCards: ev ? ev.cards : [],
            revealed: true,
            holeCards: p.holeCards || [],
          });
        }
        playersSummary.push({
          seat: p.seatIndex,
          userId: p.userId,
          displayName: p.displayName,
          avatar: p.avatar,
          folded: p.folded,
          allIn: p.allIn,
          committed: p.committed,
          won,
          net: won - p.committed,
          handName: ev ? ev.name : null,
          bestCards: ev ? ev.cards : [],
          revealed: Boolean(!p.folded),
          holeCards: !p.folded ? p.holeCards || [] : [],
        });
      }
    }

    const result = {
      handNumber: hand.handNumber,
      board: hand.board || [],
      street: byFold ? hand.street : 'showdown',
      totalPot,
      pots: computePots(seats),
      startedAt: hand.startedAt,
      endedAt: nowIso(),
      winners,
      players: playersSummary,
    };

    for (const p of seats) {
      if (!p) continue;
      p.inHand = false;
      p.bet = 0;
      p.committed = 0;
      p.actedThisRound = false;
    }

    room.seats = seats;
    room.hand = null;
    room.lastResult = result;
    room.status = 'waiting';
    room.nextHandAt = Date.now() + NEXT_HAND_DELAY_MS;
    return result;
  }

  function advanceStreetOrFinish(room) {
    const seats = normalizeSeats(room.seats, room.maxSeats);
    const hand = room.hand;
    if (!hand) return null;

    const alive = seats.filter((p) => p && p.inHand && !p.folded);
    if (alive.length <= 1) {
      return finishHand(room, true);
    }

    const canAct = alive.filter((p) => !p.allIn);
    const allMatched = canAct.every((p) => p.actedThisRound && Number(p.bet) === Number(hand.currentBet));
    if (!allMatched) {
      const next = nextOccupied(seats, hand.currentTurnSeat, (p) => p.inHand && !p.folded && !p.allIn);
      hand.currentTurnSeat = next;
      hand.turnDeadline = next !== null ? Date.now() + TURN_TIME_MS : null;
      hand.pot = seats.reduce((s, p) => s + (p ? Number(p.committed) || 0 : 0), 0);
      room.seats = seats;
      return null;
    }

    // Chuyển vòng
    for (const p of seats) {
      if (!p) continue;
      p.bet = 0;
      p.actedThisRound = false;
      if (p.lastAction !== 'fold' && p.lastAction !== 'allin') p.lastAction = null;
    }
    hand.currentBet = 0;
    hand.minRaise = room.bigBlind;
    hand.board = hand.board || [];
    hand.deck = hand.deck || [];

    const dealCount = (n) => {
      for (let i = 0; i < n; i += 1) {
        if (hand.deck.length) hand.board.push(hand.deck.pop());
      }
    };

    const runOut = () => {
      while (hand.board.length < 5 && hand.deck.length) hand.board.push(hand.deck.pop());
      return finishHand(room, false);
    };

    if (canAct.length <= 1) {
      room.seats = seats;
      return runOut();
    }

    if (hand.street === 'preflop') {
      hand.street = 'flop';
      dealCount(3);
    } else if (hand.street === 'flop') {
      hand.street = 'turn';
      dealCount(1);
    } else if (hand.street === 'turn') {
      hand.street = 'river';
      dealCount(1);
    } else {
      room.seats = seats;
      return finishHand(room, false);
    }

    const firstPost = nextOccupied(seats, hand.dealerSeat, (p) => p.inHand && !p.folded && !p.allIn);
    hand.currentTurnSeat = firstPost;
    hand.turnDeadline = firstPost !== null ? Date.now() + TURN_TIME_MS : null;
    hand.pot = seats.reduce((s, p) => s + (p ? Number(p.committed) || 0 : 0), 0);
    room.seats = seats;
    return null;
  }

  function applyAction(room, seatIndex, action, amount) {
    const hand = room.hand;
    if (!hand) return { error: 'Chưa có ván nào đang diễn ra.' };
    if (Number(hand.currentTurnSeat) !== Number(seatIndex)) return { error: 'Chưa tới lượt của bạn.' };
    const seats = normalizeSeats(room.seats, room.maxSeats);
    const p = seats[seatIndex];
    if (!p || !p.inHand || p.folded || p.allIn) return { error: 'Bạn không thể hành động lúc này.' };

    const toCall = Math.max(0, Number(hand.currentBet || 0) - Number(p.bet || 0));
    if (action === 'fold') {
      p.folded = true;
      p.lastAction = 'fold';
      p.actedThisRound = true;
    } else if (action === 'check') {
      if (toCall > 0) return { error: 'Bạn cần theo cược hoặc úp bài.' };
      p.lastAction = 'check';
      p.actedThisRound = true;
    } else if (action === 'call') {
      const pay = Math.min(toCall, p.stack);
      p.stack -= pay;
      p.bet += pay;
      p.committed += pay;
      if (p.stack === 0) {
        p.allIn = true;
        p.lastAction = 'call_allin';
      } else {
        p.lastAction = 'call';
      }
      p.actedThisRound = true;
    } else if (action === 'raise' || action === 'bet' || action === 'allin') {
      const maxTotal = p.bet + p.stack;
      let target = action === 'allin' ? maxTotal : Number(amount);
      if (!Number.isFinite(target)) return { error: 'Mức tố không hợp lệ.' };
      target = Math.max(Math.min(maxTotal, Number(hand.currentBet || 0) + Number(hand.minRaise || room.bigBlind)), Math.min(maxTotal, Math.floor(target)));
      const add = target - p.bet;
      if (add <= 0 || add > p.stack) return { error: 'Số chip không hợp lệ.' };
      const raiseSize = target - Number(hand.currentBet || 0);
      const isFullRaise = raiseSize >= Number(hand.minRaise || room.bigBlind);
      p.stack -= add;
      p.bet += add;
      p.committed += add;
      if (p.stack === 0) p.allIn = true;
      if (isFullRaise) {
        hand.minRaise = Math.max(room.bigBlind, raiseSize);
        for (const other of seats) {
          if (other && other.inHand && !other.folded && !other.allIn && other.seatIndex !== seatIndex) {
            other.actedThisRound = false;
          }
        }
      }
      hand.currentBet = Math.max(Number(hand.currentBet || 0), p.bet);
      p.lastAction = p.allIn ? 'allin' : raiseSize === target ? 'bet' : 'raise';
      p.actedThisRound = true;
    } else {
      return { error: 'Hành động không hợp lệ.' };
    }

    room.seats = seats;
    const finished = advanceStreetOrFinish(room);
    return { ok: true, finished };
  }

  function toLobbyInfo(room) {
    const seats = normalizeSeats(room.seats, room.maxSeats);
    const seatedCount = seats.filter(Boolean).length;
    return {
      id: Number(room.id),
      name: room.name,
      hostId: room.hostId,
      hostName: room.hostName || '',
      smallBlind: Number(room.smallBlind) || 10,
      bigBlind: Number(room.bigBlind) || 20,
      minBuyIn: Number(room.minBuyIn) || 400,
      maxBuyIn: Number(room.maxBuyIn) || 4000,
      maxSeats: Number(room.maxSeats) || 6,
      isPrivate: Boolean(room.isPrivate),
      status: room.hand ? 'playing' : 'waiting',
      playerCount: seatedCount,
      players: seatedCount,
      handNumber: Number(room.handNumber) || 0,
      createdAt: room.createdAt || nowIso(),
    };
  }

  function toClientRoomState(room, user) {
    const seats = normalizeSeats(room.seats, room.maxSeats);
    const myIdx = user ? seats.findIndex((p) => p && p.userId === user.id) : -1;
    const mySeat = myIdx >= 0 ? myIdx : null;
    const legalActions = mySeat !== null ? computeLegalActions(room, mySeat) : null;
    const isTurn = Boolean(legalActions);

    const viewSeats = seats.map((p, idx) => {
      if (!p) return null;
      const isMe = mySeat === idx;
      const showCards = isMe || Boolean(p.revealed);
      return {
        seatIndex: idx,
        userId: p.userId,
        displayName: p.displayName,
        avatar: p.avatar || '♠',
        stack: Number(p.stack) || 0,
        bet: Number(p.bet) || 0,
        committed: Number(p.committed) || 0,
        inHand: Boolean(p.inHand),
        folded: Boolean(p.folded),
        allIn: Boolean(p.allIn),
        sittingOut: Boolean(p.sittingOut),
        disconnected: false,
        leaveAfterHand: Boolean(p.leaveAfterHand),
        lastAction: p.lastAction || null,
        revealed: Boolean(p.revealed),
        handName: p.handName || null,
        holeCards: showCards ? (p.holeCards || []) : [],
        cardCount: Array.isArray(p.holeCards) ? p.holeCards.length : 0,
      };
    });

    const hand = room.hand
      ? {
          handNumber: room.hand.handNumber,
          street: room.hand.street,
          board: room.hand.board || [],
          pot: Number(room.hand.pot) || 0,
          currentBet: Number(room.hand.currentBet) || 0,
          minRaise: Number(room.hand.minRaise) || room.bigBlind,
          dealerSeat: room.hand.dealerSeat,
          sbSeat: room.hand.sbSeat,
          bbSeat: room.hand.bbSeat,
          currentTurnSeat: room.hand.currentTurnSeat,
          turnDeadline: room.hand.turnDeadline,
          startedAt: room.hand.startedAt,
        }
      : null;

    return {
      id: Number(room.id),
      name: room.name,
      hostId: room.hostId,
      hostName: room.hostName || '',
      smallBlind: Number(room.smallBlind),
      bigBlind: Number(room.bigBlind),
      minBuyIn: Number(room.minBuyIn),
      maxBuyIn: Number(room.maxBuyIn),
      maxSeats: Number(room.maxSeats),
      isPrivate: Boolean(room.isPrivate),
      status: hand ? 'playing' : 'waiting',
      handNumber: Number(room.handNumber) || 0,
      hand,
      seats: viewSeats,
      lastResult: room.lastResult || null,
      serverTime: Date.now(),
      me: {
        userId: user ? user.id : null,
        balance: user ? Number(user.balance) || 0 : 0,
        seatIndex: mySeat,
        isTurn,
        legalActions,
        holeCards: mySeat !== null ? (seats[mySeat].holeCards || []) : [],
      },
    };
  }

  // ---------------------------------------------------------------------------
  // REST API Adapter
  // ---------------------------------------------------------------------------
  function withTimeout(promise, ms, message) {
    let timer;
    return Promise.race([
      promise.finally(() => clearTimeout(timer)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(apiError(message || 'Kết nối Firebase quá thời gian. Vui lòng thử lại.', 504, 'TIMEOUT')), ms);
      }),
    ]);
  }

  async function handleRequest(path, options = {}, token = '') {
    return withTimeout(
      handleRequestInner(path, options, token),
      12000,
      'Không kết nối được Firebase Realtime Database (quá thời gian). Hãy kiểm tra mạng, tắt chặn quảng cáo hoặc tải lại trang (Ctrl+F5).'
    );
  }

  async function handleRequestInner(path, options = {}, token = '') {
    const { method = 'GET', body } = options;
    const url = new URL(path, 'https://firebase.local');
    const pathname = url.pathname;
    const client = await waitForFirebase();

    if (pathname === '/api/config' && method === 'GET') {
      return {
        rtdbUrl: client.config && client.config.databaseURL ? client.config.databaseURL : null,
        mode: 'firebase-serverless',
        startingChips: STARTING_CHIPS,
      };
    }

    if (pathname === '/api/auth/register' && method === 'POST') {
      const username = String((body && body.username) || '').trim();
      const email = String((body && body.email) || '').trim().toLowerCase();
      const displayName = String((body && body.displayName) || username).trim().slice(0, 24) || username;
      const password = String((body && body.password) || '');
      if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
        throw apiError('Tên đăng nhập gồm 3–20 ký tự chữ, số hoặc dấu gạch dưới.');
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw apiError('Email không hợp lệ.');
      }
      if (password.length < 6) {
        throw apiError('Mật khẩu phải có ít nhất 6 ký tự.');
      }

      const uKey = username.toLowerCase();
      const eKey = emailKey(email);
      const [existU, existE] = await Promise.all([
        client.dbGet(`sf_usernames/${uKey}`),
        client.dbGet(`sf_emails/${eKey}`),
      ]);
      if (existU) throw apiError('Tên đăng nhập đã tồn tại.', 409, 'USERNAME_TAKEN');
      if (existE) throw apiError('Email đã được đăng ký.', 409, 'EMAIL_TAKEN');

      const id = `u_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const passwordHash = await hashPassword(password);
      const user = {
        id,
        username,
        email,
        displayName,
        avatar: '♠',
        role: 'player',
        balance: STARTING_CHIPS,
        status: 'active',
        passwordHash,
        createdAt: nowIso(),
        stats: { handsPlayed: 0, handsWon: 0, netProfit: 0 },
      };

      await Promise.all([
        client.dbSet(`sf_users/${id}`, user),
        client.dbSet(`sf_usernames/${uKey}`, id),
        client.dbSet(`sf_emails/${eKey}`, id),
      ]);

      return { token: encodeToken(id), user: sanitizeUser(user) };
    }

    if (pathname === '/api/auth/login' && method === 'POST') {
      const identifier = String((body && body.identifier) || '').trim();
      const password = String((body && body.password) || '');
      if (!identifier || !password) throw apiError('Vui lòng nhập đầy đủ thông tin đăng nhập.');

      const uid = identifier.includes('@')
        ? await client.dbGet(`sf_emails/${emailKey(identifier)}`)
        : await client.dbGet(`sf_usernames/${identifier.toLowerCase()}`);
      if (!uid) throw apiError('Sai tài khoản hoặc mật khẩu.', 401, 'INVALID_CREDENTIALS');

      const user = await client.dbGet(`sf_users/${uid}`);
      if (!user) throw apiError('Sai tài khoản hoặc mật khẩu.', 401, 'INVALID_CREDENTIALS');
      if (user.status === 'locked') throw apiError('Tài khoản đã bị khóa.', 403, 'LOCKED');

      const ok = await verifyPassword(password, user.passwordHash);
      if (!ok) throw apiError('Sai tài khoản hoặc mật khẩu.', 401, 'INVALID_CREDENTIALS');

      return { token: encodeToken(user.id), user: sanitizeUser(user) };
    }

    if (pathname === '/api/auth/me' && method === 'GET') {
      const user = await getCurrentUser(token);
      if (!user) throw apiError('Phiên đăng nhập không hợp lệ.', 401, 'UNAUTHORIZED');
      return { user: sanitizeUser(user) };
    }

    if (pathname === '/api/auth/me' && method === 'PATCH') {
      const user = await getCurrentUser(token);
      if (!user) throw apiError('Phiên đăng nhập không hợp lệ.', 401, 'UNAUTHORIZED');
      const displayName = String((body && body.displayName) || user.displayName).trim().slice(0, 24);
      const avatar = String((body && body.avatar) || user.avatar || '♠').slice(0, 4);
      if (!displayName) throw apiError('Tên hiển thị không được để trống.');
      await client.dbUpdate(`sf_users/${user.id}`, { displayName, avatar });
      return { user: sanitizeUser({ ...user, displayName, avatar }) };
    }

    if (pathname === '/api/auth/me/password' && method === 'POST') {
      const user = await getCurrentUser(token);
      if (!user) throw apiError('Phiên đăng nhập không hợp lệ.', 401, 'UNAUTHORIZED');
      const currentPassword = String((body && body.currentPassword) || '');
      const newPassword = String((body && body.newPassword) || '');
      if (newPassword.length < 6) throw apiError('Mật khẩu mới phải có ít nhất 6 ký tự.');
      const ok = await verifyPassword(currentPassword, user.passwordHash);
      if (!ok) throw apiError('Mật khẩu hiện tại không đúng.', 400, 'WRONG_PASSWORD');
      const passwordHash = await hashPassword(newPassword);
      await client.dbUpdate(`sf_users/${user.id}`, { passwordHash });
      return { ok: true, token: encodeToken(user.id) };
    }

    if (pathname === '/api/rooms' && method === 'GET') {
      const raw = await client.dbGet('sf_rooms');
      const list = raw
        ? Object.values(raw)
            .filter((r) => r && r.id !== undefined)
            .map(toLobbyInfo)
            .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        : [];
      return { rooms: list };
    }

    if (pathname === '/api/rooms' && method === 'POST') {
      const user = await getCurrentUser(token);
      if (!user) throw apiError('Vui lòng đăng nhập để tạo bàn.', 401, 'UNAUTHORIZED');
      const name = String((body && body.name) || `Bàn của ${user.displayName}`).trim().slice(0, 40);
      const smallBlind = Math.max(1, Math.floor(Number((body && body.smallBlind) || 100)));
      const bigBlind = Math.max(smallBlind * 2, Math.floor(Number((body && body.bigBlind) || smallBlind * 2)));
      const minBuyIn = Math.max(bigBlind * 10, Math.floor(Number((body && body.minBuyIn) || bigBlind * 20)));
      const maxBuyIn = Math.max(minBuyIn, Math.floor(Number((body && body.maxBuyIn) || bigBlind * 200)));
      const maxSeats = Math.min(9, Math.max(2, Math.floor(Number((body && body.maxSeats) || 6))));
      const password = String((body && body.password) || '').trim();
      const id = Date.now() % 1000000000;

      const room = {
        id,
        name: name || `Bàn #${id}`,
        hostId: user.id,
        hostName: user.displayName,
        smallBlind,
        bigBlind,
        minBuyIn,
        maxBuyIn,
        maxSeats,
        isPrivate: Boolean(password),
        passwordHash: password ? await hashPassword(password) : null,
        status: 'waiting',
        handNumber: 0,
        lastDealerSeat: null,
        createdAt: nowIso(),
        seats: [],
        hand: null,
        lastResult: null,
        chat: [
          {
            type: 'system',
            text: `Phòng "${name}" đã được tạo bởi ${user.displayName}.`,
            at: nowIso(),
          },
        ],
      };
      await client.dbSet(`sf_rooms/${id}`, room);
      return { room: toLobbyInfo(room) };
    }

    if (pathname === '/api/history' && method === 'GET') {
      const roomId = url.searchParams.get('roomId');
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') || 30)));
      if (roomId) {
        const raw = await client.dbGet(`sf_history/${roomId}`);
        const list = raw ? Object.values(raw).sort((a, b) => new Date(b.endedAt || 0) - new Date(a.endedAt || 0)).slice(0, limit) : [];
        return { history: list, hands: list };
      }
      const all = await client.dbGet('sf_history');
      const flat = [];
      if (all && typeof all === 'object') {
        for (const rKey of Object.keys(all)) {
          const group = all[rKey];
          if (!group) continue;
          for (const h of Object.values(group)) flat.push({ ...h, roomId: Number(rKey) });
        }
      }
      flat.sort((a, b) => new Date(b.endedAt || 0) - new Date(a.endedAt || 0));
      const trimmed = flat.slice(0, limit);
      return { history: trimmed, hands: trimmed };
    }

    if (pathname === '/api/leaderboard' && method === 'GET') {
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 50)));
      const raw = await client.dbGet('sf_users');
      const players = raw
        ? Object.values(raw)
            .filter((u) => u && u.id)
            .map(sanitizeUser)
            .sort((a, b) => b.balance - a.balance)
            .slice(0, limit)
        : [];
      return { leaderboard: players, players };
    }

    throw apiError(`Không tìm thấy API: ${method} ${pathname}`, 404, 'NOT_FOUND');
  }

  // ---------------------------------------------------------------------------
  // Socket.IO giả lập qua Firebase Realtime Database watch()
  // ---------------------------------------------------------------------------
  function createSocket(getToken) {
    const listeners = new Map();
    let connected = false;
    let lobbyUnsub = null;
    let roomUnsub = null;
    let activeRoomId = null;
    let autoTimer = null;
    let currentRoomData = null;

    const emitLocal = (event, payload) => {
      const arr = listeners.get(event) || [];
      for (const fn of arr) {
        try {
          fn(payload);
        } catch (err) {
          console.warn('[SF-Socket] handler error:', err);
        }
      }
    };

    const clearAutoTimer = () => {
      if (autoTimer) {
        clearTimeout(autoTimer);
        autoTimer = null;
      }
    };

    const recordHandHistory = async (client, roomId, result) => {
      try {
        await client.dbPush(`sf_history/${roomId}`, {
          handNumber: result.handNumber,
          board: result.board,
          totalPot: result.totalPot,
          winners: result.winners,
          players: result.players,
          endedAt: result.endedAt,
        });
        // Cập nhật thống kê người chơi
        for (const p of result.players || []) {
          if (!p.userId) continue;
          const u = await client.dbGet(`sf_users/${p.userId}`);
          if (!u) continue;
          const st = u.stats || {};
          await client.dbUpdate(`sf_users/${p.userId}`, {
            stats: {
              handsPlayed: (Number(st.handsPlayed) || 0) + 1,
              handsWon: (Number(st.handsWon) || 0) + (p.won > 0 ? 1 : 0),
              netProfit: (Number(st.netProfit) || 0) + (Number(p.net) || 0),
            },
          });
        }
        // Giữ tối đa MAX_HISTORY_PER_ROOM bản ghi gần nhất
        const all = await client.dbGet(`sf_history/${roomId}`);
        if (all) {
          const keys = Object.keys(all);
          if (keys.length > MAX_HISTORY_PER_ROOM) {
            const toRemove = keys.slice(0, keys.length - MAX_HISTORY_PER_ROOM);
            for (const k of toRemove) await client.dbRemove(`sf_history/${roomId}/${k}`);
          }
        }
      } catch (_) {
        // bỏ qua lỗi thống kê
      }
    };

    const maybeScheduleAutoStart = (room) => {
      clearAutoTimer();
      if (!room || room.hand || activeRoomId !== Number(room.id)) return;
      const seats = normalizeSeats(room.seats, room.maxSeats);
      const eligible = eligibleSeatsForHand(seats);
      if (eligible.length < 2) return;

      const delay = room.nextHandAt ? Math.max(800, room.nextHandAt - Date.now()) : START_DELAY_MS;
      autoTimer = setTimeout(async () => {
        try {
          const client = await waitForFirebase();
          const tx = await client.dbTransaction(`sf_rooms/${room.id}`, (cur) => {
            if (!cur || cur.hand) return cur;
            const s = normalizeSeats(cur.seats, cur.maxSeats);
            if (eligibleSeatsForHand(s).length < 2) return cur;
            const ok = startNewHand(cur);
            return ok ? cur : cur;
          });
          void tx;
        } catch (_) {
          // bỏ qua
        }
      }, delay);
    };

    const subscribeLobby = async () => {
      if (lobbyUnsub) return;
      const client = await waitForFirebase();
      lobbyUnsub = client.watch('sf_rooms', (raw) => {
        const list = raw
          ? Object.values(raw)
              .filter((r) => r && r.id !== undefined)
              .map(toLobbyInfo)
              .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
          : [];
        emitLocal('lobby:update', list);
      });
    };

    const unsubscribeRoom = () => {
      clearAutoTimer();
      if (roomUnsub) {
        try { roomUnsub(); } catch (_) { /* bỏ qua */ }
        roomUnsub = null;
      }
      activeRoomId = null;
      currentRoomData = null;
    };

    const socket = {
      get connected() {
        return connected;
      },
      on(event, fn) {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event).push(fn);
        return socket;
      },
      removeAllListeners() {
        listeners.clear();
      },
      connect() {
        if (connected) return socket;
        connected = true;
        waitForFirebase()
          .then(() => {
            emitLocal('connect');
            subscribeLobby();
          })
          .catch((err) => {
            connected = false;
            emitLocal('connect_error', err);
          });
        return socket;
      },
      disconnect() {
        connected = false;
        clearAutoTimer();
        if (lobbyUnsub) {
          try { lobbyUnsub(); } catch (_) { /* bỏ qua */ }
          lobbyUnsub = null;
        }
        unsubscribeRoom();
        emitLocal('disconnect');
      },
      async emit(event, payload, cb) {
        const reply = typeof cb === 'function' ? cb : () => {};
        try {
          const client = await waitForFirebase();
          const user = await getCurrentUser(getToken());
          if (!user && event !== 'room:sync') {
            reply({ ok: false, error: 'Phiên đăng nhập không hợp lệ.', code: 'UNAUTHORIZED' });
            return;
          }

          if (event === 'room:subscribe') {
            const roomId = Number(payload && payload.roomId);
            const room = await client.dbGet(`sf_rooms/${roomId}`);
            if (!room) {
              reply({ ok: false, error: 'Không tìm thấy phòng chơi.', code: 'ROOM_NOT_FOUND' });
              return;
            }
            if (room.isPrivate && room.passwordHash) {
              const okPwd = await verifyPassword(String((payload && payload.password) || ''), room.passwordHash);
              if (!okPwd) {
                reply({ ok: false, error: 'Mật khẩu phòng không đúng.', code: 'WRONG_PASSWORD' });
                return;
              }
            }
            unsubscribeRoom();
            activeRoomId = roomId;
            currentRoomData = room;
            roomUnsub = client.watch(`sf_rooms/${roomId}`, async (live) => {
              if (!live) return;
              currentRoomData = live;
              const u = await getCurrentUser(getToken());
              emitLocal('room:state', toClientRoomState(live, u));
              maybeScheduleAutoStart(live);
            });
            maybeScheduleAutoStart(room);
            reply({
              ok: true,
              state: toClientRoomState(room, user),
              chat: Array.isArray(room.chat) ? room.chat.slice(-MAX_CHAT) : [],
            });
            return;
          }

          if (event === 'room:sync') {
            const roomId = Number((payload && payload.roomId) || activeRoomId);
            if (!roomId) return reply({ ok: false });
            const room = await client.dbGet(`sf_rooms/${roomId}`);
            if (room) emitLocal('room:state', toClientRoomState(room, user));
            reply({ ok: true });
            return;
          }

          if (event === 'room:sit') {
            const roomId = Number(payload && payload.roomId);
            const buyIn = Math.floor(Number(payload && payload.buyIn));
            const reqSeat = payload && payload.seatIndex !== null && payload.seatIndex !== undefined ? Number(payload.seatIndex) : null;
            const room = await client.dbGet(`sf_rooms/${roomId}`);
            if (!room) return reply({ ok: false, error: 'Không tìm thấy phòng.' });
            if (buyIn < Number(room.minBuyIn) || buyIn > Number(room.maxBuyIn)) {
              return reply({ ok: false, error: 'Mức buy-in nằm ngoài giới hạn của bàn.' });
            }
            if (Number(user.balance) < buyIn) {
              return reply({ ok: false, error: 'Số dư không đủ để buy-in.' });
            }

            const seats = normalizeSeats(room.seats, room.maxSeats);
            if (seats.some((p) => p && p.userId === user.id)) {
              return reply({ ok: false, error: 'Bạn đã ngồi trên bàn này rồi.' });
            }
            let seatIdx = reqSeat !== null ? reqSeat : seats.findIndex((p) => !p);
            if (seatIdx < 0 || seatIdx >= room.maxSeats || seats[seatIdx]) {
              seatIdx = seats.findIndex((p) => !p);
            }
            if (seatIdx < 0) return reply({ ok: false, error: 'Bàn đã đầy ghế.' });

            seats[seatIdx] = {
              seatIndex: seatIdx,
              userId: user.id,
              displayName: user.displayName,
              avatar: user.avatar || '♠',
              stack: buyIn,
              bet: 0,
              committed: 0,
              inHand: false,
              folded: false,
              allIn: false,
              sittingOut: false,
              leaveAfterHand: false,
              lastAction: null,
              revealed: false,
              handName: null,
              holeCards: [],
              actedThisRound: false,
            };

            const newBalance = Number(user.balance) - buyIn;
            await client.dbUpdate(`sf_users/${user.id}`, { balance: newBalance });
            const chat = Array.isArray(room.chat) ? room.chat.slice(-(MAX_CHAT - 1)) : [];
            chat.push({ type: 'system', text: `${user.displayName} đã ngồi ghế #${seatIdx + 1} (${buyIn.toLocaleString('vi-VN')} chip).`, at: nowIso() });
            await client.dbUpdate(`sf_rooms/${roomId}`, { seats, chat });
            emitLocal('account:update', sanitizeUser({ ...user, balance: newBalance }));
            reply({ ok: true, seatIndex: seatIdx });
            return;
          }

          if (event === 'room:stand' || event === 'room:leave') {
            const roomId = Number((payload && payload.roomId) || activeRoomId);
            if (roomId) {
              const room = await client.dbGet(`sf_rooms/${roomId}`);
              if (room) {
                const seats = normalizeSeats(room.seats, room.maxSeats);
                const idx = seats.findIndex((p) => p && p.userId === user.id);
                if (idx >= 0) {
                  const p = seats[idx];
                  const refund = Number(p.stack) || 0;
                  seats[idx] = null;
                  const newBalance = Number(user.balance) + refund;
                  await client.dbUpdate(`sf_users/${user.id}`, { balance: newBalance });
                  const chat = Array.isArray(room.chat) ? room.chat.slice(-(MAX_CHAT - 1)) : [];
                  chat.push({ type: 'system', text: `${user.displayName} đã rời bàn.`, at: nowIso() });
                  let finished = null;
                  room.seats = seats;
                  room.chat = chat;
                  if (room.hand && p.inHand && !p.folded) {
                    const alive = seats.filter((s) => s && s.inHand && !s.folded);
                    if (alive.length <= 1) finished = finishHand(room, true);
                    else if (Number(room.hand.currentTurnSeat) === idx) finished = advanceStreetOrFinish(room);
                  }
                  await client.dbSet(`sf_rooms/${roomId}`, room);
                  if (finished) recordHandHistory(client, roomId, finished);
                  emitLocal('account:update', sanitizeUser({ ...user, balance: newBalance }));
                }
              }
            }
            if (event === 'room:leave') unsubscribeRoom();
            reply({ ok: true, pending: false });
            return;
          }

          if (event === 'game:action') {
            const roomId = Number(payload && payload.roomId);
            const room = await client.dbGet(`sf_rooms/${roomId}`);
            if (!room) return reply({ ok: false, error: 'Không tìm thấy phòng.' });
            const seats = normalizeSeats(room.seats, room.maxSeats);
            const seatIdx = seats.findIndex((p) => p && p.userId === user.id);
            if (seatIdx < 0) return reply({ ok: false, error: 'Bạn chưa ngồi trên bàn.' });
            const res = applyAction(room, seatIdx, payload.action, payload.amount);
            if (res.error) return reply({ ok: false, error: res.error });
            await client.dbSet(`sf_rooms/${roomId}`, room);
            if (res.finished) recordHandHistory(client, roomId, res.finished);
            reply({ ok: true });
            return;
          }

          if (event === 'chat:send') {
            const roomId = Number(payload && payload.roomId);
            const text = String((payload && payload.text) || '').trim().slice(0, 240);
            if (!text) return reply({ ok: false, error: 'Tin nhắn trống.' });
            const room = await client.dbGet(`sf_rooms/${roomId}`);
            if (!room) return reply({ ok: false, error: 'Không tìm thấy phòng.' });
            const msg = {
              type: 'user',
              displayName: user.displayName,
              avatar: user.avatar || '♠',
              text,
              at: nowIso(),
            };
            const chat = Array.isArray(room.chat) ? room.chat.slice(-(MAX_CHAT - 1)) : [];
            chat.push(msg);
            await client.dbUpdate(`sf_rooms/${roomId}`, { chat });
            emitLocal('room:chat', msg);
            reply({ ok: true });
            return;
          }

          reply({ ok: false, error: `Sự kiện chưa được hỗ trợ: ${event}` });
        } catch (err) {
          reply({ ok: false, error: (err && err.message) || 'Lỗi kết nối Firebase.' });
        }
      },
    };

    // Tự kết nối giống hành vi mặc định của Socket.IO client
    setTimeout(() => {
      if (!connected) socket.connect();
    }, 0);

    return socket;
  }

  window.FirebaseBackend = {
    enabled: ENABLED,
    request: handleRequest,
    createSocket,
  };
})();
