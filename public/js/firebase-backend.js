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
  // Mặc định cố định cho phòng mới (form tạo bàn chỉ còn tên / số ghế / mật khẩu).
  // Buy-in không còn giới hạn tối thiểu/tối đa: chỉ cần > 0 và ≤ số dư hiện có.
  const ROOM_DEFAULTS = { smallBlind: 10, bigBlind: 20, maxSeats: 6 };
  // Avatar: emoji có sẵn, URL ảnh http(s) hoặc data URL JPEG/PNG/WebP đã crop 1:1 & nén ≤ 256×256.
  const AVATARS = ['♠', '♥', '♦', '♣', '🦊', '🐯', '🐼', '🦁', '🐸', '🐺', '🦅', '🐲', '😎', '🧠', '🎯', '⚡'];
  const AVATAR_MAX_BYTES = 150 * 1024;
  const AVATAR_MAX_URL_LENGTH = 500;
  const AVATAR_DATA_URL_RE = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
  // Ghost player / AFK: mất kết nối quá ~12 giây → tự ép úp + thu hồi ghế
  const DISCONNECT_GRACE_MS = 12000;
  const PRESENCE_HEARTBEAT_MS = 4000;
  // Hết giờ liên tiếp chừng này ván không phản hồi → tự động đứng dậy
  const AFK_LEAVE_AFTER = 2;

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
    for (let i = 0; i < enc.length; i += 1) {
      h ^= enc[i];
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

  /** Kiểm tra magic bytes ảnh (JPEG/PNG/WebP) để chặn data URL giả mạo. */
  function matchesImageMagic(bytes, mime) {
    if (!bytes || bytes.length < 12) return false;
    if (mime === 'jpeg') return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    if (mime === 'png') {
      return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
    }
    if (mime === 'webp') {
      return String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) === 'RIFF' && String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) === 'WEBP';
    }
    return false;
  }

  /**
   * Chuẩn hoá & kiểm tra avatar người dùng gửi lên (giống validateAvatar phía Node).
   * Trả về chuỗi avatar hợp lệ hoặc null nếu không hợp lệ.
   */
  function validateAvatar(value) {
    if (typeof value !== 'string') return null;
    const v = value.trim();
    if (!v) return null;
    if (AVATARS.includes(v)) return v;
    if (v.length <= AVATAR_MAX_URL_LENGTH && /^https?:\/\/[^\s"'<>\\]+$/i.test(v)) {
      try {
        const parsed = new URL(v);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return v;
      } catch (_) {
        return null;
      }
      return null;
    }
    const m = AVATAR_DATA_URL_RE.exec(v);
    if (m) {
      if (v.length > Math.ceil((AVATAR_MAX_BYTES * 4) / 3) + 80) return null;
      let bin;
      try {
        bin = atob(m[2]);
      } catch (_) {
        return null;
      }
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      if (!bytes.length || bytes.length > AVATAR_MAX_BYTES) return null;
      if (!matchesImageMagic(bytes, m[1])) return null;
      return v;
    }
    return null;
  }

  function sanitizeUser(u) {
    if (!u) return null;
    const st = u.stats && typeof u.stats === 'object' ? u.stats : {};
    const totalHands = Number(st.handsPlayed) || 0;
    const handsWon = Number(st.handsWon) || 0;
    return {
      id: u.id,
      username: u.username,
      email: u.email,
      displayName: u.displayName || u.username,
      avatar: u.avatar || '♠',
      role: u.role || 'player',
      balance: Number(u.balance) || 0,
      status: u.status || 'active',
      isLocked: u.status === 'locked',
      createdAt: u.createdAt || nowIso(),
      // Tên field thống nhất với Node / Hồ sơ / Bảng xếp hạng / Lịch sử
      totalHands,
      handsWon,
      gamesPlayed: totalHands,
      gamesWon: handsWon,
      winRate: totalHands > 0 ? Math.round((handsWon / totalHands) * 100) : 0,
      stats: {
        handsPlayed: totalHands,
        handsWon,
        netProfit: Number(st.netProfit) || 0,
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

  /**
   * Đồng bộ avatar / tên hiển thị mới vào các ghế người chơi đang ngồi trong mọi phòng RTDB
   * (serverless không có server riêng nên client tự ghi). Mọi client khác nhận cập nhật qua watch().
   */
  async function syncProfileToRooms(client, userId, profile = {}) {
    try {
      const rooms = await client.dbGet('sf_rooms');
      if (!rooms || typeof rooms !== 'object') return;
      for (const key of Object.keys(rooms)) {
        const room = rooms[key];
        if (!room || typeof room !== 'object') continue;
        const seats = normalizeSeats(room.seats, room.maxSeats || ROOM_DEFAULTS.maxSeats);
        let mine = false;
        for (const p of seats) {
          if (p && p.userId === userId) {
            if (profile.avatar) p.avatar = profile.avatar;
            if (profile.displayName) p.displayName = profile.displayName;
            mine = true;
          }
        }
        if (!mine) continue;
        await client.dbTransaction(`sf_rooms/${key}`, (cur) => {
          if (!cur || typeof cur !== 'object') return undefined;
          const curSeats = normalizeSeats(cur.seats, cur.maxSeats || ROOM_DEFAULTS.maxSeats);
          let changed = false;
          for (const p of curSeats) {
            if (p && p.userId === userId) {
              if (profile.avatar && p.avatar !== profile.avatar) {
                p.avatar = profile.avatar;
                changed = true;
              }
              if (profile.displayName && p.displayName !== profile.displayName) {
                p.displayName = profile.displayName;
                changed = true;
              }
            }
          }
          if (!changed) return undefined;
          cur.seats = curSeats;
          return cur;
        });
      }
    } catch (_) {
      // bỏ qua lỗi đồng bộ ghế — hồ sơ đã được lưu
    }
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
    const currentBet = Number(hand.currentBet) || 0;
    const canCheck = toCall === 0;
    const callAmount = Math.min(toCall, stack);
    const maxRaiseTo = Number(p.bet || 0) + stack;
    // Chỉ được tố nếu chưa hành động kể từ lần raise đầy đủ gần nhất
    const canRaise = maxRaiseTo > currentBet && !p.actedThisRound;
    let minRaiseTo = 0;
    if (canRaise) {
      const fullMin = currentBet === 0 ? Number(room.bigBlind) : currentBet + Number(hand.minRaise || room.bigBlind);
      minRaiseTo = Math.min(maxRaiseTo, Math.max(currentBet + 1, fullMin));
    }
    return {
      canFold: true,
      canCheck,
      canCall: toCall > 0,
      callAmount,
      toCall,
      canRaise,
      minRaise: minRaiseTo,
      minRaiseTo,
      maxRaise: maxRaiseTo,
      maxRaiseTo,
      canAllIn: canRaise,
      allInIsCall: maxRaiseTo <= currentBet,
      stack,
      currentBet,
      pot: Number(hand.pot) || 0,
      isBet: currentBet === 0,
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
      // Mỗi ván mới: bắt đầu lại cờ hết giờ trong ván (chuỗi afkStrikes vẫn giữ qua các ván)
      p.timedOutThisHand = false;
      p.bestCards = [];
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
        p.lastAction = null;
        p.revealed = false;
        p.handName = null;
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
    // Mã ván duy nhất: roomId + số ván + thời điểm bắt đầu (ms) — khóa chống trùng lịch sử/thống kê
    const handId = `r${room.id}-h${hand.handNumber}-${Date.parse(hand.startedAt) || Date.now()}`;
    const wonBySeat = new Map();
    let potResults = [];

    if (byFold) {
      // Thắng do tất cả người khác úp bài: người còn lại nhận toàn bộ pot
      const last = seats.find((p) => p && p.inHand && !p.folded);
      if (last) {
        last.stack += totalPot;
        wonBySeat.set(last.seatIndex, totalPot);
        winners.push({
          seat: last.seatIndex,
          userId: last.userId,
          uid: last.userId,
          username: last.username || null,
          displayName: last.displayName,
          avatar: last.avatar,
          isBot: false,
          amount: totalPot,
          amountWon: totalPot,
          net: totalPot - Number(last.committed || 0),
          handName: null,
          bestCards: [],
          revealed: false,
          holeCards: [],
        });
        potResults = [{
          amount: totalPot,
          eligible: [last.seatIndex],
          contested: false,
          winners: [{ seat: last.seatIndex, amount: totalPot }],
        }];
      }
      for (const p of seats) {
        if (!p || !p.inHand) continue;
        const won = last && last.seatIndex === p.seatIndex ? totalPot : 0;
        playersSummary.push({
          seat: p.seatIndex,
          userId: p.userId,
          username: p.username || null,
          displayName: p.displayName,
          avatar: p.avatar,
          isBot: false,
          folded: Boolean(p.folded),
          allIn: Boolean(p.allIn),
          committed: Number(p.committed) || 0,
          won,
          net: won - (Number(p.committed) || 0),
          handName: null,
          bestCards: [],
          revealed: false,
          holeCards: [],
          lastAction: p.lastAction || null,
        });
      }
    } else {
      // Showdown: chấm điểm mọi người còn lại
      const evalBySeat = new Map();
      for (const p of seats) {
        if (!p || !p.inHand || p.folded) continue;
        const ev = evaluateBest([...(p.holeCards || []), ...(hand.board || [])]);
        evalBySeat.set(p.seatIndex, ev);
        p.revealed = true;
        p.handName = ev ? ev.name : null;
        p.bestCards = ev ? ev.cards.slice() : [];
      }

      // Tính main pot / side pot; với từng pot ghi rõ người thắng + số chip được chia
      // (đủ cho cả trường hợp split pot và nhiều side pot).
      const pots = computePots(seats);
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
        const potWinners = [];
        for (const s of bestSeats) {
          const add = share + (rem > 0 ? 1 : 0);
          if (rem > 0) rem -= 1;
          seats[s].stack += add;
          wonBySeat.set(s, (wonBySeat.get(s) || 0) + add);
          potWinners.push({ seat: s, amount: add });
        }
        potResults.push({
          amount: pot.amount,
          eligible: pot.eligible,
          contested: eligible.length >= 2,
          winners: potWinners,
        });
      }

      for (const p of seats) {
        if (!p || !p.inHand) continue;
        const ev = evalBySeat.get(p.seatIndex);
        const won = wonBySeat.get(p.seatIndex) || 0;
        if (won > 0) {
          winners.push({
            seat: p.seatIndex,
            userId: p.userId,
            uid: p.userId,
            username: p.username || null,
            displayName: p.displayName,
            avatar: p.avatar,
            isBot: false,
            amount: won,
            amountWon: won,
            net: won - (Number(p.committed) || 0),
            handName: ev ? ev.name : null,
            bestCards: ev ? ev.cards.slice() : [],
            revealed: true,
            holeCards: p.holeCards || [],
          });
        }
        playersSummary.push({
          seat: p.seatIndex,
          userId: p.userId,
          username: p.username || null,
          displayName: p.displayName,
          avatar: p.avatar,
          isBot: false,
          folded: Boolean(p.folded),
          allIn: Boolean(p.allIn),
          committed: Number(p.committed) || 0,
          won,
          net: won - (Number(p.committed) || 0),
          handName: ev ? ev.name : null,
          bestCards: ev ? ev.cards.slice() : [],
          revealed: Boolean(!p.folded),
          holeCards: !p.folded ? p.holeCards || [] : [],
          lastAction: p.lastAction || null,
        });
      }
    }

    const result = {
      handId,
      roomId: Number(room.id),
      roomName: room.name || '',
      handNumber: hand.handNumber,
      board: hand.board || [],
      street: byFold ? 'fold' : 'showdown',
      totalPot,
      pot: totalPot,
      pots: potResults,
      startedAt: hand.startedAt,
      endedAt: nowIso(),
      winners,
      players: playersSummary,
    };

    // Dọn toàn bộ cờ trạng thái ván của MỌI ghế để ván mới không bị kẹt ALL-IN / cược cũ / nhãn cũ.
    // Giữ lại revealed/handName/bestCards/holeCards để UI hiển thị kết quả showdown tới ván kế tiếp
    // (startNewHand sẽ reset nốt các trường này).
    for (const p of seats) {
      if (!p) continue;
      p.inHand = false;
      p.folded = false;
      p.allIn = false;
      p.bet = 0;
      p.committed = 0;
      p.actedThisRound = false;
      p.lastAction = null;
    }

    room.hand = null;
    room.lastResult = result;
    room.status = 'waiting';

    // ----- Dọn ghế sau ván: AFK liên tiếp, hết chip, đã yêu cầu rời bàn -----
    // Chip hoàn về số dư được ghi vào room.refunds để client xử lý (serverless không có server riêng).
    const refunds = room.refunds && typeof room.refunds === 'object' ? { ...room.refunds } : {};
    const messages = [];
    for (const p of seats) {
      if (!p) continue;
      if (p.timedOutThisHand) {
        p.afkStrikes = (Number(p.afkStrikes) || 0) + 1;
        p.afk = true;
      } else {
        p.afkStrikes = 0;
        p.afk = false;
      }
      const afkLeave = (Number(p.afkStrikes) || 0) >= AFK_LEAVE_AFTER;
      if (p.stack <= 0 || p.leaveAfterHand || afkLeave) {
        if (p.stack > 0 && p.userId) {
          refunds[p.userId] = (Number(refunds[p.userId]) || 0) + Number(p.stack);
        }
        if (afkLeave && p.stack > 0) messages.push(`${p.displayName} đã tự động rời bàn do AFK quá lâu.`);
        else if (p.stack <= 0) messages.push(`${p.displayName} đã hết chip và rời bàn.`);
        else messages.push(`${p.displayName} đã rời bàn.`);
        seats[p.seatIndex] = null;
      }
    }
    room.refunds = refunds;
    room.seats = seats;

    // Thông báo kết quả vào chat phòng
    const chat = Array.isArray(room.chat) ? room.chat.slice() : [];
    const chatSeq = Number(room.chatSeq) || 0;
    let seq = chatSeq;
    const pushSystem = (text) => {
      seq += 1;
      chat.push({ id: seq, type: 'system', text, at: nowIso() });
    };
    const winnerText = result.winners
      .map((w) => (result.street === 'showdown' && w.handName ? `${w.displayName} (${w.handName})` : w.displayName))
      .join(', ');
    if (winnerText) pushSystem(`🏆 Ván #${result.handNumber}: ${winnerText} thắng ${totalPot.toLocaleString('vi-VN')} chip.`);
    for (const text of messages) pushSystem(text);
    if (chat.length > MAX_CHAT) chat.splice(0, chat.length - MAX_CHAT);
    room.chat = chat;
    room.chatSeq = seq;

    room.nextHandAt = eligibleSeatsForHand(seats).length >= 2 ? Date.now() + NEXT_HAND_DELAY_MS : null;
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

  /**
   * Ép một người chơi úp bài ngay lập tức dù có đang đến lượt hay không
   * (dùng cho người rời bàn / mất kết nối / AFK — ghost player).
   */
  function forceFoldPlayer(room, seatIndex) {
    const hand = room.hand;
    if (!hand) return null;
    const seats = normalizeSeats(room.seats, room.maxSeats);
    const p = seats[seatIndex];
    if (!p || !p.inHand || p.folded || p.allIn) return null;
    p.folded = true;
    p.lastAction = 'fold';
    p.actedThisRound = true;
    room.seats = seats;
    hand.pot = seats.reduce((s, q) => s + (q ? Number(q.committed) || 0 : 0), 0);
    const alive = seats.filter((q) => q && q.inHand && !q.folded);
    if (alive.length <= 1) return finishHand(room, true);
    if (Number(hand.currentTurnSeat) !== Number(seatIndex)) return null;
    const next = nextOccupied(seats, seatIndex, (q) => q.inHand && !q.folded && !q.allIn);
    if (next !== null) {
      hand.currentTurnSeat = next;
      hand.turnDeadline = Date.now() + TURN_TIME_MS;
      return null;
    }
    return advanceStreetOrFinish(room);
  }

  /** Tự động fold những người mất kết nối / đã yêu cầu rời bàn đang đến lượt. */
  function processForcedFolds(room) {
    let guard = 0;
    while (room.hand && guard < 30) {
      guard += 1;
      const seats = normalizeSeats(room.seats, room.maxSeats);
      const idx = room.hand.currentTurnSeat;
      const p = idx !== null && idx !== undefined ? seats[idx] : null;
      if (!p || !p.inHand || p.folded || p.allIn) break;
      if (!(p.disconnected || p.leaveAfterHand)) break;
      const finished = forceFoldPlayer(room, idx);
      if (finished) return finished;
    }
    return null;
  }

  /** Hết giờ lượt: tự động Check nếu được, ngược lại Fold; gắn nhãn AFK. */
  function autoActOnTimeout(room) {
    const hand = room.hand;
    if (!hand || hand.currentTurnSeat === null || hand.currentTurnSeat === undefined) return null;
    const seats = normalizeSeats(room.seats, room.maxSeats);
    const idx = hand.currentTurnSeat;
    const p = seats[idx];
    if (!p || !p.inHand || p.folded || p.allIn) return null;
    if (p.disconnected || p.leaveAfterHand) {
      return forceFoldPlayer(room, idx);
    }
    const timedOut = p.timedOutThisHand;
    p.timedOutThisHand = true;
    p.afk = true;
    room.seats = seats;
    const legal = computeLegalActions(room, idx);
    const action = legal && legal.canCheck ? 'check' : 'fold';
    const res = applyAction(room, idx, action, null);
    if (!res || res.error) {
      if (!timedOut) {
        p.timedOutThisHand = false;
        p.afk = false;
      }
      return null;
    }
    return res.finished || null;
  }

  function toLobbyInfo(room) {
    const seats = normalizeSeats(room.seats, room.maxSeats);
    const seatedCount = seats.filter(Boolean).length;
    return {
      id: Number(room.id),
      name: room.name,
      hostId: room.hostId,
      hostName: room.hostName || '',
      smallBlind: Number(room.smallBlind) || ROOM_DEFAULTS.smallBlind,
      bigBlind: Number(room.bigBlind) || ROOM_DEFAULTS.bigBlind,
      maxSeats: Number(room.maxSeats) || 6,
      isPrivate: Boolean(room.isPrivate),
      status: room.hand ? 'playing' : 'waiting',
      playerCount: seatedCount,
      players: seatedCount,
      handNumber: Number(room.handNumber) || 0,
      createdAt: room.createdAt || nowIso(),
    };
  }

  /** Gợi ý tay bài ngắn gọn cho chính người chơi (giống engine.getHandHint của Node). */
  function handHintFor(p, board) {
    if (!p || !Array.isArray(p.holeCards) || p.holeCards.length < 2) return '';
    const cards = [...p.holeCards, ...(Array.isArray(board) ? board : [])];
    if (cards.length >= 5) {
      const ev = evaluateBest(cards);
      if (ev) return ev.name;
    }
    const [a, b] = p.holeCards;
    if (a && b && a[0] === b[0]) return 'Một đôi';
    return '';
  }

  function toClientRoomState(room, user) {
    const seats = normalizeSeats(room.seats, room.maxSeats);
    const myIdx = user ? seats.findIndex((p) => p && p.userId === user.id) : -1;
    const mySeat = myIdx >= 0 ? myIdx : null;
    const legalActions = mySeat !== null ? computeLegalActions(room, mySeat) : null;
    const isTurn = Boolean(legalActions);
    const board = room.hand ? room.hand.board || [] : room.lastResult ? room.lastResult.board || [] : [];
    const resultPlayers = !room.hand && room.lastResult ? room.lastResult.players || [] : [];
    const resultBySeat = new Map(resultPlayers.map((rp) => [Number(rp.seat), rp]));

    const viewSeats = seats.map((p, idx) => {
      if (!p) return null;
      const isMe = mySeat === idx;
      const showCards = isMe || Boolean(p.revealed);
      const rp = resultBySeat.get(idx);
      const bestCards = Array.isArray(p.bestCards) && p.bestCards.length ? p.bestCards : rp && Array.isArray(rp.bestCards) ? rp.bestCards : [];
      const inLiveHand = Boolean(room.hand);
      return {
        seatIndex: idx,
        userId: p.userId,
        displayName: p.displayName,
        avatar: p.avatar || '♠',
        stack: Number(p.stack) || 0,
        // Cờ của ván hiện tại chỉ có hiệu lực khi đang có ván → không bao giờ lộ ALL-IN / cược cũ khi !hand
        bet: inLiveHand ? Number(p.bet) || 0 : 0,
        committed: inLiveHand ? Number(p.committed) || 0 : 0,
        inHand: inLiveHand ? Boolean(p.inHand) : false,
        folded: inLiveHand ? Boolean(p.folded) : Boolean(rp && rp.folded),
        allIn: inLiveHand ? Boolean(p.allIn) : false,
        sittingOut: Boolean(p.sittingOut),
        disconnected: Boolean(p.disconnected),
        afk: Boolean(p.afk),
        afkStrikes: Number(p.afkStrikes) || 0,
        leaveAfterHand: Boolean(p.leaveAfterHand),
        lastAction: inLiveHand ? p.lastAction || null : null,
        revealed: Boolean(p.revealed),
        handName: p.handName || (rp && rp.handName) || null,
        bestCards,
        holeCards: showCards ? p.holeCards || [] : [],
        hasCards: Array.isArray(p.holeCards) && p.holeCards.length > 0,
        cardCount: Array.isArray(p.holeCards) ? p.holeCards.length : 0,
        isViewer: isMe,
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
          turnTimeMs: TURN_TIME_MS,
          startedAt: room.hand.startedAt,
        }
      : null;

    return {
      id: Number(room.id),
      name: room.name,
      hostId: room.hostId,
      hostName: room.hostName || '',
      smallBlind: Number(room.smallBlind) || ROOM_DEFAULTS.smallBlind,
      bigBlind: Number(room.bigBlind) || ROOM_DEFAULTS.bigBlind,
      maxSeats: Number(room.maxSeats) || ROOM_DEFAULTS.maxSeats,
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
        holeCards: mySeat !== null && seats[mySeat] ? seats[mySeat].holeCards || [] : [],
        handHint: mySeat !== null && seats[mySeat] ? handHintFor(seats[mySeat], board) : '',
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
      const emailInput = String((body && body.email) || '').trim().toLowerCase();
      const displayName = String((body && body.displayName) || username).trim().slice(0, 24) || username;
      const password = String((body && body.password) || '');
      if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
        throw apiError('Tên đăng nhập gồm 3–20 ký tự chữ, số hoặc dấu gạch dưới.');
      }
      // Email không còn bắt buộc — chỉ kiểm tra định dạng nếu người dùng có nhập
      if (emailInput && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailInput)) {
        throw apiError('Email không hợp lệ.');
      }
      if (password.length < 6) {
        throw apiError('Mật khẩu phải có ít nhất 6 ký tự.');
      }

      const uKey = username.toLowerCase();
      const existU = await client.dbGet(`sf_usernames/${uKey}`);
      if (existU) throw apiError('Tên đăng nhập đã tồn tại.', 409, 'USERNAME_TAKEN');

      let eKey = '';
      if (emailInput) {
        eKey = emailKey(emailInput);
        const existE = await client.dbGet(`sf_emails/${eKey}`);
        if (existE) throw apiError('Email đã được đăng ký.', 409, 'EMAIL_TAKEN');
      }

      const id = `u_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const passwordHash = await hashPassword(password);
      const email = emailInput || `${uKey}@poker.local`;
      const user = {
        id,
        username,
        email,
        displayName,
        avatar: validateAvatar(body && body.avatar) || '♠',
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
        ...(eKey ? [client.dbSet(`sf_emails/${eKey}`, id)] : []),
      ]);

      return { token: encodeToken(id), user: sanitizeUser(user) };
    }

    if (pathname === '/api/auth/login' && method === 'POST') {
      const identifier = String((body && body.identifier) || '').trim();
      const password = String((body && body.password) || '');
      if (!identifier || !password) throw apiError('Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu.');

      // Đăng nhập chính bằng username (không phân biệt hoa/thường); vẫn hỗ trợ email cũ nếu có '@'
      const uid = identifier.includes('@')
        ? await client.dbGet(`sf_emails/${emailKey(identifier)}`)
        : await client.dbGet(`sf_usernames/${identifier.toLowerCase()}`);
      if (!uid) throw apiError('Tên đăng nhập hoặc mật khẩu không đúng.', 401, 'INVALID_CREDENTIALS');

      const user = await client.dbGet(`sf_users/${uid}`);
      if (!user) throw apiError('Tên đăng nhập hoặc mật khẩu không đúng.', 401, 'INVALID_CREDENTIALS');
      if (user.status === 'locked') throw apiError('Tài khoản đã bị khóa.', 403, 'LOCKED');

      const ok = await verifyPassword(password, user.passwordHash);
      if (!ok) throw apiError('Tên đăng nhập hoặc mật khẩu không đúng.', 401, 'INVALID_CREDENTIALS');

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
      const displayName = String((body && body.displayName) || user.displayName || '').trim().slice(0, 24);
      if (displayName.length < 2) throw apiError('Tên hiển thị phải có ít nhất 2 ký tự.', 400, 'INVALID_DISPLAY_NAME');
      // Avatar: emoji, URL ảnh http(s) hoặc data URL JPEG/PNG/WebP đã crop 1:1 & nén ≤ 256×256 (≤150KB)
      let avatar = user.avatar || '♠';
      if (body && Object.prototype.hasOwnProperty.call(body, 'avatar')) {
        const nextAvatar = validateAvatar(body.avatar);
        if (!nextAvatar) {
          throw apiError('Avatar không hợp lệ. Chỉ nhận emoji có sẵn, URL ảnh http(s) hoặc ảnh JPEG/PNG/WebP đã nén (tối đa 150KB).', 400, 'INVALID_AVATAR');
        }
        avatar = nextAvatar;
      }
      await client.dbUpdate(`sf_users/${user.id}`, { displayName, avatar });
      // Đồng bộ avatar/tên mới vào ghế đang ngồi ở các phòng
      if (avatar !== (user.avatar || '♠') || displayName !== (user.displayName || user.username)) {
        await syncProfileToRooms(client, user.id, { avatar, displayName });
      }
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
      // Form tối giản: không gửi blind/buy-in → dùng mức mặc định cố định; vẫn nhận giá trị tùy chỉnh hợp lệ
      const optNum = (value, fallback) => {
        if (value === undefined || value === null || value === '') return fallback;
        const n = Math.floor(Number(value));
        return Number.isFinite(n) ? n : fallback;
      };
      const smallBlind = Math.max(1, optNum(body && body.smallBlind, ROOM_DEFAULTS.smallBlind));
      const bigBlind = Math.max(smallBlind * 2, optNum(body && body.bigBlind, smallBlind === ROOM_DEFAULTS.smallBlind ? ROOM_DEFAULTS.bigBlind : smallBlind * 2));
      // Không còn minBuyIn/maxBuyIn: buy-in do người chơi tự chọn (> 0 và ≤ số dư hiện có)
      const maxSeats = Math.min(9, Math.max(2, optNum(body && body.maxSeats, ROOM_DEFAULTS.maxSeats)));
      const password = String((body && body.password) || '').trim();
      const id = Date.now() % 1000000000;
      const displayName = name || `Bàn #${id}`;

      const room = {
        id,
        name: displayName,
        hostId: user.id,
        hostName: user.displayName,
        smallBlind,
        bigBlind,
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
        chatSeq: 1,
        chat: [
          {
            id: 1,
            type: 'system',
            text: `Phòng "${displayName}" đã được tạo bởi ${user.displayName}.`,
            at: nowIso(),
          },
        ],
        presence: {},
        refunds: {},
      };
      await client.dbSet(`sf_rooms/${id}`, room);
      return { room: toLobbyInfo(room) };
    }

    if (pathname === '/api/history' && method === 'GET') {
      const user = await getCurrentUser(token);
      if (!user) throw apiError('Bạn cần đăng nhập để xem lịch sử ván.', 401, 'UNAUTHORIZED');
      const roomId = url.searchParams.get('roomId');
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 30)));

      // Chuẩn hóa 1 bản ghi lịch sử về đúng shape UI cần (giống /api/history của Node):
      // { handId, roomId, roomName, handNumber, pot, board, startedAt, endedAt, me, summary: { winners, players, ... } }
      // đồng thời CHỈ trả về ván mà chính người chơi tham gia và ẩn bài tẩy của đối thủ chưa lật.
      const shapeRecord = (h, fallbackRoomId) => {
        if (!h || typeof h !== 'object') return null;
        const players = Array.isArray(h.players) ? h.players : [];
        const mePlayer = players.find((p) => p && String(p.userId) === String(user.id));
        if (!mePlayer) return null;
        const isVisible = (p) => Boolean(p.revealed) || String(p.userId) === String(user.id);
        const winners = (Array.isArray(h.winners) ? h.winners : []).map((w) => ({
          ...w,
          uid: w.uid ?? w.userId ?? null,
          amount: Number(w.amount ?? w.amountWon ?? 0),
          amountWon: Number(w.amountWon ?? w.amount ?? 0),
          holeCards: isVisible(w) ? w.holeCards || [] : [],
        }));
        const summary = {
          handId: h.handId || null,
          handNumber: h.handNumber,
          board: Array.isArray(h.board) ? h.board : [],
          street: h.street || 'showdown',
          totalPot: Number(h.totalPot) || 0,
          pots: Array.isArray(h.pots) ? h.pots : [],
          startedAt: h.startedAt || null,
          endedAt: h.endedAt || null,
          winners,
          players: players.map((p) => ({
            ...p,
            holeCards: isVisible(p) ? p.holeCards || [] : [],
          })),
        };
        return {
          id: h.handId || null,
          handId: h.handId || null,
          roomId: Number(h.roomId ?? fallbackRoomId) || null,
          roomName: h.roomName || '',
          handNumber: h.handNumber,
          pot: Number(h.totalPot) || 0,
          board: summary.board,
          startedAt: summary.startedAt,
          endedAt: summary.endedAt,
          me: {
            seat: mePlayer.seat,
            net: Number(mePlayer.net) || 0,
            won: Number(mePlayer.won) || 0,
            committed: Number(mePlayer.committed) || 0,
            folded: Boolean(mePlayer.folded),
            handName: mePlayer.handName || null,
            bestCards: Array.isArray(mePlayer.bestCards) ? mePlayer.bestCards : [],
            holeCards: Array.isArray(mePlayer.holeCards) ? mePlayer.holeCards : [],
          },
          summary,
        };
      };

      let rawRecords = [];
      if (roomId) {
        const raw = await client.dbGet(`sf_history/${roomId}`);
        if (raw && typeof raw === 'object') {
          for (const h of Object.values(raw)) {
            if (h && typeof h === 'object') rawRecords.push({ ...h, roomId: h.roomId ?? Number(roomId) });
          }
        }
      } else {
        const all = await client.dbGet('sf_history');
        if (all && typeof all === 'object') {
          for (const rKey of Object.keys(all)) {
            const group = all[rKey];
            if (!group || typeof group !== 'object') continue;
            for (const h of Object.values(group)) {
              if (h && typeof h === 'object') rawRecords.push({ ...h, roomId: h.roomId ?? Number(rKey) });
            }
          }
        }
      }
      rawRecords.sort((a, b) => new Date(b.endedAt || 0) - new Date(a.endedAt || 0));
      const hands = rawRecords.map((h) => shapeRecord(h)).filter(Boolean).slice(0, limit);
      return { hands, history: hands };
    }

    if (pathname === '/api/leaderboard' && method === 'GET') {
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 50)));
      let meUser = null;
      try { meUser = await getCurrentUser(token); } catch (_) { meUser = null; }
      const raw = await client.dbGet('sf_users');
      const players = raw
        ? Object.values(raw)
            .filter((u) => u && u.id && (u.role || 'player') === 'player')
            .map(sanitizeUser)
            .sort((a, b) => (b.balance - a.balance) || (b.handsWon - a.handsWon) || String(a.id).localeCompare(String(b.id)))
            .slice(0, limit)
            .map((u, index) => ({
              rank: index + 1,
              id: u.id,
              username: u.username,
              displayName: u.displayName,
              avatar: u.avatar,
              balance: u.balance,
              totalHands: u.totalHands,
              handsWon: u.handsWon,
              winRate: u.winRate,
              isLocked: Boolean(u.isLocked),
              isMe: Boolean(meUser && u.id === meUser.id),
            }))
        : [];
      const meEntry = players.find((p) => p.isMe);
      return { players, leaderboard: players, me: { rank: meEntry ? meEntry.rank : null } };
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

    /**
     * Lưu lịch sử ván + cộng thống kê người chơi.
     * - Lịch sử ghi theo khóa handId (sf_history/{roomId}/{handId}) → gọi lặp lại không tạo bản trùng.
     * - Thống kê chỉ cộng đúng 1 lần cho mỗi handId nhờ transaction nguyên tử "giành quyền"
     *   trên sf_hand_stats/{handId}; sau đó cộng atomic theo từng user (dbTransaction sf_users/{id})
     *   để nhiều client cùng hoàn tất ván không ghi đè mất số liệu của nhau.
     * - gamesPlayed +1 cho mọi người tham gia; gamesWon +1 cho winners (kể cả chia pot).
     */
    const recordHandHistory = async (client, roomId, result, roomName) => {
      try {
        if (!result || !result.handId) return;
        const handId = result.handId;
        const totalPot = Number(result.totalPot) || 0;
        const record = {
          handId,
          roomId: Number(roomId),
          roomName: roomName || result.roomName || '',
          handNumber: result.handNumber,
          board: Array.isArray(result.board) ? result.board : [],
          street: result.street || 'showdown',
          totalPot,
          pot: totalPot,
          pots: Array.isArray(result.pots) ? result.pots : [],
          winners: Array.isArray(result.winners) ? result.winners : [],
          players: Array.isArray(result.players) ? result.players : [],
          startedAt: result.startedAt || null,
          endedAt: result.endedAt || nowIso(),
        };
        await client.dbSet(`sf_history/${roomId}/${handId}`, record);

        // Giành quyền cộng thống kê đúng 1 lần cho ván này (transaction: đã có → hủy giao dịch)
        let firstProcessor = false;
        try {
          const claim = await client.dbTransaction(`sf_hand_stats/${handId}`, (cur) => {
            if (cur) return undefined;
            return { roomId: Number(roomId), at: nowIso() };
          });
          firstProcessor = Boolean(claim && claim.committed);
        } catch (_) {
          firstProcessor = false;
        }
        if (firstProcessor) {
          for (const p of record.players) {
            if (!p || !p.userId) continue;
            const isWinner = (record.winners || []).some(
              (w) => (w && w.userId !== undefined && String(w.userId) === String(p.userId)) || (w && w.seat === p.seat && Number(w.amountWon ?? w.amount ?? 0) > 0)
            );
            try {
              await client.dbTransaction(`sf_users/${p.userId}`, (u) => {
                if (!u || typeof u !== 'object') return undefined;
                const st = u.stats && typeof u.stats === 'object' ? { ...u.stats } : {};
                st.handsPlayed = (Number(st.handsPlayed) || 0) + 1;
                st.handsWon = (Number(st.handsWon) || 0) + (isWinner ? 1 : 0);
                st.netProfit = (Number(st.netProfit) || 0) + (Number(p.net) || 0);
                u.stats = st;
                return u;
              });
            } catch (_) {
              // bỏ qua lỗi 1 người chơi, vẫn cập nhật những người còn lại
            }
          }
        }

        // Giữ tối đa MAX_HISTORY_PER_ROOM bản ghi gần nhất (xóa theo endedAt cũ nhất)
        const all = await client.dbGet(`sf_history/${roomId}`);
        if (all && typeof all === 'object') {
          const entries = Object.keys(all).map((k) => ({ key: k, endedAt: Date.parse((all[k] && all[k].endedAt) || 0) || 0 }));
          if (entries.length > MAX_HISTORY_PER_ROOM) {
            entries.sort((a, b) => a.endedAt - b.endedAt);
            const toRemove = entries.slice(0, entries.length - MAX_HISTORY_PER_ROOM);
            for (const e of toRemove) await client.dbRemove(`sf_history/${roomId}/${e.key}`);
          }
        }
      } catch (_) {
        // bỏ qua lỗi thống kê
      }
    };

    let presenceTimer = null;
    let watchdogTimer = null;
    let lobbySweepTimer = null;
    let lastRoomSig = '';
    let lastChatSeq = 0;
    let lastUserBalance = null;
    let leavingRoomFlag = false;
    let myUserId = null;

    /** Gán id tăng dần cho tin nhắn chat để client phát hiện tin mới qua watch RTDB. */
    const appendChatEntry = (room, entry) => {
      if (!Array.isArray(room.chat)) room.chat = [];
      room.chat.forEach((m, i) => {
        if (m && (m.id === undefined || m.id === null)) m.id = i + 1;
      });
      const seq = Math.max(Number(room.chatSeq) || 0, ...room.chat.map((m) => Number(m.id) || 0)) + 1;
      const msg = { id: seq, at: nowIso(), ...entry };
      room.chatSeq = seq;
      room.chat.push(msg);
      if (room.chat.length > MAX_CHAT) room.chat.splice(0, room.chat.length - MAX_CHAT);
      return msg;
    };

    /**
     * Hoàn chip (room.refunds) về tài khoản người chơi và tự xóa phòng khi rỗng
     * (không còn ghế, không còn ai theo dõi, không có ván). Serverless không có server riêng
     * nên client nào thực hiện thay đổi phòng sẽ hoàn tất các bước này.
     */
    const settleRoom = async (client, roomId, room) => {
      if (!room || typeof room !== 'object') return null;
      const refunds = room.refunds && typeof room.refunds === 'object' ? room.refunds : null;
      if (refunds && Object.keys(refunds).length) {
        let mineCredited = false;
        for (const [uid, amt] of Object.entries(refunds)) {
          const add = Math.floor(Number(amt) || 0);
          if (add <= 0) continue;
          try {
            const u = await client.dbGet(`sf_users/${uid}`);
            if (u) {
              await client.dbUpdate(`sf_users/${uid}`, { balance: (Number(u.balance) || 0) + add });
              if (String(uid) === String(myUserId)) mineCredited = true;
            }
          } catch (_) {
            // bỏ qua
          }
        }
        try { await client.dbRemove(`sf_rooms/${roomId}/refunds`); } catch (_) { /* bỏ qua */ }
        // Cập nhật số dư hiển thị ngay trên client vừa được hoàn chip
        if (mineCredited && myUserId) {
          try {
            const fresh = await client.dbGet(`sf_users/${myUserId}`);
            if (fresh) emitLocal('account:update', sanitizeUser(fresh));
          } catch (_) { /* bỏ qua */ }
        }
      }
      // Phòng rỗng → xóa khỏi RTDB (sảnh sẽ tự cập nhật qua watch sf_rooms)
      if (!room.hand) {
        const seats = normalizeSeats(room.seats, room.maxSeats || ROOM_DEFAULTS.maxSeats);
        const seated = seats.some(Boolean);
        const presence = room.presence && typeof room.presence === 'object' ? room.presence : {};
        const watching = Object.keys(presence).length > 0;
        if (!seated && !watching) {
          try { await client.dbRemove(`sf_rooms/${roomId}`); } catch (_) { /* bỏ qua */ }
          return null;
        }
      }
      return room;
    };

    /** Ghi heartbeat presence của chính client vào phòng (dùng phát hiện ghost player). */
    const writePresence = async (roomId, uid) => {
      if (!roomId || !uid) return;
      try {
        const client = await waitForFirebase();
        await client.dbTransaction(`sf_rooms/${roomId}`, (cur) => {
          if (!cur || typeof cur !== 'object') return undefined;
          if (!cur.presence || typeof cur.presence !== 'object') cur.presence = {};
          cur.presence[uid] = Date.now();
          return cur;
        });
      } catch (_) {
        // bỏ qua
      }
    };

    const removePresence = async (roomId, uid) => {
      if (!roomId || !uid) return;
      try {
        const client = await waitForFirebase();
        await client.dbRemove(`sf_rooms/${roomId}/presence/${uid}`);
      } catch (_) {
        // bỏ qua
      }
    };

    const handleFinished = async (client, roomId, finished, room) => {
      if (finished) recordHandHistory(client, roomId, finished);
      await settleRoom(client, roomId, room);
    };

    /**
     * Nhịp watchdog chạy trên mọi client đang ở trong phòng:
     *  - Presence quá DISCONNECT_GRACE_MS → ép úp bài + thu hồi ghế + hoàn chip (ghost player).
     *  - Hết giờ lượt → tự động Check/Fold + gắn nhãn AFK (afkStrikes chốt ở cuối ván).
     *  - Tự úp người mất kết nối / xin rời đang đến lượt.
     */
    const runWatchdogTick = async (roomId) => {
      if (!roomId || activeRoomId !== Number(roomId) || leavingRoomFlag) return;
      const now = Date.now();
      let finished = null;
      let tx;
      // Khai báo ngoài try để dùng được sau khối try/catch (settleRoom/recordHandHistory)
      let client;
      try {
        client = await waitForFirebase();
        tx = await client.dbTransaction(`sf_rooms/${roomId}`, (cur) => {
          if (!cur || typeof cur !== 'object') return undefined;
          let changed = false;
          const maxSeats = cur.maxSeats || ROOM_DEFAULTS.maxSeats;
          let seats = normalizeSeats(cur.seats, maxSeats);
          const presence = cur.presence && typeof cur.presence === 'object' ? { ...cur.presence } : {};
          const pushSys = (text) => {
            if (!Array.isArray(cur.chat)) cur.chat = [];
            let seq = Number(cur.chatSeq) || 0;
            for (const m of cur.chat) seq = Math.max(seq, Number(m && m.id) || 0);
            seq += 1;
            cur.chatSeq = seq;
            cur.chat.push({ id: seq, type: 'system', text, at: nowIso() });
            if (cur.chat.length > MAX_CHAT) cur.chat.splice(0, cur.chat.length - MAX_CHAT);
            changed = true;
          };
          const addRefund = (uid, amt) => {
            const add = Number(amt) || 0;
            if (!uid || add <= 0) return;
            if (!cur.refunds || typeof cur.refunds !== 'object') cur.refunds = {};
            cur.refunds[uid] = (Number(cur.refunds[uid]) || 0) + add;
            changed = true;
          };

          // 0) Người chơi quay lại (presence mới) → xóa cờ mất kết nối
          for (const p of seats) {
            if (!p || !p.disconnected || p.leaveAfterHand) continue;
            const ts = Number(presence[p.userId]) || 0;
            if (ts && now - ts <= DISCONNECT_GRACE_MS) {
              p.disconnected = false;
              p.sittingOut = false;
              changed = true;
            }
          }

          // 1) Dọn người mất kết nối quá thời gian giữ ghế (ghost player)
          for (const key of Object.keys(presence)) {
            const ts = Number(presence[key]) || 0;
            if (now - ts <= DISCONNECT_GRACE_MS) continue;
            delete presence[key];
            changed = true;
            let idx = seats.findIndex((p) => p && p.userId === key);
            if (idx < 0) continue;
            let p = seats[idx];
            const firstTime = !p.disconnected && !p.leaveAfterHand;
            p.disconnected = true;
            p.sittingOut = true;
            p.leaveAfterHand = true;
            changed = true;
            if (firstTime) pushSys(`${p.displayName} đã mất kết nối quá lâu và rời bàn.`);
            // Đang trong ván → ép úp ngay; ghế được gỡ + hoàn chip ở cuối ván (finishHand)
            if (cur.hand && p.inHand && !p.folded) {
              cur.seats = seats;
              const res = forceFoldPlayer(cur, idx);
              if (res) finished = res;
              seats = normalizeSeats(cur.seats, maxSeats);
              idx = seats.findIndex((q) => q && q.userId === key);
              p = idx >= 0 ? seats[idx] : null;
            }
            // Không còn trong ván → thu hồi ghế + hoàn chip ngay
            if (p && !(cur.hand && p.inHand)) {
              if (Number(p.stack) > 0) addRefund(p.userId, p.stack);
              seats[idx] = null;
              changed = true;
            }
          }

          // 2) Hết giờ lượt → tự động Check/Fold và gắn nhãn AFK
          if (cur.hand && cur.hand.turnDeadline && now >= Number(cur.hand.turnDeadline)) {
            const res = autoActOnTimeout(cur);
            if (res) finished = res;
            changed = true;
            seats = normalizeSeats(cur.seats, maxSeats);
          }

          // 3) Ép úp những người mất kết nối / xin rời đang đến lượt
          if (cur.hand) {
            const res = processForcedFolds(cur);
            if (res) finished = res;
            seats = normalizeSeats(cur.seats, maxSeats);
          }

          // 4) Dọn ghế mất kết nối còn sót khi không có ván
          if (!cur.hand) {
            for (let i = 0; i < seats.length; i += 1) {
              const p = seats[i];
              if (!p || !p.disconnected) continue;
              // Chỉ dọn khi presence đã mất (đã bị xóa ở trên) — tránh đuổi người vừa reconnect
              if (presence[p.userId]) continue;
              if (Number(p.stack) > 0) addRefund(p.userId, p.stack);
              pushSys(`${p.displayName} đã rời bàn.`);
              seats[i] = null;
              changed = true;
            }
          }

          cur.seats = seats;
          cur.presence = presence;
          return changed ? cur : undefined;
        });
      } catch (_) {
        return;
      }
      const snap = tx && tx.snapshot ? tx.snapshot.val() : null;
      if (!snap) return;
      if (finished) recordHandHistory(client, roomId, finished);
      await settleRoom(client, roomId, snap);
    };

    const maybeScheduleAutoStart = (room) => {
      clearAutoTimer();
      if (!room || room.hand || activeRoomId !== Number(room.id)) return;
      const seats = normalizeSeats(room.seats, room.maxSeats);
      const eligible = eligibleSeatsForHand(seats);
      if (eligible.length < 2) return;

      const delay = room.nextHandAt ? Math.max(800, room.nextHandAt - Date.now()) : START_DELAY_MS;
      autoTimer = setTimeout(async () => {
        autoTimer = null;
        try {
          const client = await waitForFirebase();
          let finished = null;
          const tx = await client.dbTransaction(`sf_rooms/${room.id}`, (cur) => {
            if (!cur || cur.hand) return undefined;
            const s = normalizeSeats(cur.seats, cur.maxSeats);
            if (eligibleSeatsForHand(s).length < 2) return undefined;
            const ok = startNewHand(cur);
            if (!ok) return undefined;
            finished = processForcedFolds(cur) || null;
            return cur;
          });
          const snap = tx && tx.snapshot ? tx.snapshot.val() : null;
          if (snap) await handleFinished(client, room.id, finished, snap);
        } catch (_) {
          // bỏ qua
        }
      }, delay);
    };

    const subscribeLobby = async () => {
      if (lobbyUnsub) return;
      const client = await waitForFirebase();
      let rawRooms = null;
      let lastSig = '';
      const sweeping = new Set();
      /** Xóa phòng bỏ hoang khỏi RTDB, hoàn chip còn lại trên ghế về số dư người chơi. */
      const sweepStaleRoom = async (room) => {
        const rid = Number(room.id);
        if (sweeping.has(rid)) return;
        sweeping.add(rid);
        try {
          const seats = normalizeSeats(room.seats, room.maxSeats || ROOM_DEFAULTS.maxSeats);
          for (const p of seats) {
            if (!p || !p.userId) continue;
            const refund = Math.floor(Number(p.stack) || 0) + Math.floor(Number(p.committed) || 0);
            if (refund <= 0) continue;
            try {
              const u = await client.dbGet(`sf_users/${p.userId}`);
              if (u) await client.dbUpdate(`sf_users/${p.userId}`, { balance: (Number(u.balance) || 0) + refund });
            } catch (_) { /* bỏ qua */ }
          }
          await client.dbRemove(`sf_rooms/${rid}`);
        } catch (_) {
          // bỏ qua
        } finally {
          setTimeout(() => sweeping.delete(rid), 5000);
        }
      };
      const compute = () => {
        const now = Date.now();
        const list = [];
        const stale = [];
        const rooms = rawRooms && typeof rawRooms === 'object' ? rawRooms : {};
        for (const key of Object.keys(rooms)) {
          const room = rooms[key];
          if (!room || room.id === undefined) continue;
          const presence = room.presence && typeof room.presence === 'object' ? room.presence : {};
          const hasFresh = Object.values(presence).some((ts) => now - (Number(ts) || 0) <= DISCONNECT_GRACE_MS);
          const hasSeated = normalizeSeats(room.seats, room.maxSeats || ROOM_DEFAULTS.maxSeats).some(Boolean);
          const createdAt = Date.parse(room.createdAt || 0) || 0;
          // Phòng bỏ hoang: mọi người đã mất kết nối/đóng tab (hoặc tạo xong không vào) quá thời gian giữ ghế
          if (!hasFresh && Number(room.id) !== activeRoomId && (hasSeated || (createdAt && now - createdAt > DISCONNECT_GRACE_MS))) {
            stale.push(room);
            continue;
          }
          list.push(toLobbyInfo(room));
        }
        list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        for (const room of stale) sweepStaleRoom(room);
        const sig = list.map((r) => `${r.id}:${r.playerCount}:${r.status}:${r.handNumber}:${r.chatSeq || 0}`).join('|');
        if (sig !== lastSig) {
          lastSig = sig;
          emitLocal('lobby:update', list);
        }
      };
      lobbyUnsub = client.watch('sf_rooms', (raw) => {
        rawRooms = raw;
        compute();
      });
      if (lobbySweepTimer) clearInterval(lobbySweepTimer);
      lobbySweepTimer = setInterval(() => {
        if (rawRooms) compute();
      }, 3000);
    };

    const stopRoomLoops = () => {
      if (presenceTimer) {
        clearInterval(presenceTimer);
        presenceTimer = null;
      }
      if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
    };

    const unsubscribeRoom = () => {
      clearAutoTimer();
      stopRoomLoops();
      const oldId = activeRoomId;
      if (roomUnsub) {
        try { roomUnsub(); } catch (_) { /* bỏ qua */ }
        roomUnsub = null;
      }
      activeRoomId = null;
      currentRoomData = null;
      lastRoomSig = '';
      lastChatSeq = 0;
      return oldId;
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
        if (lobbySweepTimer) {
          clearInterval(lobbySweepTimer);
          lobbySweepTimer = null;
        }
        if (lobbyUnsub) {
          try { lobbyUnsub(); } catch (_) { /* bỏ qua */ }
          lobbyUnsub = null;
        }
        const oldId = activeRoomId;
        const oldUid = myUserId;
        unsubscribeRoom();
        if (oldId && oldUid) removePresence(oldId, oldUid);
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
            myUserId = user.id;
            leavingRoomFlag = false;
            currentRoomData = room;
            lastChatSeq = Array.isArray(room.chat)
              ? room.chat.reduce((mx, m) => Math.max(mx, Number(m && m.id) || 0), 0)
              : 0;
            // Đánh dấu hiện diện + chạy vòng kiểm tra ghost/AFK cho phòng này
            writePresence(roomId, user.id);
            if (presenceTimer) clearInterval(presenceTimer);
            presenceTimer = setInterval(() => {
              if (activeRoomId === roomId && myUserId) writePresence(roomId, myUserId);
            }, PRESENCE_HEARTBEAT_MS);
            if (watchdogTimer) clearInterval(watchdogTimer);
            watchdogTimer = setInterval(() => {
              if (activeRoomId === roomId) runWatchdogTick(roomId);
            }, 1500);
            roomUnsub = client.watch(`sf_rooms/${roomId}`, async (live) => {
              // Phòng bị xóa khỏi RTDB (hết người / bị dọn) → báo client về sảnh
              if (!live) {
                if (activeRoomId !== roomId) return;
                setTimeout(() => {
                  if (activeRoomId !== roomId) return;
                  unsubscribeRoom();
                  emitLocal('room:closed', {
                    code: 'ROOM_CLOSED',
                    message: 'Phòng chơi đã đóng do không còn người chơi.',
                  });
                }, 0);
                return;
              }
              currentRoomData = live;
              // Phát các tin nhắn chat mới (kể cả tin hệ thống) tới giao diện
              const chat = Array.isArray(live.chat) ? live.chat : [];
              if (chat.length) {
                let maxId = lastChatSeq;
                for (const m of chat) {
                  const id = Number(m && m.id) || 0;
                  if (id > lastChatSeq) emitLocal('room:chat', m);
                  if (id > maxId) maxId = id;
                }
                lastChatSeq = maxId;
              }
              // Nếu ván vừa kết thúc ở client khác mà còn chip chờ hoàn (refunds) → hoàn nốt
              if (live.refunds && typeof live.refunds === 'object' && Object.keys(live.refunds).length) {
                settleRoom(client, roomId, live);
              }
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
            // Bỏ giới hạn min/max buy-in: chỉ cần số nguyên dương và không vượt quá số dư hiện có
            if (!Number.isFinite(buyIn) || buyIn <= 0) {
              return reply({ ok: false, error: 'Mức buy-in phải là số nguyên dương.' });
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
              username: user.username || null,
              displayName: user.displayName,
              avatar: user.avatar || '♠',
              stack: buyIn,
              bet: 0,
              committed: 0,
              inHand: false,
              folded: false,
              allIn: false,
              sittingOut: false,
              disconnected: false,
              afk: false,
              afkStrikes: 0,
              timedOutThisHand: false,
              leaveAfterHand: false,
              lastAction: null,
              revealed: false,
              handName: null,
              bestCards: [],
              holeCards: [],
              actedThisRound: false,
            };

            const newBalance = Number(user.balance) - buyIn;
            await client.dbUpdate(`sf_users/${user.id}`, { balance: newBalance });
            appendChatEntry(room, {
              type: 'system',
              text: `${user.displayName} đã ngồi ghế #${seatIdx + 1} (${buyIn.toLocaleString('vi-VN')} chip).`,
            });
            await client.dbUpdate(`sf_rooms/${roomId}`, { seats, chat: room.chat, chatSeq: room.chatSeq });
            writePresence(roomId, user.id);
            emitLocal('account:update', sanitizeUser({ ...user, balance: newBalance }));
            reply({ ok: true, seatIndex: seatIdx });
            return;
          }

          if (event === 'room:stand' || event === 'room:leave') {
            const roomId = Number((payload && payload.roomId) || activeRoomId);
            let pending = false;
            if (roomId) {
              if (event === 'room:leave') {
                // Rời hẳn phòng: ngừng theo dõi + xóa presence trước khi dọn phòng
                leavingRoomFlag = true;
                if (activeRoomId === roomId) unsubscribeRoom();
                await removePresence(roomId, user.id);
              }
              const room = await client.dbGet(`sf_rooms/${roomId}`);
              if (room) {
                const maxSeats = room.maxSeats || ROOM_DEFAULTS.maxSeats;
                let seats = normalizeSeats(room.seats, maxSeats);
                const idx = seats.findIndex((p) => p && p.userId === user.id);
                let finished = null;
                let instantRefund = false;
                if (idx >= 0) {
                  const p = seats[idx];
                  if (room.hand && p.inHand && !p.folded) {
                    // Đang trong ván: ép úp NGAY, ghế được gỡ + hoàn chip khi ván kết thúc
                    p.leaveAfterHand = true;
                    if (event === 'room:leave') p.disconnected = true;
                    room.seats = seats;
                    finished = forceFoldPlayer(room, idx) || null;
                    seats = normalizeSeats(room.seats, maxSeats);
                    const still = seats[idx];
                    if (still && still.leaveAfterHand && room.hand) {
                      pending = true;
                      appendChatEntry(room, {
                        type: 'system',
                        text: `${user.displayName} đã úp bài và sẽ rời bàn khi ván kết thúc.`,
                      });
                    }
                    if (finished) recordHandHistory(client, roomId, finished);
                  } else {
                    // Ngoài ván: thu hồi ghế + hoàn chip ngay
                    const refund = Math.floor(Number(p.stack) || 0);
                    seats[idx] = null;
                    // Gán lại vào room.seats để không bị mất khi chuẩn hóa ở dưới
                    room.seats = seats;
                    if (refund > 0) {
                      const newBalance = (Number(user.balance) || 0) + refund;
                      await client.dbUpdate(`sf_users/${user.id}`, { balance: newBalance });
                      emitLocal('account:update', sanitizeUser({ ...user, balance: newBalance }));
                      instantRefund = true;
                    }
                    appendChatEntry(room, { type: 'system', text: `${user.displayName} đã rời bàn.` });
                  }
                }
                seats = normalizeSeats(room.seats, maxSeats);
                room.seats = seats;
                await client.dbSet(`sf_rooms/${roomId}`, room);
                // Hoàn tất: trả refunds + xóa phòng nếu rỗng (không ghế, không người theo dõi)
                await settleRoom(client, roomId, room);
                if (pending) {
                  const fresh = await client.dbGet(`sf_users/${user.id}`);
                  if (fresh) emitLocal('account:update', sanitizeUser(fresh));
                }
                void instantRefund;
              }
            }
            if (event === 'room:leave') {
              leavingRoomFlag = false;
              if (activeRoomId === roomId) unsubscribeRoom();
            }
            reply({ ok: true, pending });
            return;
          }

          if (event === 'game:action') {
            const roomId = Number(payload && payload.roomId);
            const room = await client.dbGet(`sf_rooms/${roomId}`);
            if (!room) return reply({ ok: false, error: 'Không tìm thấy phòng.' });
            const seats = normalizeSeats(room.seats, room.maxSeats);
            const seatIdx = seats.findIndex((p) => p && p.userId === user.id);
            if (seatIdx < 0) return reply({ ok: false, error: 'Bạn chưa ngồi trên bàn.' });
            // Hành động thủ công → người chơi không còn bị coi là AFK
            const me = seats[seatIdx];
            if (me) {
              me.afk = false;
              me.afkStrikes = 0;
              me.timedOutThisHand = false;
              me.disconnected = false;
              room.seats = seats;
            }
            const res = applyAction(room, seatIdx, payload.action, payload.amount);
            if (res.error) return reply({ ok: false, error: res.error });
            await client.dbSet(`sf_rooms/${roomId}`, room);
            if (res.finished) recordHandHistory(client, roomId, res.finished);
            await settleRoom(client, roomId, room);
            reply({ ok: true });
            return;
          }

          if (event === 'chat:send') {
            const roomId = Number(payload && payload.roomId);
            const text = String((payload && payload.text) || '').trim().slice(0, 240);
            if (!text) return reply({ ok: false, error: 'Tin nhắn trống.' });
            const room = await client.dbGet(`sf_rooms/${roomId}`);
            if (!room) return reply({ ok: false, error: 'Không tìm thấy phòng.' });
            // Tin nhắn sẽ được phát tới mọi client qua watch RTDB (tránh trùng lặp với emitLocal)
            appendChatEntry(room, {
              type: 'user',
              userId: user.id,
              displayName: user.displayName,
              avatar: user.avatar || '♠',
              text,
            });
            await client.dbUpdate(`sf_rooms/${roomId}`, { chat: room.chat, chatSeq: room.chatSeq });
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
