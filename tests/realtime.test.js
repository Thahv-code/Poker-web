'use strict';

/**
 * Kiểm thử bản sao công khai ghi lên Firebase Realtime Database.
 * Yêu cầu quan trọng: KHÔNG bao giờ để lộ bài tẩy chưa lật, email, số dư hay userId trong chat.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPublicRoomSnapshot, buildLobbySnapshot } = require('../src/realtime');

function fakeRoom() {
  return {
    id: 7,
    name: 'Bàn kiểm thử',
    hostId: 1,
    hostName: 'Chủ bàn',
    smallBlind: 25,
    bigBlind: 50,
    minBuyIn: 2000,
    maxBuyIn: 10000,
    maxSeats: 6,
    isPrivate: true,
    passwordHash: '$2b$10$khong-duoc-lo-ra-dau',
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'active',
    chat: [
      { id: 1, type: 'user', userId: 42, displayName: 'An', avatar: '♠', text: 'Chào cả bàn', at: '2026-01-01T00:00:01.000Z' },
    ],
    engine: {
      handNumber: 3,
      hand: {
        number: 3,
        street: 'flop',
        board: ['Ah', 'Kd', '7c'],
        currentBet: 100,
        minRaise: 100,
        dealerSeat: 0,
        sbSeat: 1,
        bbSeat: 2,
        currentTurnSeat: 1,
        turnDeadline: 1767225600000,
        startedAt: '2026-01-01T00:00:00.000Z',
      },
      totalPot: () => 450,
      seats: [
        {
          seatIndex: 0,
          userId: 42,
          displayName: 'An',
          avatar: '♠',
          stack: 5000,
          bet: 100,
          committed: 100,
          inHand: true,
          folded: false,
          allIn: false,
          sittingOut: false,
          disconnected: false,
          afk: true,
          leaveAfterHand: false,
          lastAction: 'call',
          revealed: false,
          handName: null,
          holeCards: ['Qs', 'Qh'],
        },
        {
          seatIndex: 1,
          userId: 43,
          displayName: 'Bình',
          avatar: '♥',
          stack: 4000,
          bet: 100,
          committed: 100,
          inHand: true,
          folded: false,
          allIn: false,
          sittingOut: false,
          disconnected: false,
          leaveAfterHand: false,
          lastAction: 'raise',
          revealed: true,
          handName: 'Two Pair',
          holeCards: ['As', 'Kh'],
        },
        null,
      ],
      lastResult: {
        handNumber: 2,
        board: ['2c', '3d', '4h', '5s', '9c'],
        street: 'showdown',
        totalPot: 800,
        pots: [{ amount: 800, eligible: [0, 1] }],
        startedAt: '2026-01-01T00:00:00.000Z',
        endedAt: '2026-01-01T00:01:00.000Z',
        winners: [
          { seat: 1, userId: 43, displayName: 'Bình', avatar: '♥', amount: 800, net: 400, handName: 'Straight', bestCards: ['2c', '3d', '4h', '5s', '6c'], holeCards: ['6d', '7d'], revealed: true },
          { seat: 0, userId: 42, displayName: 'An', avatar: '♠', amount: 0, net: -400, handName: null, bestCards: [], holeCards: ['9h', '9d'], revealed: false },
        ],
        players: [
          { seat: 0, userId: 42, displayName: 'An', avatar: '♠', folded: true, allIn: false, committed: 400, won: 0, net: -400, handName: null, bestCards: [], holeCards: ['9h', '9d'], revealed: false },
          { seat: 1, userId: 43, displayName: 'Bình', avatar: '♥', folded: false, allIn: false, committed: 400, won: 800, net: 400, handName: 'Straight', bestCards: ['2c', '3d', '4h', '5s', '6c'], holeCards: ['6d', '7d'], revealed: true },
        ],
      },
    },
  };
}

test('snapshot RTDB chỉ chứa dữ liệu công khai, ẩn bài tẩy chưa lật', () => {
  const snap = buildPublicRoomSnapshot(fakeRoom(), '2026-01-01T00:02:00.000Z');
  const raw = JSON.stringify(snap);

  // Thông tin bàn công khai vẫn có
  assert.equal(snap.id, 7);
  assert.equal(snap.name, 'Bàn kiểm thử');
  assert.equal(snap.status, 'playing');
  assert.equal(snap.hand.pot, 450);
  assert.deepEqual(snap.hand.board, ['Ah', 'Kd', '7c']);
  assert.equal(snap.hand.currentTurnSeat, 1);

  // Ghế chưa lật bài: không có bài tẩy
  assert.deepEqual(snap.seats[0].holeCards, []);
  assert.equal(snap.seats[0].revealed, false);
  // Nhãn AFK là dữ liệu công khai để mọi người thấy trên bàn
  assert.equal(snap.seats[0].afk, true);
  assert.equal(snap.seats[1].afk, false);
  // Ghế đã lật bài ở showdown: được phép công khai
  assert.deepEqual(snap.seats[1].holeCards, ['As', 'Kh']);
  // Ghế trống giữ nguyên null
  assert.equal(snap.seats[2], null);

  // Kết quả ván trước: chỉ winner đã lật mới có bài
  assert.deepEqual(snap.lastResult.winners[0].holeCards, ['6d', '7d']);
  assert.deepEqual(snap.lastResult.winners[1].holeCards, []);
  assert.deepEqual(snap.lastResult.players[0].holeCards, []);
  assert.deepEqual(snap.lastResult.players[1].holeCards, ['6d', '7d']);

  // Không rò rỉ dữ liệu riêng tư
  assert.ok(!raw.includes('Qs'), 'không được lộ bài tẩy chưa lật Qs');
  assert.ok(!raw.includes('Qh'), 'không được lộ bài tẩy chưa lật Qh');
  assert.ok(!raw.includes('9h'), 'không được lộ bài tẩy chưa lật 9h');
  assert.ok(!raw.includes('passwordHash'));
  assert.ok(!raw.includes('khong-duoc-lo-ra-dau'));
  assert.ok(!raw.includes('hostId'));
  assert.ok(!raw.includes('balance'));
  assert.ok(!raw.includes('legalActions'));
  assert.ok(!raw.includes('"me"'));
  assert.ok(!raw.includes('userId'), 'không đưa userId vào bản công khai');
  assert.equal(snap.chat[0].text, 'Chào cả bàn');
  assert.equal(snap.chat[0].userId, undefined);
  assert.equal(snap.updatedAt, '2026-01-01T00:02:00.000Z');
});

test('snapshot sảnh chờ có đủ phòng và updatedAt', () => {
  const lobby = buildLobbySnapshot(
    [
      { id: 1, name: 'A', seatedCount: 2, status: 'waiting' },
      { id: 2, name: 'B', seatedCount: 0, status: 'waiting' },
    ],
    '2026-01-01T00:02:00.000Z'
  );
  assert.deepEqual(Object.keys(lobby.rooms).sort(), ['1', '2']);
  assert.equal(lobby.rooms['1'].name, 'A');
  assert.equal(lobby.rooms['2'].seatedCount, 0);
  assert.equal(lobby.rooms['1'].updatedAt, '2026-01-01T00:02:00.000Z');
  assert.equal(lobby.updatedAt, '2026-01-01T00:02:00.000Z');
});
