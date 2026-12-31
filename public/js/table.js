/**
 * PokerTable — hiển thị & tương tác bàn chơi Texas Hold'em.
 * - Vẽ bàn oval, ghế, bài, pot, kết quả ván từ state do server gửi (room:state).
 * - Thanh hành động: Úp / Xem / Theo / Tố (slider + 1/2 Pot, Pot, Max) / Tất tay.
 * - Side panel: chat + emoji nhanh và lịch sử ván.
 * Toàn bộ dữ liệu bài tẩy của đối thủ do server ẩn; client chỉ hiển thị những gì nhận được.
 */
(function () {
  'use strict';

  const esc = (v) => UI.esc(v);
  const fmt = (v) => UI.formatChips(v);
  const icon = (n, s) => UI.icon(n, s);

  const P = {
    state: null,
    chat: [],
    sideTab: 'chat',
    history: [],
    historyLoading: false,
    animKey: '',
    // Chống nháy bài / re-render DOM: nhớ phòng đã dựng khung + chữ ký từng phần để chỉ patch khi thực sự đổi
    stageRoomId: null,
    headerSig: '',
    boardSig: '',
    metaSig: '',
    resultSig: '',
    ownSig: '',
    actionSig: '',
    sideSig: '',
    raiseValue: null,
    locked: false,
    clockOffset: 0,
    lastResultNumber: null,
    tickTimer: null,
    historyRequestedFor: null,
    // Hiệu ứng căng thẳng & chat bubble
    audioCtx: null,
    lastTickKey: '',
    lastStreetKey: '',
    lastFxKey: '',
    streetFlashTimer: null,
    bubbleTimers: new Map(),
    unread: 0,
  };

  // ---------------------------------------------------------------------------
  // Tiện ích nâng cao: âm thanh (Web Audio), bong bóng chat, trạng thái side panel
  // ---------------------------------------------------------------------------

  function ensureAudio() {
    if (P.audioCtx) return P.audioCtx;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    try {
      P.audioCtx = new Ctx();
    } catch (_) {
      P.audioCtx = null;
    }
    return P.audioCtx;
  }

  /** Phát một nốt ngắn bằng Web Audio (không dùng file âm thanh, không vi phạm CSP). */
  function playTone(freq, duration, volume, delay) {
    const ctx = P.audioCtx;
    if (!ctx) return;
    try {
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      const t0 = ctx.currentTime + (delay || 0);
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, t0);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, volume), t0 + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + duration + 0.03);
    } catch (_) {
      // bỏ qua lỗi thiết bị âm thanh
    }
  }

  /** Tiếng tích tắc khi đồng hồ < 5 giây: cao dần và to dần khi gần hết giờ. */
  function playTickSound(remainSec) {
    const urgency = Math.max(0, 5 - Math.min(5, remainSec));
    const freq = 760 + urgency * 150;
    const vol = 0.045 + urgency * 0.012;
    playTone(freq, 0.085, vol, 0);
  }

  function playFxSound(kind) {
    if (!P.audioCtx) return;
    if (kind === 'allin') {
      playTone(220, 0.22, 0.08, 0);
      playTone(330, 0.26, 0.07, 0.1);
    } else if (kind === 'showdown') {
      playTone(523.25, 0.16, 0.06, 0);
      playTone(659.25, 0.18, 0.06, 0.1);
      playTone(783.99, 0.24, 0.07, 0.2);
    }
  }

  function isMobileOverlay() {
    return window.matchMedia('(max-width: 920px)').matches;
  }

  /** Side panel (chat + lịch sử) có đang hiển thị không. */
  function isSideVisible() {
    const view = document.getElementById('table-view');
    if (!view) return false;
    return isMobileOverlay() ? view.classList.contains('side-open') : !view.classList.contains('side-collapsed');
  }

  function isChatVisible() {
    return isSideVisible() && P.sideTab === 'chat';
  }

  function updateUnreadBadge() {
    const btn = document.querySelector('#table-header .side-toggle');
    if (!btn) return;
    let badge = btn.querySelector('.side-unread');
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'side-unread hidden';
      btn.appendChild(badge);
    }
    badge.textContent = P.unread > 9 ? '9+' : String(P.unread);
    badge.classList.toggle('hidden', P.unread <= 0);
    btn.classList.toggle('has-unread', P.unread > 0);
    btn.setAttribute('aria-expanded', String(isSideVisible()));
    btn.setAttribute('aria-label', P.unread > 0 ? `Chat và lịch sử (${P.unread} tin chưa đọc)` : 'Chat và lịch sử');
  }

  function bubbleLayer() {
    const view = document.getElementById('table-view');
    if (!view) return null;
    let layer = document.getElementById('chat-bubbles');
    if (!layer) {
      layer = document.createElement('div');
      layer.id = 'chat-bubbles';
      layer.className = 'chat-bubbles';
      layer.setAttribute('aria-hidden', 'true');
      view.appendChild(layer);
    }
    return layer;
  }

  function clearBubbles() {
    for (const entry of P.bubbleTimers.values()) {
      if (!entry) continue;
      clearTimeout(entry.hide);
      clearTimeout(entry.remove);
    }
    P.bubbleTimers.clear();
    const layer = document.getElementById('chat-bubbles');
    if (layer) layer.innerHTML = '';
  }

  /** Hiện bong bóng thoại nhỏ cạnh/trên avatar người gửi (tự ẩn sau ~4.5 giây). */
  function showBubble(msg) {
    const s = P.state;
    if (!s || !msg || msg.type !== 'user' || !msg.userId) return;
    const seatIdx = s.seats.findIndex((p) => p && String(p.userId) === String(msg.userId));
    if (seatIdx < 0) return;
    const view = document.getElementById('table-view');
    const layer = bubbleLayer();
    const seatEl = document.querySelector(`#table-stage .seat[data-seat="${seatIdx}"]`);
    if (!view || !layer || !seatEl) return;

    const key = String(msg.userId);
    const prev = P.bubbleTimers.get(key);
    if (prev) {
      clearTimeout(prev.hide);
      clearTimeout(prev.remove);
      P.bubbleTimers.delete(key);
    }
    layer.querySelectorAll(`.chat-bubble[data-user="${CSS.escape(key)}"]`).forEach((el) => el.remove());

    const viewRect = view.getBoundingClientRect();
    const seatRect = seatEl.getBoundingClientRect();
    const below = seatRect.top - viewRect.top < viewRect.height * 0.42;
    const bubble = document.createElement('div');
    bubble.className = `chat-bubble ${below ? 'is-below' : 'is-above'}`;
    bubble.dataset.user = key;
    bubble.textContent = String(msg.text || '').slice(0, 240);
    const centerX = seatRect.left - viewRect.left + seatRect.width / 2;
    const clampedX = Math.max(72, Math.min(viewRect.width - 72, centerX));
    bubble.style.left = `${clampedX.toFixed(1)}px`;
    bubble.style.top = `${(below ? seatRect.bottom - viewRect.top + 6 : seatRect.top - viewRect.top - 6).toFixed(1)}px`;
    layer.appendChild(bubble);

    // Lưu cả 2 timer trong 1 object (setTimeout trong trình duyệt trả về number, không gắn thuộc tính được)
    const entry = { hide: null, remove: null };
    entry.hide = setTimeout(() => {
      bubble.classList.add('is-leaving');
      entry.remove = setTimeout(() => {
        bubble.remove();
        const cur = P.bubbleTimers.get(key);
        if (cur === entry) P.bubbleTimers.delete(key);
      }, 280);
    }, 4500);
    P.bubbleTimers.set(key, entry);
  }

  const STREET_LABELS = {
    preflop: 'Pre-Flop',
    flop: 'Flop',
    turn: 'Turn',
    river: 'River',
    showdown: 'Showdown',
  };

  // ---------------------------------------------------------------------------
  // Tiện ích
  // ---------------------------------------------------------------------------

  function mySeat() {
    const s = P.state;
    if (!s || s.me.seatIndex === null || s.me.seatIndex === undefined) return null;
    return s.seats[s.me.seatIndex] || null;
  }

  function seatPositions(maxSeats, anchorSeat) {
    const RX = 36;
    const RY = window.innerHeight < 560 ? 34 : 36;
    const list = [];
    for (let pos = 0; pos < maxSeats; pos += 1) {
      const seatIndex = (anchorSeat + pos) % maxSeats;
      const angle = ((90 + (360 * pos) / maxSeats) * Math.PI) / 180;
      const x = 50 + RX * Math.cos(angle);
      const y = 50 + RY * Math.sin(angle);
      list.push({ seatIndex, x, y, top: y < 45 });
    }
    return list;
  }

  function actionLabel(p) {
    switch (p.lastAction) {
      case 'fold': return 'Úp';
      case 'check': return 'Xem';
      case 'call': return `Theo ${fmt(p.bet)}`;
      case 'call_allin': return 'Theo tất tay';
      case 'bet': return `Cược ${fmt(p.bet)}`;
      case 'raise': return `Tố ${fmt(p.bet)}`;
      case 'allin': return 'Tất tay';
      default: return '';
    }
  }

  function boardHtml(board, winningSet, animate) {
    const slots = [];
    for (let i = 0; i < 5; i += 1) {
      const card = board[i];
      if (card) {
        slots.push(
          Cards.cardHtml(card, {
            size: 'board',
            highlight: winningSet.has(card),
            extraClass: animate ? 'board-card deal-in' : 'board-card',
          }).replace('<div class="playing-card', `<div data-card-id="board-${i}-${card}" class="playing-card`)
        );
      } else {
        slots.push('<div class="playing-card card-board card-empty" aria-hidden="true"></div>');
      }
    }
    return slots.join('');
  }

  // ---------------------------------------------------------------------------
  // Mở / cập nhật bàn
  // ---------------------------------------------------------------------------

  function open(state, chat) {
    P.state = state;
    P.chat = Array.isArray(chat) ? chat.slice() : [];
    P.sideTab = 'chat';
    P.history = [];
    P.historyLoading = false;
    P.animKey = '';
    P.stageRoomId = null;
    P.headerSig = '';
    P.boardSig = '';
    P.metaSig = '';
    P.resultSig = '';
    P.ownSig = '';
    P.actionSig = '';
    P.sideSig = '';
    P.raiseValue = null;
    P.locked = false;
    P.clockOffset = (state.serverTime || Date.now()) - Date.now();
    P.lastResultNumber = state.lastResult ? state.lastResult.handNumber : null;
    P.historyRequestedFor = null;
    P.unread = 0;
    P.lastTickKey = '';
    P.lastStreetKey = '';
    P.lastFxKey = '';
    if (P.streetFlashTimer) {
      clearTimeout(P.streetFlashTimer);
      P.streetFlashTimer = null;
    }
    clearBubbles();

    // Mặc định: desktop mở side panel; mobile (kể cả mobile landscape) thu gọn để không che bàn
    const view = document.getElementById('table-view');
    if (view) view.classList.remove('side-open', 'side-collapsed');

    renderHeader();
    renderStage(true);
    renderActionBar(true);
    renderSide(true);
    updateUnreadBadge();
    startTick();
  }

  function close() {
    stopTick();
    clearBubbles();
    if (P.streetFlashTimer) {
      clearTimeout(P.streetFlashTimer);
      P.streetFlashTimer = null;
    }
    P.state = null;
    P.chat = [];
    P.history = [];
    P.unread = 0;
  }

  function update(state) {
    if (!state) return;
    P.state = state;
    P.locked = false;
    P.clockOffset = (state.serverTime || Date.now()) - Date.now();
    renderHeader();
    renderStage(false);
    renderActionBar(false);
    renderSide(false);

    // Ván vừa kết thúc → tải lại lịch sử ván của phòng
    if (state.lastResult && state.lastResult.handNumber !== P.lastResultNumber) {
      P.lastResultNumber = state.lastResult.handNumber;
      App.loadHandHistory();
    } else if (state.hand) {
      P.lastResultNumber = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Header bàn
  // ---------------------------------------------------------------------------

  function renderHeader() {
    const s = P.state;
    const header = document.getElementById('table-header');
    if (!s || !header) return;
    const fourColor = document.body.classList.contains('four-color');
    // Chỉ dựng lại HTML header khi đổi phòng / thông tin phòng; các tick state chỉ cập nhật số dư & nút
    const sig = `${s.id}|${s.name}|${s.smallBlind}|${s.bigBlind}|${s.isPrivate}`;
    if (P.headerSig !== sig || !header.querySelector('.th-room')) {
      P.headerSig = sig;
      header.innerHTML = `
        <button type="button" class="icon-btn" data-action="leave-table" title="Rời bàn" aria-label="Rời bàn">${icon('arrowLeft', 18)}</button>
        <div class="th-room">
          <strong title="${esc(s.name)}">${esc(s.name)}</strong>
          <span>Blinds ${fmt(s.smallBlind)}/${fmt(s.bigBlind)} · ${s.isPrivate ? 'Riêng tư' : 'Công khai'} · Mã #${s.id}</span>
        </div>
        <div class="th-spacer"></div>
        <span class="rtdb-pill js-rtdb-pill hidden" role="status"></span>
        <button type="button" class="icon-btn" data-action="copy-room" title="Sao chép mã phòng" aria-label="Sao chép mã phòng">${icon('copy', 16)}</button>
        <div class="th-balance" title="Số dư chip khả dụng của bạn"><span class="chip-icon">₵</span><small>Số dư</small><span data-balance>${fmt(s.me.balance)}</span></div>
        <button type="button" class="icon-btn ${fourColor ? 'is-active' : ''}" data-action="toggle-fourcolor" title="Bật/tắt bộ bài 4 màu" aria-label="Bộ bài 4 màu">${icon('settings', 17)}</button>
        <button type="button" class="icon-btn side-toggle" data-action="toggle-side" title="Ẩn/hiện chat &amp; lịch sử" aria-label="Chat và lịch sử" aria-expanded="true">${icon('chat', 17)}<span class="side-unread hidden"></span></button>
      `;
    } else {
      const balanceEl = header.querySelector('[data-balance]');
      if (balanceEl) balanceEl.textContent = fmt(s.me.balance);
      const fourBtn = header.querySelector('[data-action="toggle-fourcolor"]');
      if (fourBtn) fourBtn.classList.toggle('is-active', fourColor);
    }
    updateUnreadBadge();
    if (window.App && typeof window.App.refreshRtdbPill === 'function') window.App.refreshRtdbPill();
  }

  // ---------------------------------------------------------------------------
  // Sân khấu: bàn, ghế, bài, pot, kết quả
  // ---------------------------------------------------------------------------

  /** Khung bàn dựng 1 lần cho mỗi phòng — sau đó chỉ patch từng phần theo chữ ký, không ghi đè innerHTML toàn bộ. */
  function stageSkeletonHtml() {
    return `
      <div class="table-arena">
        <div class="table-fx" aria-hidden="true"><div class="fx-vignette"></div></div>
        <div class="poker-table" aria-hidden="true">
          <div class="table-rail"></div>
          <div class="table-felt">
            <div class="felt-line"></div>
            <div class="felt-mark">POKER ARENA</div>
          </div>
        </div>
        <div class="table-center">
          <div class="table-pot"><span class="chip-icon">₵</span>Pot <strong data-pot></strong></div>
          <div class="allin-banner hidden" aria-hidden="true">ALL-IN</div>
          <div class="board-row" data-board aria-label="Bài chung"></div>
          <div class="table-meta" data-meta></div>
          <div class="table-slot" data-result></div>
        </div>
        <div class="table-slot" data-seats></div>
        <div class="table-slot" data-own></div>
      </div>`;
  }

  function renderStage(force) {
    const s = P.state;
    const stage = document.getElementById('table-stage');
    if (!s || !stage) return;

    let arena = stage.querySelector('.table-arena');
    // Chỉ dựng lại khung khi mở bàn mới (force) hoặc đổi phòng; các lần sync sau giữ nguyên DOM
    if (force || P.stageRoomId !== s.id || !arena) {
      stage.innerHTML = stageSkeletonHtml();
      arena = stage.querySelector('.table-arena');
      P.stageRoomId = s.id;
      P.boardSig = '';
      P.metaSig = '';
      P.resultSig = '';
      P.ownSig = '';
      P.animKey = '';
      P.lastStreetKey = '';
      P.lastFxKey = '';
    }

    const hand = s.hand;
    const res = s.lastResult;
    const anchor = s.me.seatIndex !== null && s.me.seatIndex !== undefined ? s.me.seatIndex : 0;
    const positions = seatPositions(s.maxSeats, anchor);

    const board = hand ? hand.board : res ? res.board : [];
    // Animation chia/lật chỉ chạy 1 lần khi đổi ván (số ván) hoặc số lá bài chung thực sự đổi
    const boardKey = `${s.id}:${hand ? hand.handNumber : res ? res.handNumber : 'none'}:${board.length}`;
    const animateBoard = boardKey !== P.animKey;
    P.animKey = boardKey;

    // Lá bài thắng (highlight ở showdown)
    const winningSet = new Set();
    if (!hand && res) {
      for (const w of res.winners) for (const c of w.bestCards || []) winningSet.add(c);
    }

    const potValue = hand ? hand.pot : res ? res.totalPot : 0;
    const handNumber = hand ? hand.handNumber : res ? res.handNumber : null;
    const isShowdown = Boolean(!hand && res && res.street === 'showdown');
    // ALL-IN chỉ dựa trên state ván HIỆN TẠI do server xác nhận (không giữ cờ local từ ván trước)
    const allInSeats = hand ? s.seats.filter((p) => p && p.inHand && p.allIn && !p.folded) : [];
    const bigPot = Number(potValue) >= Number(s.bigBlind || 20) * 20;

    // Hiệu ứng căng thẳng: toggle class trực tiếp trên arena (không dựng lại DOM)
    arena.classList.toggle('fx-showdown', isShowdown);
    arena.classList.toggle('fx-allin', allInSeats.length > 0);
    arena.classList.toggle('fx-bigpot', bigPot || allInSeats.length > 0 || isShowdown);
    if (!hand) arena.classList.remove('fx-street', 'fx-turn', 'fx-river');

    const potEl = arena.querySelector('[data-pot]');
    const potText = fmt(potValue);
    if (potEl && potEl.textContent !== potText) potEl.textContent = potText;
    const allInBanner = arena.querySelector('.allin-banner');
    if (allInBanner) allInBanner.classList.toggle('hidden', allInSeats.length === 0);

    // Kết quả ván (banner giữa bàn) — chỉ vẽ lại khi đổi người thắng / số chip
    let resultHtml = '';
    if (!hand && res && res.winners && res.winners.length) {
      resultHtml = `<div class="result-banner ${isShowdown ? 'is-showdown' : 'is-fold'}">${res.winners
        .map(
          (w) => `<div class="result-line">${icon('trophy', 13)}<strong>${esc(w.displayName)}</strong> thắng
            <span class="amount">${fmt(w.amount ?? w.amountWon ?? 0)}</span>
            ${w.handName ? `<span class="hand-name">· ${esc(w.handName)}</span>` : ''}</div>`
        )
        .join('')}</div>`;
    }
    if (resultHtml !== P.resultSig) {
      P.resultSig = resultHtml;
      const resultEl = arena.querySelector('[data-result]');
      if (resultEl) resultEl.innerHTML = resultHtml;
    }

    let metaText;
    if (hand) {
      metaText = `Ván #${hand.handNumber}<span class="dot"></span>${STREET_LABELS[hand.street] || hand.street}`;
    } else if (res) {
      metaText = `Ván #${res.handNumber} kết thúc<span class="dot"></span>${res.street === 'showdown' ? 'Showdown' : 'Thắng do đối thủ úp bài'}`;
    } else {
      metaText = 'Chưa có ván nào — mời người chơi khác vào bàn';
    }
    const metaHtml = `${metaText}<span class="dot"></span>Blinds ${fmt(s.smallBlind)}/${fmt(s.bigBlind)}`;
    if (metaHtml !== P.metaSig) {
      P.metaSig = metaHtml;
      const metaEl = arena.querySelector('[data-meta]');
      if (metaEl) metaEl.innerHTML = metaHtml;
    }

    // Bài chung: bỏ qua hoàn toàn nếu danh sách lá + highlight + trạng thái animation không đổi
    // (nhờ vậy tick đồng hồ hay sync state không làm lá bài nháy / chạy lại deal-in)
    const winningKey = [...winningSet].sort().join(',');
    const boardSig = `${board.join(',')}|${winningKey}|${animateBoard ? 'a' : 's'}`;
    if (boardSig !== P.boardSig) {
      P.boardSig = boardSig;
      const boardEl = arena.querySelector('[data-board]');
      if (boardEl) boardEl.innerHTML = boardHtml(board, winningSet, animateBoard);
    }

    // Ghế: patch từng ghế theo data-seat, so sánh chữ ký từng phần (body / bài / cược / tên tay bài)
    const seatsLayer = arena.querySelector('[data-seats]');
    if (seatsLayer) {
      const existing = new Map();
      seatsLayer.querySelectorAll('.seat[data-seat]').forEach((el) => existing.set(Number(el.dataset.seat), el));
      const seen = new Set();
      for (const pos of positions) {
        const p = s.seats[pos.seatIndex];
        const sideClass = pos.top ? 'seat--top' : 'seat--bottom';
        let el = existing.get(pos.seatIndex);
        const kind = p ? 'player' : 'empty';
        if (el && el.dataset.kind !== kind) {
          el.remove();
          el = null;
        }
        if (!p) {
          const html = `<button type="button" class="seat seat--empty ${sideClass}" style="left:${pos.x.toFixed(2)}%;top:${pos.y.toFixed(2)}%" data-action="sit-seat" data-seat="${pos.seatIndex}" data-kind="empty" title="Ngồi vào ghế ${pos.seatIndex + 1}">
            <span class="empty-plus">+</span><span>Ngồi</span></button>`;
          if (!el) {
            seatsLayer.insertAdjacentHTML('beforeend', html);
            el = seatsLayer.querySelector(`.seat[data-seat="${pos.seatIndex}"]`);
          } else if (el._pokerHtml !== html) {
            el.outerHTML = html;
            el = seatsLayer.querySelector(`.seat[data-seat="${pos.seatIndex}"]`);
          }
          if (el) {
            el._pokerHtml = html;
            seen.add(pos.seatIndex);
          }
          continue;
        }
        if (!el) {
          seatsLayer.insertAdjacentHTML(
            'beforeend',
            `<div class="seat ${sideClass}" style="left:${pos.x.toFixed(2)}%;top:${pos.y.toFixed(2)}%" data-seat="${p.seatIndex}" data-kind="player">
              <div class="seat-body" data-part="body"></div>
              <div class="seat-cards hidden" data-part="cards"></div>
              <div class="seat-bet hidden" data-part="bet"></div>
              <div class="seat-handname hidden" data-part="handname"></div>
            </div>`
          );
          el = seatsLayer.querySelector(`.seat[data-seat="${pos.seatIndex}"]`);
        }
        if (el) {
          patchSeat(el, p, pos, sideClass, s, hand, res, winningSet);
          seen.add(pos.seatIndex);
        }
      }
      existing.forEach((el, idx) => {
        if (!seen.has(idx)) el.remove();
      });
    }

    // Bài của người xem (own dock): chỉ vẽ lại khi nội dung đổi
    const ownHtml = ownDockHtml(s, hand, res);
    if (ownHtml !== P.ownSig) {
      P.ownSig = ownHtml;
      const ownEl = arena.querySelector('[data-own]');
      if (ownEl) ownEl.innerHTML = ownHtml;
    }

    // Hiệu ứng Turn / River: viền sáng + rung nhẹ khi mở lá mới
    const streetKey = hand ? `${s.id}:${hand.handNumber}:${hand.street}` : '';
    if (streetKey !== P.lastStreetKey) {
      const prevKey = P.lastStreetKey;
      P.lastStreetKey = streetKey;
      if (hand && prevKey && (hand.street === 'turn' || hand.street === 'river')) {
        arena.classList.add('fx-street', `fx-${hand.street}`);
        if (P.streetFlashTimer) clearTimeout(P.streetFlashTimer);
        P.streetFlashTimer = setTimeout(() => {
          P.streetFlashTimer = null;
          const cur = stage.querySelector('.table-arena');
          if (cur) cur.classList.remove('fx-street', 'fx-turn', 'fx-river');
        }, 1400);
      }
    }

    // Âm thanh nhẹ khi all-in / showdown mới xuất hiện (chỉ phát sau khi người dùng đã tương tác)
    const fxKey = `${s.id}:${handNumber || 0}:${isShowdown ? 'sd' : 'h'}:${allInSeats.length > 0 ? 'a' : 'n'}`;
    if (fxKey !== P.lastFxKey) {
      const prevFx = P.lastFxKey;
      P.lastFxKey = fxKey;
      if (isShowdown && !prevFx.endsWith(':sd:n') && !prevFx.includes(':sd:')) playFxSound('showdown');
      else if (allInSeats.length) playFxSound('allin');
    }

    updateTurnRing();
  }

  /** Nội dung phần thân ghế (avatar 1:1, tên, chip, huy hiệu vị trí, nhãn trạng thái). */
  function seatBodyHtml(p, hand, isMe, isTurn, folded) {
    // Huy hiệu vị trí Dealer / SB / BB
    let posBadges = '';
    if (hand) {
      if (hand.dealerSeat === p.seatIndex) posBadges += '<span class="pos-badge pos-d" title="Dealer (nút chia bài)">D</span>';
      if (hand.sbSeat === p.seatIndex) posBadges += '<span class="pos-badge pos-sb" title="Small Blind">SB</span>';
      if (hand.bbSeat === p.seatIndex) posBadges += '<span class="pos-badge pos-bb" title="Big Blind">BB</span>';
    }

    const activeHand = Boolean(hand);
    const states = [];
    // Nhãn AFK khi người chơi đã hết giờ (không phản hồi) trong ván
    if (p.afk) states.push('<span class="state-chip afk" title="Không phản hồi khi hết giờ">AFK</span>');
    if (activeHand) {
      // Badge Tất tay / Đã úp chỉ hiển thị khi state ván hiện tại xác nhận (không dùng cờ cũ)
      if (p.allIn) states.push('<span class="state-chip allin">Tất tay</span>');
      else if (folded) states.push('<span class="state-chip folded">Đã úp</span>');
      if (p.disconnected) states.push('<span class="state-chip offline">Mất kết nối</span>');
      else if (p.leaveAfterHand) states.push('<span class="state-chip leaving">Rời sau ván</span>');
      else if (p.sittingOut) states.push('<span class="state-chip sitout">Chờ ván</span>');
      if (isTurn) states.push('<span class="state-chip last seat-timer">--</span>');
      else if (p.lastAction && !p.allIn) {
        const label = actionLabel(p);
        if (label) states.push(`<span class="state-chip last">${esc(label)}</span>`);
      }
    } else {
      if (p.disconnected) states.push('<span class="state-chip offline">Mất kết nối</span>');
      else if (p.sittingOut) states.push('<span class="state-chip sitout">Chờ ván</span>');
      if (p.leaveAfterHand) states.push('<span class="state-chip leaving">Rời sau ván</span>');
    }

    return `<div class="seat-avatar-wrap"><div class="seat-avatar">${UI.avatarHtml(p.avatar || '♠')}</div></div>
      <div class="seat-meta">
        <div class="seat-name" title="${esc(p.displayName)}">${esc(p.displayName)}${isMe ? '<span class="you-tag">Bạn</span>' : ''}</div>
        <div class="seat-stack"><span class="chip-icon">₵</span>${UI.compactChips(p.stack)}</div>
        <div class="seat-status">${posBadges}${states.join('')}</div>
      </div>`;
  }

  /** Bài trên ghế: chỉ hiện bài đã lật / của chính mình (bài của mình hiển thị ở own dock). */
  function seatCardsInfo(p, hand, rp, folded, winner, isMe) {
    const activeHand = Boolean(hand);
    if (isMe) return { visible: false, className: 'seat-cards', html: '' };
    const revealedCards = Array.isArray(p.holeCards) && p.holeCards.length === 2;
    if (revealedCards) {
      const bestSet = new Set((p.bestCards && p.bestCards.length ? p.bestCards : rp ? rp.bestCards : []) || []);
      const reveal = !hand ? ' is-reveal' : '';
      const html = p.holeCards
        .map((c, ci) =>
          Cards.cardHtml(c, { size: 'mini', highlight: (!hand && bestSet.has(c)) || (!hand && winner) }).replace(
            '<div class="playing-card',
            `<div data-card-id="seat-${p.seatIndex}-${ci}-${c}" style="--ci:${ci}" class="playing-card`
          )
        )
        .join('');
      return { visible: true, className: `seat-cards is-revealed${reveal}`, html };
    }
    if (activeHand && p.hasCards && !folded) {
      const back = (idx) =>
        Cards.cardHtml('', { size: 'mini', faceDown: true }).replace(
          '<div class="playing-card',
          `<div data-card-id="seat-${p.seatIndex}-back-${idx}" class="playing-card`
        );
      return { visible: true, className: 'seat-cards', html: `${back(0)}${back(1)}` };
    }
    return { visible: false, className: 'seat-cards', html: '' };
  }

  /**
   * Patch 1 ghế đã tồn tại: chỉ ghi lại phần nào có chữ ký thay đổi.
   * Nhờ vậy đồng hồ đếm ngược / sync state không tạo lại lá bài hay chạy lại animation.
   */
  function patchSeat(el, p, pos, sideClass, s, hand, res, winningSet) {
    const isTurn = Boolean(hand && hand.currentTurnSeat === p.seatIndex);
    const isMe = Boolean(p.isViewer);
    const activeHand = Boolean(hand);
    const rp = !hand && res ? (res.players || []).find((x) => x.seat === p.seatIndex) : null;
    const folded = activeHand ? Boolean(p.folded) : Boolean(rp && rp.folded);
    const winner = Boolean(!hand && res && (res.winners || []).some((w) => w.seat === p.seatIndex));

    const classes = ['seat', sideClass];
    if (isTurn) classes.push('is-turn');
    if (isMe) classes.push('is-me');
    if (folded) classes.push('is-folded');
    if (winner) classes.push('is-winner');
    if (p.disconnected) classes.push('is-disconnected');
    // Class is-allin chỉ khi ván hiện tại xác nhận người chơi all-in
    if (activeHand && p.allIn && !p.folded) classes.push('is-allin');
    if (el.className !== classes.join(' ')) el.className = classes.join(' ');
    el.style.left = `${pos.x.toFixed(2)}%`;
    el.style.top = `${pos.y.toFixed(2)}%`;

    const bodyEl = el.querySelector('[data-part="body"]');
    const bodyHtml = seatBodyHtml(p, hand, isMe, isTurn, folded);
    if (bodyEl && bodyEl._pokerHtml !== bodyHtml) {
      bodyEl._pokerHtml = bodyHtml;
      bodyEl.innerHTML = bodyHtml;
    }

    const cardsEl = el.querySelector('[data-part="cards"]');
    if (cardsEl) {
      const info = seatCardsInfo(p, hand, rp, folded, winner, isMe);
      const cardsClass = `${info.className}${info.visible ? '' : ' hidden'}`;
      if (cardsEl.className !== cardsClass) cardsEl.className = cardsClass;
      if (cardsEl._pokerHtml !== info.html) {
        cardsEl._pokerHtml = info.html;
        cardsEl.innerHTML = info.html;
      }
    }

    const betEl = el.querySelector('[data-part="bet"]');
    if (betEl) {
      const betHtml = activeHand && p.bet > 0 ? `<span class="chip-icon">₵</span>${fmt(p.bet)}` : '';
      const betClass = `seat-bet${betHtml ? '' : ' hidden'}`;
      if (betEl.className !== betClass) betEl.className = betClass;
      if (betEl._pokerHtml !== betHtml) {
        betEl._pokerHtml = betHtml;
        betEl.innerHTML = betHtml;
      }
    }

    const handNameEl = el.querySelector('[data-part="handname"]');
    if (handNameEl) {
      const handNameText = !hand && p.revealed && (p.handName || (rp && rp.handName)) ? p.handName || rp.handName : '';
      const handNameHtml = handNameText ? esc(handNameText) : '';
      const handNameClass = `seat-handname${handNameHtml ? '' : ' hidden'}`;
      if (handNameEl.className !== handNameClass) handNameEl.className = handNameClass;
      if (handNameEl._pokerHtml !== handNameHtml) {
        handNameEl._pokerHtml = handNameHtml;
        handNameEl.innerHTML = handNameHtml;
      }
    }
  }

  function ownDockHtml(s, hand, res) {
    const seat = mySeat();
    if (!seat) return '';
    const cards = s.me.holeCards || [];
    const rp = !hand && res ? (res.players || []).find((x) => x.seat === seat.seatIndex) : null;
    const best = (seat.bestCards && seat.bestCards.length ? seat.bestCards : rp ? rp.bestCards : []) || [];
    const bestSet = new Set(best);

    let stateText = '';
    if (hand) {
      if (seat.folded) stateText = 'Bạn đã úp bài trong ván này';
      else if (seat.allIn) stateText = 'Bạn đã tất tay — chờ kết quả';
      else if (s.me.isTurn) stateText = 'Đến lượt bạn hành động';
      else if (seat.sittingOut) stateText = 'Bạn đang chờ ván sau';
    } else if (seat.leaveAfterHand) {
      stateText = 'Bạn sẽ rời bàn sau ván';
    } else if (seat.sittingOut) {
      stateText = 'Bạn đang chờ ván sau';
    } else if (!hand) {
      stateText = 'Đang chờ ván mới...';
    }

    const cardsHtml = cards.length
      ? `<div class="own-cards">${cards
          .map((c, i) =>
            Cards.cardHtml(c, { size: 'dock', highlight: bestSet.has(c) }).replace(
              '<div class="playing-card',
              `<div data-card-id="own-${i}-${c}" class="playing-card`
            )
          )
          .join('')}</div>`
      : '';

    const hint = s.me.handHint || '';
    const hintHtml = `<div class="own-hint">
      ${cards.length ? '<small>Tay bài của bạn</small>' : ''}
      ${hint ? `<strong>${esc(hint)}</strong>` : ''}
      ${stateText ? `<span class="own-state">${esc(stateText)}</span>` : ''}
    </div>`;

    if (!cardsHtml && !hint && !stateText) return '';
    return `<div class="own-dock">${cardsHtml}${hintHtml}</div>`;
  }

  // ---------------------------------------------------------------------------
  // Vòng đếm giờ lượt (turn timer ring)
  // ---------------------------------------------------------------------------

  function startTick() {
    stopTick();
    P.tickTimer = setInterval(updateTurnRing, 100);
  }

  function stopTick() {
    if (P.tickTimer) {
      clearInterval(P.tickTimer);
      P.tickTimer = null;
    }
  }

  function updateTurnRing() {
    const s = P.state;
    if (!s || !s.hand) {
      P.lastTickKey = '';
      return;
    }
    const hand = s.hand;
    const seatEl = document.querySelector(`#table-stage .seat[data-seat="${hand.currentTurnSeat}"]`);
    if (!seatEl) return;
    const now = Date.now() + P.clockOffset;
    const total = Math.max(1, hand.turnTimeMs || 30000);
    const remain = Math.max(0, hand.turnDeadline - now);
    const remainSec = remain / 1000;
    const p = Math.min(1, remain / total);
    // Căng thẳng: dưới 5 giây → đồng hồ đỏ rực, pulse nhanh
    const urgent = remain > 0 && remain <= 5000;
    const wrap = seatEl.querySelector('.seat-avatar-wrap');
    if (wrap) {
      wrap.style.setProperty('--p', p.toFixed(3));
      wrap.classList.toggle('timer-danger', urgent);
    }
    const timerEl = seatEl.querySelector('.seat-timer');
    if (timerEl) {
      timerEl.textContent = `${Math.max(0, Math.ceil(remain / 1000))}s`;
      timerEl.classList.toggle('is-danger', urgent);
    }
    const turnBody = seatEl.querySelector('.seat-body');
    if (turnBody) turnBody.classList.toggle('is-urgent', urgent);

    // Âm thanh tích tắc tăng dần: mỗi giây một lần khi còn ≤ 5 giây
    if (urgent) {
      const secKey = `${hand.handNumber}:${hand.street}:${hand.currentTurnSeat}:${Math.ceil(remainSec)}`;
      if (secKey !== P.lastTickKey) {
        P.lastTickKey = secKey;
        playTickSound(remainSec);
      }
    } else {
      P.lastTickKey = '';
    }
  }

  // ---------------------------------------------------------------------------
  // Thanh hành động
  // ---------------------------------------------------------------------------

  function renderActionBar(force) {
    const s = P.state;
    const bar = document.getElementById('action-bar');
    if (!s || !bar) return;

    const hand = s.hand;
    const legal = s.me.legalActions;
    const seat = mySeat();
    const sig = JSON.stringify([
      hand ? hand.handNumber : 0,
      hand ? hand.street : '',
      hand ? hand.currentTurnSeat : null,
      hand ? hand.currentBet : 0,
      hand ? hand.pot : 0,
      s.me.seatIndex,
      s.me.isTurn,
      legal,
      s.me.balance,
      s.smallBlind,
      s.bigBlind,
      seat ? [seat.stack, seat.folded, seat.allIn, seat.sittingOut, seat.leaveAfterHand] : null,
    ]);
    if (!force && sig === P.actionSig) return;
    P.actionSig = sig;
    P.locked = false;

    // Chưa ngồi vào ghế
    if (s.me.seatIndex === null || s.me.seatIndex === undefined) {
      bar.innerHTML = `
        <div class="ab-info">
          <div class="ab-turn"><span class="turn-dot"></span>Bạn đang xem bàn</div>
          <div class="ab-hint">Blinds ${fmt(s.smallBlind)}/${fmt(s.bigBlind)} · ${s.maxSeats} ghế · Buy-in tự chọn theo số dư</div>
        </div>
        <div class="ab-waiting">
          <span>Chọn ghế trống trên bàn hoặc bấm “Ngồi chơi” để tham gia.</span>
          <button type="button" class="btn btn-gold" data-action="open-buyin">${icon('play', 15)} Ngồi chơi</button>
          <button type="button" class="btn btn-ghost" data-action="leave-table">${icon('arrowLeft', 15)} Rời bàn</button>
        </div>`;
      return;
    }

    // Đã ngồi nhưng chưa có ván / không đến lượt / đã úp / tất tay
    const cannotAct = !hand || !legal || !s.me.isTurn || !seat || seat.folded || seat.allIn || seat.leaveAfterHand;
    if (cannotAct) {
      let turnText = 'Đang chờ ván mới...';
      let hintText = 'Ván chơi sẽ tự động bắt đầu khi có ít nhất 2 người chơi sẵn sàng.';
      if (hand) {
        if (seat && seat.leaveAfterHand) {
          turnText = 'Bạn sẽ rời bàn sau ván này';
          hintText = 'Bạn đã yêu cầu đứng dậy — hệ thống sẽ tự động úp bài khi đến lượt.';
        } else if (seat && seat.folded) {
          turnText = 'Bạn đã úp bài';
          hintText = `Đang chờ ván #${hand.handNumber} kết thúc...`;
        } else if (seat && seat.allIn) {
          turnText = 'Bạn đã tất tay';
          hintText = 'Chờ các lá bài chung và kết quả ván đấu...';
        } else if (hand.currentTurnSeat !== null) {
          const turnSeat = s.seats[hand.currentTurnSeat];
          const name = turnSeat ? turnSeat.displayName : 'người chơi khác';
          turnText = `Đang chờ ${name} hành động...`;
          hintText = `Ván #${hand.handNumber} · ${STREET_LABELS[hand.street] || hand.street} · Pot ${fmt(hand.pot)}`;
        }
      } else if (seat && seat.sittingOut) {
        turnText = 'Bạn đang chờ ván sau';
        hintText = 'Bạn sẽ được chia bài ở ván kế tiếp.';
      } else if (seat && seat.stack <= 0) {
        turnText = 'Bạn đã hết chip trên bàn';
        hintText = 'Hãy đứng dậy để nhận lại 0 chip hoặc rời bàn.';
      }
      const standBtn =
        seat && seat.leaveAfterHand
          ? '<span class="tag gold">Sẽ rời bàn sau ván</span>'
          : '<button type="button" class="btn btn-ghost" data-action="stand">Đứng dậy</button>';
      bar.innerHTML = `
        <div class="ab-info">
          <div class="ab-turn"><span class="turn-dot"></span>${esc(turnText)}</div>
          <div class="ab-hint">${esc(hintText)}</div>
        </div>
        <div class="ab-waiting">${standBtn}</div>`;
      return;
    }

    // Đến lượt người xem → dựng điều khiển
    const canRaise = Boolean(legal.canRaise) && legal.maxRaiseTo > legal.currentBet;
    const showAllIn = Boolean(legal.canAllIn || legal.allInIsCall) && legal.stack > 0;
    const isBet = legal.currentBet === 0;
    const raiseVerb = isBet ? 'Cược' : 'Tố';
    const callLabel = legal.canCheck ? 'Xem' : 'Theo';
    const callAmount = legal.canCheck ? 0 : legal.callAmount;
    const isAllInCall = !legal.canCheck && legal.callAmount >= legal.stack && legal.stack > 0;

    P.raiseValue = canRaise ? legal.minRaiseTo : null;

    bar.innerHTML = `
      <div class="ab-info">
        <div class="ab-turn is-me"><span class="turn-dot"></span>Đến lượt bạn!</div>
        <div class="ab-hint">${s.me.handHint ? `Tay bài: <strong>${esc(s.me.handHint)}</strong>` : 'Hãy chọn hành động của bạn'}</div>
      </div>
      <div class="ab-controls">
        <button type="button" class="btn btn-danger ab-btn-fold" data-action="fold">Úp bài <span class="sub">Fold</span></button>
        <button type="button" class="btn btn-blue ab-btn-call" data-action="checkcall">
          ${callLabel}${callAmount > 0 ? ` <span class="sub">${fmt(callAmount)}</span>` : ''}
          ${isAllInCall ? ' <span class="sub">(tất tay)</span>' : ''}
        </button>
        ${
          canRaise
            ? `<div class="raise-box">
                <div class="raise-quick-row" aria-label="Tăng nhanh mức cược">
                  <button type="button" class="quick-btn qb-minus" data-action="quick" data-quick="minus" title="Giảm ${fmt(s.bigBlind)} chip" aria-label="Giảm ${fmt(s.bigBlind)}">−</button>
                  <button type="button" class="quick-btn" data-action="quick" data-quick="plus1bb" title="Cộng thêm 1 Big Blind">+1 BB</button>
                  <button type="button" class="quick-btn" data-action="quick" data-quick="plus50" title="Cộng thêm 50 chip">+50</button>
                  <button type="button" class="quick-btn" data-action="quick" data-quick="plus100" title="Cộng thêm 100 chip">+100</button>
                  <span class="quick-sep" aria-hidden="true"></span>
                  <button type="button" class="quick-btn" data-action="quick" data-quick="half" title="Tố nửa pot">½ Pot</button>
                  <button type="button" class="quick-btn" data-action="quick" data-quick="pot" title="Tố bằng pot">Pot</button>
                  <button type="button" class="quick-btn qb-allin" data-action="quick" data-quick="max" title="Tố tối đa (All-in)">All-in</button>
                </div>
                <div class="raise-top">
                  <input type="range" class="raise-slider" id="raise-slider" min="${legal.minRaiseTo}" max="${legal.maxRaiseTo}" step="${Math.max(1, s.smallBlind)}" value="${legal.minRaiseTo}" aria-label="Thanh trượt mức ${raiseVerb.toLowerCase()}">
                  <span class="raise-value">${raiseVerb}
                    <input type="number" id="raise-input" inputmode="numeric" min="${legal.minRaiseTo}" max="${legal.maxRaiseTo}" step="1" value="${legal.minRaiseTo}" aria-label="Mức ${raiseVerb.toLowerCase()}">
                  </span>
                </div>
              </div>
              <button type="button" class="btn btn-green ab-btn-raise" data-action="raise" id="btn-raise">${raiseVerb} <span class="sub">${fmt(legal.minRaiseTo)}</span></button>`
            : ''
        }
        ${
          showAllIn
            ? `<button type="button" class="btn btn-gold ab-btn-allin" data-action="allin">Tất tay <span class="sub">All-in</span></button>`
            : ''
        }
      </div>
    `;

    syncRaiseUi();
  }

  function setRaiseValue(value, from) {
    const legal = P.state && P.state.me.legalActions;
    if (!legal || !legal.canRaise) return;
    let v = Math.round(Number(value));
    if (!Number.isFinite(v)) v = legal.minRaiseTo;
    v = Math.max(legal.minRaiseTo, Math.min(legal.maxRaiseTo, v));
    P.raiseValue = v;

    const slider = document.getElementById('raise-slider');
    const input = document.getElementById('raise-input');
    const btn = document.getElementById('btn-raise');
    if (slider && from !== 'slider') slider.value = String(v);
    if (input && from !== 'input') input.value = String(v);
    if (slider) {
      const pct = legal.maxRaiseTo > legal.minRaiseTo ? ((v - legal.minRaiseTo) / (legal.maxRaiseTo - legal.minRaiseTo)) * 100 : 100;
      slider.style.setProperty('--fill', `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`);
    }
    if (btn) {
      const isBet = legal.currentBet === 0;
      btn.innerHTML = `${isBet ? 'Cược' : 'Tố'} <span class="sub">${fmt(v)}</span>`;
    }
  }

  function syncRaiseUi() {
    const legal = P.state && P.state.me.legalActions;
    if (!legal || !legal.canRaise) return;
    if (P.raiseValue === null) P.raiseValue = legal.minRaiseTo;
    setRaiseValue(P.raiseValue);
  }

  function quickRaise(kind) {
    const s = P.state;
    const legal = s && s.me.legalActions;
    if (!legal || !legal.canRaise) return;
    const sb = Math.max(1, s.smallBlind);
    const bb = Math.max(2, s.bigBlind || sb * 2);
    const cur = Number.isFinite(P.raiseValue) && P.raiseValue !== null ? P.raiseValue : legal.minRaiseTo;
    let target;
    if (kind === 'max') {
      target = legal.maxRaiseTo;
    } else if (kind === 'plus1bb') {
      target = cur + bb;
    } else if (kind === 'plus50') {
      target = cur + 50;
    } else if (kind === 'plus100') {
      target = cur + 100;
    } else if (kind === 'minus') {
      target = cur - bb;
    } else if (kind === 'pot') {
      target = legal.currentBet + legal.pot + legal.toCall;
      target = Math.round(target / sb) * sb;
    } else {
      target = legal.currentBet + Math.round((legal.pot + legal.toCall) / 2);
      target = Math.round(target / sb) * sb;
    }
    // Luôn kẹp trong [minRaiseTo, maxRaiseTo] (maxChips khả dụng)
    target = Math.max(legal.minRaiseTo, Math.min(legal.maxRaiseTo, Math.round(target)));
    setRaiseValue(target);
    // Nhấp nháy nhẹ nút xác nhận để người chơi thấy rõ mức vừa chọn
    const btn = document.getElementById('btn-raise');
    if (btn) {
      btn.classList.remove('bump');
      void btn.offsetWidth;
      btn.classList.add('bump');
    }
  }

  // ---------------------------------------------------------------------------
  // Gửi hành động
  // ---------------------------------------------------------------------------

  async function sendAction(action, amount) {
    const s = P.state;
    if (!s || P.locked) return;
    P.locked = true;
    const payload = { roomId: s.id, action };
    if (action === 'raise') payload.amount = amount;
    const res = await App.emitAck('game:action', payload);
    if (!res || !res.ok) {
      P.locked = false;
      UI.toast((res && res.error) || 'Không thể thực hiện hành động.', 'error');
      return;
    }
    // Nếu ván chưa kết thúc, server sẽ gửi room:state mới; nếu có lỗi trạng thái sẽ mở khóa lại.
    setTimeout(() => {
      P.locked = false;
    }, 1200);
  }

  function onActionClick(action, target) {
    const s = P.state;
    if (!s) return;
    switch (action) {
      case 'fold':
        sendAction('fold');
        break;
      case 'checkcall': {
        const legal = s.me.legalActions;
        if (!legal) return;
        sendAction(legal.canCheck ? 'check' : 'call');
        break;
      }
      case 'raise': {
        const legal = s.me.legalActions;
        if (!legal || !legal.canRaise) return;
        const slider = document.getElementById('raise-slider');
        const value = P.raiseValue !== null ? P.raiseValue : slider ? Number(slider.value) : legal.minRaiseTo;
        sendAction('raise', value);
        break;
      }
      case 'allin':
        sendAction('allin');
        break;
      case 'quick':
        quickRaise(target.dataset.quick);
        break;
      default:
        break;
    }
  }

  // ---------------------------------------------------------------------------
  // Side panel: chat + lịch sử ván
  // ---------------------------------------------------------------------------

  function setChat(chat) {
    P.chat = Array.isArray(chat) ? chat.slice() : [];
    renderSide(true);
  }

  function appendChat(msg) {
    if (!msg) return;
    P.chat.push(msg);
    if (P.chat.length > 120) P.chat.splice(0, P.chat.length - 120);
    const isUserMsg = msg.type === 'user';
    // Bong bóng thoại nhỏ cạnh avatar người gửi (kể cả tin emoji nhanh)
    if (isUserMsg) showBubble(msg);
    // Nếu khung chat đang mở đúng tab chat → vẽ lại và không tính chưa đọc
    if (isChatVisible()) {
      renderSide(true);
      return;
    }
    // Khung chat đang ẩn (hoặc đang xem tab lịch sử) → cộng số tin chưa đọc
    if (isUserMsg) {
      P.unread += 1;
      updateUnreadBadge();
    }
  }

  function setSideTab(tab) {
    P.sideTab = tab === 'history' ? 'history' : 'chat';
    if (P.sideTab === 'chat') P.unread = 0;
    renderSide(true);
    updateUnreadBadge();
    if (P.sideTab === 'history') App.loadHandHistory();
  }

  function setHistory(hands, loading) {
    if (loading !== undefined) P.historyLoading = Boolean(loading);
    if (hands !== undefined) P.history = Array.isArray(hands) ? hands : [];
    // Chỉ vẽ lại side panel khi người dùng đang mở tab lịch sử
    // (tránh làm mất nội dung đang nhập ở ô chat).
    if (P.sideTab === 'history') renderSide(true);
  }

  function chatTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
  }

  function chatHtml() {
    if (!P.chat.length) {
      return '<div class="chat-empty">Chưa có tin nhắn nào.<br>Hãy gửi lời chào tới bàn chơi!</div>';
    }
    return P.chat
      .map((m) => {
        if (m.type === 'system') {
          return `<div class="chat-msg is-system">${esc(m.text)}</div>`;
        }
        return `<div class="chat-msg">
          <span class="avatar">${UI.avatarHtml(m.avatar || '♠')}</span>
          <div class="chat-msg-body">
            <div class="chat-msg-head"><strong>${esc(m.displayName || 'Người chơi')}</strong><time>${esc(chatTime(m.at))}</time></div>
            <div class="chat-msg-text">${esc(m.text)}</div>
          </div>
        </div>`;
      })
      .join('');
  }

  function historyHtml() {
    if (P.historyLoading && !P.history.length) {
      return '<div class="hand-history-empty">Đang tải lịch sử ván...</div>';
    }
    if (!P.history.length) {
      return '<div class="hand-history-empty">Chưa có ván nào được ghi nhận tại bàn này.<br>Lịch sử của bạn sẽ xuất hiện sau ván đầu tiên.</div>';
    }
    return P.history
      .map((h) => {
        const winners = (h.summary && h.summary.winners) || h.winners || [];
        const winnerText = winners
          .map((w) => `<strong>${esc(w.displayName || w.username || 'Người chơi')}</strong>${w.handName ? ` (${esc(w.handName)})` : ''} +${fmt(w.amount ?? w.amountWon ?? 0)}`)
          .join(', ');
        const net = h.me ? Number(h.me.net) : 0;
        const netClass = net > 0 ? 'num-green' : net < 0 ? 'num-red' : 'num-muted';
        const netText = h.me ? `${net > 0 ? '+' : ''}${fmt(net)}` : '—';
        const boardCards = (h.board || []).length
          ? `<div class="hand-hist-cards">${h.board.map((c) => Cards.cardHtml(c, { size: 'mini' })).join('')}</div>`
          : '<span style="font-size:11px;color:var(--muted-2)">Không có bài chung</span>';
        return `<div class="hand-hist-item">
          <div class="hand-hist-top">Ván #${h.handNumber} <span>Pot ${fmt(h.pot)}</span></div>
          <div class="hand-hist-mid">${boardCards}</div>
          <div class="hand-hist-winners">${winnerText || 'Không có người thắng'}</div>
          <div class="hand-hist-me ${netClass}">Bạn: ${netText} chip${h.me && h.me.handName ? ` · ${esc(h.me.handName)}` : ''}${h.me && h.me.folded ? ' · Đã úp' : ''}</div>
        </div>`;
      })
      .join('');
  }

  function renderSide(force) {
    const s = P.state;
    const panel = document.getElementById('side-panel');
    if (!s || !panel) return;
    const sig = `${P.sideTab}|${P.chat.length}|${P.chat.length ? P.chat[P.chat.length - 1].id : 0}|${P.history.length}|${P.historyLoading}`;
    if (!force && sig === P.sideSig) return;
    P.sideSig = sig;

    const wasNearBottom = (() => {
      const list = panel.querySelector('.chat-list');
      if (!list) return true;
      return list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    })();

    // Giữ lại nội dung đang gõ dở và trạng thái focus của ô chat khi vẽ lại panel
    const prevInput = panel.querySelector('#chat-input');
    const draft = prevInput ? prevInput.value : '';
    const hadFocus = Boolean(prevInput && document.activeElement === prevInput);

    panel.innerHTML = `
      <div class="side-tabs" role="tablist">
        <button type="button" class="side-tab ${P.sideTab === 'chat' ? 'active' : ''}" data-action="side-tab" data-tab="chat" role="tab" aria-selected="${P.sideTab === 'chat'}">${icon('chat', 15)} Chat</button>
        <button type="button" class="side-tab ${P.sideTab === 'history' ? 'active' : ''}" data-action="side-tab" data-tab="history" role="tab" aria-selected="${P.sideTab === 'history'}">${icon('history', 15)} Lịch sử ván</button>
        <button type="button" class="side-close" data-action="close-side" aria-label="Đóng bảng chat">${icon('close', 16)}</button>
      </div>
      <div class="side-body">
        ${
          P.sideTab === 'chat'
            ? `<div class="chat-list" id="chat-list">${chatHtml()}</div>
               <div class="chat-quick" aria-label="Emoji nhanh">
                 ${['😀', '😎', '🔥', '👏', '😂', '🤔', '💪', '🍀']
                   .map((e) => `<button type="button" class="quick-emoji" data-action="quick-emoji" data-emoji="${e}" aria-label="Gửi ${e}">${e}</button>`)
                   .join('')}
                 <button type="button" class="quick-emoji quick-text" data-action="quick-emoji" data-emoji="Chúc may mắn!">Chúc may mắn!</button>
                 <button type="button" class="quick-emoji quick-text" data-action="quick-emoji" data-emoji="GG!">GG!</button>
               </div>
               <form class="chat-form" id="chat-form" autocomplete="off">
                 <input type="text" id="chat-input" maxlength="240" placeholder="Nhập tin nhắn..." aria-label="Nội dung tin nhắn">
                 <button type="submit" aria-label="Gửi tin nhắn">${icon('arrowRight', 18)}</button>
               </form>`
            : `<div class="hand-history">${historyHtml()}</div>`
        }
      </div>
    `;

    if (P.sideTab === 'chat') {
      const list = panel.querySelector('.chat-list');
      if (list) list.scrollTop = wasNearBottom ? list.scrollHeight : list.scrollTop;
      const input = panel.querySelector('#chat-input');
      if (input) {
        if (draft) input.value = draft;
        if (hadFocus) {
          input.focus({ preventScroll: true });
          const end = input.value.length;
          try {
            input.setSelectionRange(end, end);
          } catch (_) {
            // bỏ qua
          }
        }
      }
    }
  }

  function sendChat(text) {
    const s = P.state;
    if (!s) return;
    const clean = String(text || '').trim().slice(0, 240);
    if (!clean) return;
    App.emitAck('chat:send', { roomId: s.id, text: clean }).then((res) => {
      if (!res || !res.ok) {
        UI.toast((res && res.error) || 'Không thể gửi tin nhắn.', 'error');
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Gắn sự kiện (gọi 1 lần khi khởi động ứng dụng)
  // ---------------------------------------------------------------------------

  function init() {
    const view = document.getElementById('table-view');
    if (!view) return;

    view.addEventListener('click', (e) => {
      const target = e.target.closest('[data-action]');
      if (!target || !view.contains(target)) return;
      // Mở khóa Web Audio ngay từ tương tác đầu tiên (theo chính sách autoplay của trình duyệt)
      ensureAudio();
      const action = target.dataset.action;

      // Hành động trong thanh điều khiển
      if (['fold', 'checkcall', 'raise', 'allin', 'quick'].includes(action)) {
        onActionClick(action, target);
        return;
      }

      switch (action) {
        case 'leave-table':
          App.leaveTable();
          break;
        case 'copy-room':
          App.copyRoomId();
          break;
        case 'toggle-fourcolor':
          App.toggleFourColor();
          renderHeader();
          break;
        case 'toggle-side': {
          let opening;
          if (isMobileOverlay()) {
            opening = !view.classList.contains('side-open');
            view.classList.toggle('side-open', opening);
          } else {
            opening = view.classList.contains('side-collapsed');
            view.classList.toggle('side-collapsed', !opening);
          }
          if (opening && P.sideTab === 'chat') P.unread = 0;
          updateUnreadBadge();
          break;
        }
        case 'close-side':
          if (isMobileOverlay()) view.classList.remove('side-open');
          else view.classList.add('side-collapsed');
          updateUnreadBadge();
          break;
        case 'side-tab':
          setSideTab(target.dataset.tab);
          break;
        case 'sit-seat':
          App.showBuyIn(Number(target.dataset.seat));
          break;
        case 'open-buyin':
          App.showBuyIn(null);
          break;
        case 'stand':
          App.standUp();
          break;
        case 'quick-emoji': {
          const input = document.getElementById('chat-input');
          if (!input) return;
          const emoji = target.dataset.emoji || '';
          const next = (input.value + (input.value && emoji.length > 2 ? ' ' : '') + emoji).slice(0, 240);
          input.value = next;
          input.focus();
          break;
        }
        default:
          break;
      }
    });

    // Slider / ô nhập mức tố
    view.addEventListener('input', (e) => {
      const el = e.target;
      if (el.id === 'raise-slider') {
        setRaiseValue(el.value, 'slider');
      } else if (el.id === 'raise-input') {
        const v = Number(el.value);
        if (Number.isFinite(v) && el.value !== '') setRaiseValue(v, 'input');
      }
    });

    view.addEventListener('change', (e) => {
      const el = e.target;
      if (el.id === 'raise-input') setRaiseValue(el.value, 'input');
    });

    // Form chat
    view.addEventListener('submit', (e) => {
      const form = e.target;
      if (form && form.id === 'chat-form') {
        e.preventDefault();
        const input = document.getElementById('chat-input');
        if (!input) return;
        const text = input.value.trim();
        if (!text) return;
        input.value = '';
        sendChat(text);
      }
    });
  }

  window.PokerTable = {
    init,
    open,
    update,
    close,
    setChat,
    appendChat,
    setSideTab,
    setHistory,
    mySeat,
  };
})();
