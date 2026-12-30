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
    actionSig: '',
    sideSig: '',
    raiseValue: null,
    locked: false,
    clockOffset: 0,
    lastResultNumber: null,
    tickTimer: null,
    historyRequestedFor: null,
  };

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
          })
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
    P.actionSig = '';
    P.sideSig = '';
    P.raiseValue = null;
    P.locked = false;
    P.clockOffset = (state.serverTime || Date.now()) - Date.now();
    P.lastResultNumber = state.lastResult ? state.lastResult.handNumber : null;
    P.historyRequestedFor = null;

    renderHeader();
    renderStage(true);
    renderActionBar(true);
    renderSide(true);
    startTick();
  }

  function close() {
    stopTick();
    P.state = null;
    P.chat = [];
    P.history = [];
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
      <button type="button" class="icon-btn side-toggle" data-action="toggle-side" title="Chat &amp; lịch sử" aria-label="Chat và lịch sử">${icon('chat', 17)}</button>
    `;
    if (window.App && typeof window.App.refreshRtdbPill === 'function') window.App.refreshRtdbPill();
  }

  // ---------------------------------------------------------------------------
  // Sân khấu: bàn, ghế, bài, pot, kết quả
  // ---------------------------------------------------------------------------

  function renderStage(force) {
    const s = P.state;
    const stage = document.getElementById('table-stage');
    if (!s || !stage) return;

    const hand = s.hand;
    const res = s.lastResult;
    const anchor = s.me.seatIndex !== null && s.me.seatIndex !== undefined ? s.me.seatIndex : 0;
    const positions = seatPositions(s.maxSeats, anchor);

    const board = hand ? hand.board : res ? res.board : [];
    const boardKey = `${s.id}:${hand ? hand.handNumber : res ? 'r' + res.handNumber : 'none'}:${board.length}:${board.join('')}`;
    const animateBoard = boardKey !== P.animKey;
    P.animKey = boardKey;

    // Lá bài thắng (highlight ở showdown)
    const winningSet = new Set();
    if (!hand && res) {
      for (const w of res.winners) for (const c of w.bestCards || []) winningSet.add(c);
    }

    const potValue = hand ? hand.pot : res ? res.totalPot : 0;
    const street = hand ? hand.street : res ? (res.street === 'showdown' ? 'showdown' : 'fold') : null;
    const handNumber = hand ? hand.handNumber : res ? res.handNumber : null;

    // Kết quả ván (banner giữa bàn)
    let resultHtml = '';
    if (!hand && res && res.winners && res.winners.length) {
      resultHtml = `<div class="result-banner">${res.winners
        .map(
          (w) => `<div class="result-line">${icon('trophy', 13)}<strong>${esc(w.displayName)}</strong> thắng
            <span class="amount">${fmt(w.amount)}</span>
            ${w.handName ? `<span class="hand-name">· ${esc(w.handName)}</span>` : ''}</div>`
        )
        .join('')}</div>`;
    }

    let metaText;
    if (hand) {
      metaText = `Ván #${hand.handNumber}<span class="dot"></span>${STREET_LABELS[hand.street] || hand.street}`;
    } else if (res) {
      metaText = `Ván #${res.handNumber} kết thúc<span class="dot"></span>${res.street === 'showdown' ? 'Showdown' : 'Thắng do đối thủ úp bài'}`;
    } else {
      metaText = 'Chưa có ván nào — mời người chơi khác vào bàn';
    }

    // Ghế
    let seatsHtml = '';
    for (const pos of positions) {
      const p = s.seats[pos.seatIndex];
      const sideClass = pos.top ? 'seat--top' : 'seat--bottom';
      const style = `left:${pos.x.toFixed(2)}%;top:${pos.y.toFixed(2)}%`;
      if (!p) {
        seatsHtml += `<button type="button" class="seat seat--empty ${sideClass}" style="${style}" data-action="sit-seat" data-seat="${pos.seatIndex}" title="Ngồi vào ghế ${pos.seatIndex + 1}">
          <span class="empty-plus">+</span><span>Ngồi</span></button>`;
        continue;
      }
      seatsHtml += seatHtml(p, pos, sideClass, style, s, hand, res, winningSet);
    }

    // Bài của người xem (own dock)
    const ownHtml = ownDockHtml(s, hand, res);

    stage.innerHTML = `
      <div class="table-arena">
        <div class="poker-table" aria-hidden="true">
          <div class="table-rail"></div>
          <div class="table-felt">
            <div class="felt-line"></div>
            <div class="felt-mark">POKER ARENA</div>
          </div>
        </div>
        <div class="table-center">
          <div class="table-pot"><span class="chip-icon">₵</span>Pot <strong>${fmt(potValue)}</strong></div>
          <div class="board-row" aria-label="Bài chung">${boardHtml(board, winningSet, animateBoard)}</div>
          <div class="table-meta">${metaText}<span class="dot"></span>Blinds ${fmt(s.smallBlind)}/${fmt(s.bigBlind)}</div>
          ${resultHtml}
        </div>
        ${seatsHtml}
        ${ownHtml}
      </div>
    `;

    updateTurnRing();
  }

  function seatHtml(p, pos, sideClass, style, s, hand, res, winningSet) {
    const isTurn = Boolean(hand && hand.currentTurnSeat === p.seatIndex);
    const isMe = Boolean(p.isViewer);
    const activeHand = Boolean(hand);
    const rp = !hand && res ? (res.players || []).find((x) => x.seat === p.seatIndex) : null;
    const folded = activeHand ? Boolean(p.folded) : Boolean(rp && rp.folded);
    const winner = !hand && res && (res.winners || []).some((w) => w.seat === p.seatIndex);
    const classes = ['seat', sideClass];
    if (isTurn) classes.push('is-turn');
    if (isMe) classes.push('is-me');
    if (folded) classes.push('is-folded');
    if (winner) classes.push('is-winner');
    if (p.disconnected) classes.push('is-disconnected');

    // Bài trên ghế: chỉ hiện bài đã lật / của chính mình (bài của mình hiển thị ở own dock)
    let cardsHtml = '';
    const revealedCards = Array.isArray(p.holeCards) && p.holeCards.length === 2;
    if (!isMe) {
      if (revealedCards) {
        const bestSet = new Set((p.bestCards && p.bestCards.length ? p.bestCards : rp ? rp.bestCards : []) || []);
        cardsHtml = `<div class="seat-cards is-revealed">${p.holeCards
          .map((c) => Cards.cardHtml(c, { size: 'mini', highlight: !hand && bestSet.has(c) }))
          .join('')}</div>`;
      } else if (activeHand && p.hasCards && !folded) {
        cardsHtml = `<div class="seat-cards">${Cards.cardHtml('', { size: 'mini', faceDown: true })}${Cards.cardHtml('', {
          size: 'mini',
          faceDown: true,
        })}</div>`;
      }
    }

    // Bet
    const betHtml = activeHand && p.bet > 0 ? `<div class="seat-bet"><span class="chip-icon">₵</span>${fmt(p.bet)}</div>` : '';

    // Huy hiệu vị trí Dealer / SB / BB
    let posBadges = '';
    if (hand) {
      if (hand.dealerSeat === p.seatIndex) posBadges += '<span class="pos-badge pos-d" title="Dealer (nút chia bài)">D</span>';
      if (hand.sbSeat === p.seatIndex) posBadges += '<span class="pos-badge pos-sb" title="Small Blind">SB</span>';
      if (hand.bbSeat === p.seatIndex) posBadges += '<span class="pos-badge pos-bb" title="Big Blind">BB</span>';
    }

    // Chip trạng thái
    const states = [];
    if (activeHand) {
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

    const handName = !hand && p.revealed && (p.handName || (rp && rp.handName)) ? `<div class="seat-handname">${esc(p.handName || rp.handName)}</div>` : '';

    return `<div class="${classes.join(' ')}" style="${style}" data-seat="${p.seatIndex}">
      <div class="seat-body">
        <div class="seat-avatar-wrap"><div class="seat-avatar">${esc(p.avatar || '♠')}</div></div>
        <div class="seat-meta">
          <div class="seat-name" title="${esc(p.displayName)}">${esc(p.displayName)}${isMe ? '<span class="you-tag">Bạn</span>' : ''}</div>
          <div class="seat-stack"><span class="chip-icon">₵</span>${UI.compactChips(p.stack)}</div>
          <div class="seat-status">${posBadges}${states.join('')}</div>
        </div>
      </div>
      ${cardsHtml}
      ${betHtml}
      ${handName}
    </div>`;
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
          .map((c) => Cards.cardHtml(c, { size: 'dock', highlight: bestSet.has(c) }))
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
    if (!s || !s.hand) return;
    const hand = s.hand;
    const seatEl = document.querySelector(`#table-stage .seat[data-seat="${hand.currentTurnSeat}"]`);
    if (!seatEl) return;
    const now = Date.now() + P.clockOffset;
    const total = Math.max(1, hand.turnTimeMs || 30000);
    const remain = Math.max(0, hand.turnDeadline - now);
    const p = Math.min(1, remain / total);
    const wrap = seatEl.querySelector('.seat-avatar-wrap');
    if (wrap) wrap.style.setProperty('--p', p.toFixed(3));
    const timerEl = seatEl.querySelector('.seat-timer');
    if (timerEl) timerEl.textContent = `${Math.max(0, Math.ceil(remain / 1000))}s`;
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
          <div class="ab-hint">Buy-in ${fmt(s.minBuyIn)} – ${fmt(s.maxBuyIn)} chip · ${s.maxSeats} ghế</div>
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
                <div class="raise-top">
                  <button type="button" class="quick-btn" data-action="quick" data-quick="half" title="Tố nửa pot">½ Pot</button>
                  <button type="button" class="quick-btn" data-action="quick" data-quick="pot" title="Tố bằng pot">Pot</button>
                  <button type="button" class="quick-btn" data-action="quick" data-quick="max" title="Tố tối đa">Max</button>
                  <span class="raise-value">${raiseVerb}
                    <input type="number" id="raise-input" inputmode="numeric" min="${legal.minRaiseTo}" max="${legal.maxRaiseTo}" step="1" value="${legal.minRaiseTo}" aria-label="Mức ${raiseVerb.toLowerCase()}">
                  </span>
                </div>
                <input type="range" class="raise-slider" id="raise-slider" min="${legal.minRaiseTo}" max="${legal.maxRaiseTo}" step="${Math.max(1, s.smallBlind)}" value="${legal.minRaiseTo}" aria-label="Thanh trượt mức ${raiseVerb.toLowerCase()}">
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
    const legal = P.state && P.state.me.legalActions;
    if (!legal || !legal.canRaise) return;
    const sb = Math.max(1, P.state.smallBlind);
    let target;
    if (kind === 'max') {
      target = legal.maxRaiseTo;
    } else if (kind === 'pot') {
      target = legal.currentBet + legal.pot + legal.toCall;
      target = Math.round(target / sb) * sb;
    } else {
      target = legal.currentBet + Math.round((legal.pot + legal.toCall) / 2);
      target = Math.round(target / sb) * sb;
    }
    target = Math.max(legal.minRaiseTo, Math.min(legal.maxRaiseTo, target));
    setRaiseValue(target);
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
    P.chat.push(msg);
    if (P.chat.length > 120) P.chat.splice(0, P.chat.length - 120);
    if (P.sideTab === 'chat') renderSide(true);
  }

  function setSideTab(tab) {
    P.sideTab = tab === 'history' ? 'history' : 'chat';
    renderSide(true);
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
          <span class="avatar">${esc(m.avatar || '♠')}</span>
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
        const winners = (h.summary && h.summary.winners) || [];
        const winnerText = winners
          .map((w) => `<strong>${esc(w.displayName)}</strong>${w.handName ? ` (${esc(w.handName)})` : ''} +${fmt(w.amount)}`)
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
        case 'toggle-side':
          view.classList.toggle('side-open');
          break;
        case 'close-side':
          view.classList.remove('side-open');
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
