'use strict';

/**
 * Kiểm thử tích hợp end-to-end: REST API + Socket.IO + động cơ game + phân quyền admin.
 * Chạy trên DB tạm, cổng ngẫu nhiên; không ảnh hưởng dữ liệu thật.
 */
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { io: ioClient } = require('socket.io-client');

const DB_FILE = path.join(os.tmpdir(), `poker-arena-test-${Date.now()}-${process.pid}.db`);
process.env.DB_PATH = DB_FILE;
process.env.JWT_SECRET = 'test-secret-key-for-integration-tests-0123456789';
process.env.STARTING_CHIPS = '10000';
process.env.BCRYPT_ROUNDS = '4';
process.env.TURN_TIME_MS = '5000';
process.env.DISCONNECT_GRACE_MS = '400';
process.env.NEXT_HAND_DELAY_MS = '900';
process.env.START_DELAY_MS = '60';
// Không ghi dữ liệu kiểm thử lên Firebase Realtime Database thật (kể cả khi .env đã cấu hình)
process.env.FIREBASE_DATABASE_URL = '';
process.env.FIREBASE_SERVICE_ACCOUNT = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';

const config = require('../src/config');
const { createApplication } = require('../src/app');
const { seedAdmin } = require('../src/seed-admin');
const { db } = require('../src/db');

let server;
let ioServer;
let roomManager;
let baseUrl;
let adminToken;
let adminUser;
let p1;
let p2;
let sock1;
let sock2;
let room;
const stateBySocket = new Map();

function api(method, urlPath, body, token) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(baseUrl + urlPath, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).then(async (res) => {
    let data = null;
    try {
      data = await res.json();
    } catch (_) {
      data = null;
    }
    return { status: res.status, data };
  });
}

function connectSocket(token) {
  return new Promise((resolve, reject) => {
    const socket = ioClient(baseUrl, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
    });
    const timer = setTimeout(() => reject(new Error('Socket connect timeout')), 4000);
    socket.on('connect', () => {
      clearTimeout(timer);
      socket.on('room:state', (state) => stateBySocket.set(socket, state));
      resolve(socket);
    });
    socket.on('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function emitAck(socket, event, payload) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, error: 'ACK_TIMEOUT' }), 4000);
    socket.emit(event, payload, (res) => {
      clearTimeout(timer);
      resolve(res);
    });
  });
}

function waitFor(predicate, timeout = 5000, label = 'condition') {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let value;
      try {
        value = predicate();
      } catch (_) {
        value = null;
      }
      if (value) return resolve(value);
      if (Date.now() - started > timeout) return reject(new Error(`Timeout waiting for ${label}`));
      return setTimeout(tick, 15);
    };
    tick();
  });
}

function latest(socket) {
  return stateBySocket.get(socket);
}

function waitForState(socket, predicate, timeout = 5000, label = 'room state') {
  return waitFor(() => {
    const s = latest(socket);
    return s && predicate(s) ? s : null;
  }, timeout, label);
}

test.before(async () => {
  ({ server, io: ioServer, roomManager } = createApplication());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const seeded = await seedAdmin({
    username: 'admin',
    email: 'admin@poker.local',
    password: 'AdminTest#123',
    displayName: 'Quản trị viên',
    quiet: true,
  });
  adminUser = seeded.user;
  const login = await api('POST', '/api/auth/login', { identifier: 'admin', password: 'AdminTest#123' });
  assert.equal(login.status, 200);
  adminToken = login.data.token;
});

test.after(async () => {
  if (sock1) sock1.disconnect();
  if (sock2) sock2.disconnect();
  if (roomManager) roomManager.destroy();
  if (ioServer) await new Promise((resolve) => ioServer.close(resolve));
  if (server) await new Promise((resolve) => server.close(resolve));
  try {
    db.close();
  } catch (_) {
    // bỏ qua
  }
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.unlinkSync(DB_FILE + suffix);
    } catch (_) {
      // bỏ qua
    }
  }
});

test('đăng ký, đăng nhập bằng username/email và nhận chip khởi tạo', async () => {
  const r1 = await api('POST', '/api/auth/register', {
    username: 'player_one',
    email: 'player1@example.com',
    password: 'Player1#123',
    displayName: 'Người Chơi 1',
  });
  assert.equal(r1.status, 201);
  assert.equal(r1.data.user.balance, 10000);
  assert.equal(r1.data.user.role, 'player');
  assert.equal(r1.data.user.password_hash, undefined);
  p1 = { token: r1.data.token, user: r1.data.user };

  const r2 = await api('POST', '/api/auth/register', {
    username: 'player_two',
    email: 'player2@example.com',
    password: 'Player2#123',
    displayName: 'Người Chơi 2',
  });
  assert.equal(r2.status, 201);
  p2 = { token: r2.data.token, user: r2.data.user };

  // Trùng username / email
  const dup = await api('POST', '/api/auth/register', {
    username: 'player_one',
    email: 'another@example.com',
    password: 'Player1#123',
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.code, 'USERNAME_TAKEN');

  // Đăng nhập bằng email
  const loginEmail = await api('POST', '/api/auth/login', {
    identifier: 'player1@example.com',
    password: 'Player1#123',
  });
  assert.equal(loginEmail.status, 200);
  assert.equal(loginEmail.data.user.id, p1.user.id);

  // Sai mật khẩu
  const bad = await api('POST', '/api/auth/login', { identifier: 'player_one', password: 'wrong-pass' });
  assert.equal(bad.status, 401);

  // Token bắt buộc
  const meNoAuth = await api('GET', '/api/auth/me');
  assert.equal(meNoAuth.status, 401);
  const me = await api('GET', '/api/auth/me', undefined, p1.token);
  assert.equal(me.status, 200);
  assert.equal(me.data.user.username, 'player_one');
});

test('đăng ký chỉ cần username + mật khẩu, trùng username không phân biệt hoa/thường', async () => {
  // Không gửi email → vẫn đăng ký thành công (email nội bộ được sinh tự động)
  const r = await api('POST', '/api/auth/register', {
    username: 'no_mail_player',
    password: 'NoMail#123',
    displayName: 'Không Email',
  });
  assert.equal(r.status, 201);
  assert.equal(r.data.user.username, 'no_mail_player');
  assert.equal(r.data.user.balance, 10000);
  // Email nội bộ sinh tự động (không bắt người dùng nhập)
  assert.match(r.data.user.email, /@poker\.local$/);

  // Trùng username khác hoa/thường → 409 với thông báo tiếng Việt rõ ràng
  const dup = await api('POST', '/api/auth/register', { username: 'No_Mail_Player', password: 'Other#123' });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.code, 'USERNAME_TAKEN');
  assert.match(dup.data.error, /Tên đăng nhập đã được sử dụng/i);

  // Sai mật khẩu → thông báo tiếng Việt
  const wrong = await api('POST', '/api/auth/login', { identifier: 'no_mail_player', password: 'sai-mat-khau' });
  assert.equal(wrong.status, 401);
  assert.match(wrong.data.error, /Tên đăng nhập hoặc mật khẩu không đúng/i);

  // Đăng nhập bằng username không phân biệt hoa/thường
  const login = await api('POST', '/api/auth/login', { identifier: 'NO_MAIL_PLAYER', password: 'NoMail#123' });
  assert.equal(login.status, 200);
  assert.equal(login.data.user.username, 'no_mail_player');

  // Email nếu có nhập vẫn phải hợp lệ
  const badEmail = await api('POST', '/api/auth/register', {
    username: 'bad_mail_user',
    email: 'khong-phai-email',
    password: 'BadMail#123',
  });
  assert.equal(badEmail.status, 400);
  assert.equal(badEmail.data.code, 'INVALID_EMAIL');
});

test('phân quyền RBAC: người chơi thường bị chặn khỏi API admin', async () => {
  assert.equal((await api('GET', '/api/admin/users')).status, 401);
  const forbidden = await api('GET', '/api/admin/users', undefined, p1.token);
  assert.equal(forbidden.status, 403);

  const forbiddenAdjust = await api(
    'POST',
    `/api/admin/users/${p2.user.id}/balance`,
    { action: 'add', amount: 999999, reason: 'hack' },
    p1.token
  );
  assert.equal(forbiddenAdjust.status, 403);

  const ok = await api('GET', '/api/admin/users', undefined, adminToken);
  assert.equal(ok.status, 200);
  assert.ok(ok.data.users.length >= 3);
  // Không trả về password_hash
  assert.ok(ok.data.users.every((u) => u.passwordHash === undefined && u.password_hash === undefined));
});

test('admin cộng / trừ / đặt lại chip, ghi Audit Log và đồng bộ realtime', async () => {
  sock2 = await connectSocket(p2.token);
  const updates = [];
  sock2.on('account:update', (u) => updates.push(u));

  const add = await api(
    'POST',
    `/api/admin/users/${p2.user.id}/balance`,
    { action: 'add', amount: 5000, reason: 'Thưởng sự kiện' },
    adminToken
  );
  assert.equal(add.status, 200);
  assert.equal(add.data.user.balance, 15000);
  assert.equal(add.data.log.amount, 5000);
  assert.equal(add.data.log.balanceBefore, 10000);
  assert.equal(add.data.log.balanceAfter, 15000);

  const sub = await api(
    'POST',
    `/api/admin/users/${p2.user.id}/balance`,
    { action: 'subtract', amount: 2000, reason: 'Khấu trừ test' },
    adminToken
  );
  assert.equal(sub.status, 200);
  assert.equal(sub.data.user.balance, 13000);
  assert.equal(sub.data.log.amount, -2000);

  const set = await api(
    'POST',
    `/api/admin/users/${p2.user.id}/balance`,
    { action: 'set', amount: 12000, reason: 'Đặt lại theo yêu cầu' },
    adminToken
  );
  assert.equal(set.status, 200);
  assert.equal(set.data.user.balance, 12000);
  assert.equal(set.data.log.amount, -1000);

  // Trừ quá số dư bị chặn
  const over = await api(
    'POST',
    `/api/admin/users/${p2.user.id}/balance`,
    { action: 'subtract', amount: 999999, reason: 'Trừ quá số dư' },
    adminToken
  );
  assert.equal(over.status, 400);
  assert.equal(over.data.code, 'INSUFFICIENT_BALANCE');

  // Thiếu lý do bị chặn
  const noReason = await api(
    'POST',
    `/api/admin/users/${p2.user.id}/balance`,
    { action: 'add', amount: 100, reason: '' },
    adminToken
  );
  assert.equal(noReason.status, 400);

  // Người chơi nhận được cập nhật số dư realtime
  await waitFor(() => updates.length >= 3, 3000, 'account:update events');
  assert.equal(updates[updates.length - 1].balance, 12000);

  // Audit log
  const logs = await api('GET', '/api/admin/logs?search=player_two', undefined, adminToken);
  assert.equal(logs.status, 200);
  assert.equal(logs.data.logs.length, 3);
  assert.equal(logs.data.logs[0].action, 'set');
  assert.equal(logs.data.logs[0].balanceAfter, 12000);
  assert.equal(logs.data.logs[0].adminUsername, 'admin');
  assert.equal(logs.data.logs[0].targetUsername, 'player_two');
  assert.equal(logs.data.logs[0].reason, 'Đặt lại theo yêu cầu');

  // Người chơi tự kiểm tra số dư
  const me = await api('GET', '/api/auth/me', undefined, p2.token);
  assert.equal(me.data.user.balance, 12000);
});

test('tạo phòng riêng có mật khẩu, vào phòng, chat và đồng bộ trạng thái', async () => {
  const created = await api(
    'POST',
    '/api/rooms',
    {
      name: 'Bàn Thử Nghiệm',
      smallBlind: 10,
      bigBlind: 20,
      minBuyIn: 1000,
      maxBuyIn: 5000,
      maxSeats: 4,
      password: 'secret-room',
    },
    p1.token
  );
  assert.equal(created.status, 201);
  room = created.data.room;
  assert.equal(room.isPrivate, true);
  assert.equal(room.seatedCount, 0);

  const list = await api('GET', '/api/rooms', undefined, p1.token);
  assert.ok(list.data.rooms.some((r) => r.id === room.id));

  sock1 = await connectSocket(p1.token);

  // Sai mật khẩu
  const wrong = await emitAck(sock1, 'room:subscribe', { roomId: room.id, password: 'nope' });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.code, 'WRONG_PASSWORD');

  const sub1 = await emitAck(sock1, 'room:subscribe', { roomId: room.id, password: 'secret-room' });
  assert.equal(sub1.ok, true);
  assert.equal(sub1.state.id, room.id);
  assert.ok(Array.isArray(sub1.chat));

  const sub2 = await emitAck(sock2, 'room:subscribe', { roomId: room.id, password: 'secret-room' });
  assert.equal(sub2.ok, true);

  // Chat realtime
  const chatPromise = new Promise((resolve) => sock2.once('room:chat', resolve));
  const sent = await emitAck(sock1, 'chat:send', { roomId: room.id, text: 'Chào bàn mới!' });
  assert.equal(sent.ok, true);
  const received = await chatPromise;
  assert.equal(received.text, 'Chào bàn mới!');
  assert.equal(received.displayName, 'Người Chơi 1');
});

test('buy-in, chia bài tự động, ẩn bài tẩy và fold kết thúc ván', async () => {
  // Buy-in vượt số dư / ngoài giới hạn
  const badBuyIn = await emitAck(sock1, 'room:sit', { roomId: room.id, buyIn: 99999 });
  assert.equal(badBuyIn.ok, false);

  const sit1 = await emitAck(sock1, 'room:sit', { roomId: room.id, buyIn: 3000, seatIndex: 0 });
  assert.equal(sit1.ok, true);
  const sit2 = await emitAck(sock2, 'room:sit', { roomId: room.id, buyIn: 2000, seatIndex: 1 });
  assert.equal(sit2.ok, true);

  // Số dư bị trừ đúng bằng buy-in
  const me1 = await api('GET', '/api/auth/me', undefined, p1.token);
  assert.equal(me1.data.user.balance, 10000 - 3000);
  const me2 = await api('GET', '/api/auth/me', undefined, p2.token);
  assert.equal(me2.data.user.balance, 12000 - 2000);

  // Ván tự động bắt đầu sau START_DELAY_MS
  const s1 = await waitForState(sock1, (s) => s.hand && s.hand.handNumber === 1, 4000, 'first hand');
  const s2 = await waitForState(sock2, (s) => s.hand && s.hand.handNumber === 1, 4000, 'first hand (p2)');

  assert.equal(s1.hand.street, 'preflop');
  assert.equal(s1.hand.board.length, 0);
  assert.equal(s1.hand.pot, 30); // SB 10 + BB 20
  assert.equal(s1.seats.filter(Boolean).length, 2);

  // Heads-up: Dealer/SB (seat 0 - p1) đi trước
  assert.equal(s1.hand.dealerSeat, 0);
  assert.equal(s1.hand.currentTurnSeat, 0);

  // Bảo mật bài tẩy: mỗi người chỉ thấy bài của mình
  const seat1InS1 = s1.seats[0];
  const seat2InS1 = s1.seats[1];
  assert.equal(seat1InS1.holeCards.length, 2);
  assert.equal(seat2InS1.holeCards.length, 0, 'p1 không được thấy bài của p2');
  assert.equal(seat2InS1.hasCards, true);
  assert.equal(s1.me.holeCards.length, 2);
  assert.equal(typeof s1.me.handHint, 'string');
  assert.ok(s1.me.handHint.length > 0);

  const seat1InS2 = s2.seats[0];
  const seat2InS2 = s2.seats[1];
  assert.equal(seat1InS2.holeCards.length, 0, 'p2 không được thấy bài của p1');
  assert.equal(seat2InS2.holeCards.length, 2);
  assert.equal(s2.me.holeCards.length, 2);

  // Không có trường nội bộ nào (deck, acted, ...) bị lộ
  const serialized = JSON.stringify(s1);
  assert.equal(serialized.includes('"deck"'), false);
  assert.equal(serialized.includes('"acted"'), false);

  // p1 (đang đến lượt) fold → p2 thắng pot 30 (SB 10 + BB 20; p2 góp 20, lãi 10)
  const act = await emitAck(sock1, 'game:action', { roomId: room.id, action: 'fold' });
  assert.equal(act.ok, true);
  assert.equal(act.handEnded, true);

  const end1 = await waitForState(sock1, (s) => s.lastResult && s.lastResult.handNumber === 1 && !s.hand, 4000, 'hand end');
  const end2 = await waitForState(sock2, (s) => s.lastResult && s.lastResult.handNumber === 1 && !s.hand, 4000, 'hand end p2');

  assert.equal(end1.lastResult.street, 'fold');
  assert.equal(end1.lastResult.winners.length, 1);
  assert.equal(end1.lastResult.winners[0].userId, p2.user.id);
  assert.equal(end1.lastResult.winners[0].amount, 30); // SB 10 + BB 20
  // Bài của người thắng không bị lật khi thắng do fold
  assert.equal(end1.lastResult.winners[0].revealed, false);
  assert.equal(end1.lastResult.winners[0].holeCards.length, 0, 'p1 không thấy bài p2 khi không showdown');
  assert.equal(end1.lastResult.players.find((p) => p.userId === p1.user.id).holeCards.length, 2);
  assert.equal(end1.lastResult.players.find((p) => p.userId === p2.user.id).holeCards.length, 0);

  // p2 thấy bài của chính mình
  assert.equal(end2.lastResult.winners[0].holeCards.length, 2);
  assert.equal(end2.lastResult.players.find((p) => p.userId === p1.user.id).holeCards.length, 0);

  // Stack sau ván: p2 = 2000 - 20 + 30 = 2010, p1 = 3000 - 10 = 2990
  assert.equal(end1.seats[0].stack, 2990);
  assert.equal(end1.seats[1].stack, 2010);

  // Thống kê ván chơi
  const statsWinner = await api('GET', '/api/auth/me', undefined, p2.token);
  assert.equal(statsWinner.data.user.totalHands, 1);
  assert.equal(statsWinner.data.user.handsWon, 1);
  assert.equal(statsWinner.data.user.winRate, 100);
  const statsLoser = await api('GET', '/api/auth/me', undefined, p1.token);
  assert.equal(statsLoser.data.user.totalHands, 1);
  assert.equal(statsLoser.data.user.handsWon, 0);

  // Lịch sử ván & ẩn bài tẩy
  const hist1 = await api('GET', `/api/history?roomId=${room.id}`, undefined, p1.token);
  assert.equal(hist1.status, 200);
  assert.equal(hist1.data.hands.length, 1);
  const handHist = hist1.data.hands[0];
  assert.equal(handHist.handNumber, 1);
  assert.equal(handHist.me.net, -10);
  assert.equal(handHist.summary.players.find((p) => p.userId === p2.user.id).holeCards.length, 0);
  assert.equal(handHist.summary.players.find((p) => p.userId === p1.user.id).holeCards.length, 2);

  // Đứng dậy trước khi ván kế tiếp bắt đầu (NEXT_HAND_DELAY_MS = 900)
  const stand1 = await emitAck(sock1, 'room:stand', { roomId: room.id });
  assert.equal(stand1.ok, true);
  assert.equal(stand1.pending, false);
  const stand2 = await emitAck(sock2, 'room:stand', { roomId: room.id });
  assert.equal(stand2.ok, true);

  const afterStand = await waitForState(sock1, (s) => !s.hand && s.seats.filter(Boolean).length === 0, 3000, 'all stood');
  assert.equal(afterStand.seats.filter(Boolean).length, 0);

  // Chip được hoàn trả đúng: p1 = 7000 + 2990 = 9990; p2 = 10000 + 2010 = 12010
  const bal1 = await api('GET', '/api/auth/me', undefined, p1.token);
  assert.equal(bal1.data.user.balance, 9990);
  const bal2 = await api('GET', '/api/auth/me', undefined, p2.token);
  assert.equal(bal2.data.user.balance, 12010);

  // Bảng xếp hạng
  const lb = await api('GET', '/api/leaderboard', undefined, p1.token);
  assert.equal(lb.status, 200);
  const row2 = lb.data.players.find((p) => p.id === p2.user.id);
  const row1 = lb.data.players.find((p) => p.id === p1.user.id);
  assert.ok(row2.rank < row1.rank, 'p2 nhiều chip hơn nên xếp trên p1');
});

test('đứng dậy giữa ván: hẹn rời sau ván và tự động fold khi đến lượt', async () => {
  // Vào lại phòng và ngồi ghế
  const sub1 = await emitAck(sock1, 'room:subscribe', { roomId: room.id, password: 'secret-room' });
  assert.equal(sub1.ok, true);
  const sub2 = await emitAck(sock2, 'room:subscribe', { roomId: room.id, password: 'secret-room' });
  assert.equal(sub2.ok, true);

  assert.equal((await emitAck(sock1, 'room:sit', { roomId: room.id, buyIn: 1000, seatIndex: 0 })).ok, true);
  assert.equal((await emitAck(sock2, 'room:sit', { roomId: room.id, buyIn: 1000, seatIndex: 1 })).ok, true);

  // Ván 2: Dealer xoay sang seat 1 (p2) → p2 là SB và đi trước preflop
  const s1 = await waitForState(sock1, (s) => s.hand && s.hand.handNumber === 2, 4000, 'second hand');
  assert.equal(s1.hand.dealerSeat, 1);
  assert.equal(s1.hand.currentTurnSeat, 1);

  // p2 call 10 để đến lượt p1 (BB)
  assert.equal((await emitAck(sock2, 'game:action', { roomId: room.id, action: 'call' })).ok, true);
  await waitForState(sock1, (s) => s.hand && s.hand.handNumber === 2 && s.hand.currentTurnSeat === 0, 3000, 'p1 turn');

  // p1 đang đến lượt nhưng yêu cầu đứng dậy → tự động fold và rời sau ván
  const stand = await emitAck(sock1, 'room:stand', { roomId: room.id });
  assert.equal(stand.ok, true);
  assert.equal(stand.pending, true);

  const ended = await waitForState(sock2, (s) => s.lastResult && s.lastResult.handNumber === 2 && !s.hand, 4000, 'hand 2 end');
  assert.equal(ended.lastResult.winners[0].userId, p2.user.id);
  assert.equal(ended.lastResult.totalPot, 40); // 2 × 20
  // p1 đã bị gỡ khỏi ghế và nhận lại chip còn lại (1000 - 20 BB = 980)
  const after = await waitForState(sock2, (s) => s.seats.filter(Boolean).length === 1, 3000, 'p1 removed');
  assert.equal(after.seats[0], null);
  assert.equal(after.seats[1].stack, 1020);
  const bal1 = await api('GET', '/api/auth/me', undefined, p1.token);
  assert.equal(bal1.data.user.balance, 9990 - 1000 + 980);

  // p2 đứng dậy nốt
  const stand2 = await emitAck(sock2, 'room:stand', { roomId: room.id });
  assert.equal(stand2.ok, true);
  await waitForState(sock2, (s) => s.seats.filter(Boolean).length === 0, 3000, 'p2 stood');
});

test('hết giờ tự động Check/Fold và ngắt kết nối tự động Fold', async () => {
  // Rút ngắn thời gian lượt cho test
  const oldTurnTime = config.TURN_TIME_MS;
  config.TURN_TIME_MS = 350;

  try {
    // Vào phòng mới để engine nhận turnTimeMs mới
    const created = await api(
      'POST',
      '/api/rooms',
      { name: 'Bàn Hết Giờ', smallBlind: 5, bigBlind: 10, minBuyIn: 100, maxBuyIn: 1000, maxSeats: 2 },
      p1.token
    );
    assert.equal(created.status, 201);
    const timeoutRoom = created.data.room;

    const sub1 = await emitAck(sock1, 'room:subscribe', { roomId: timeoutRoom.id });
    const sub2 = await emitAck(sock2, 'room:subscribe', { roomId: timeoutRoom.id });
    assert.equal(sub1.ok, true);
    assert.equal(sub2.ok, true);
    assert.equal((await emitAck(sock1, 'room:sit', { roomId: timeoutRoom.id, buyIn: 500 })).ok, true);
    assert.equal((await emitAck(sock2, 'room:sit', { roomId: timeoutRoom.id, buyIn: 500 })).ok, true);

    // p1 (SB) không hành động → hết giờ tự fold
    const ended = await waitForState(sock2, (s) => s.lastResult && s.lastResult.handNumber === 1 && !s.hand, 3000, 'timeout fold');
    assert.equal(ended.lastResult.winners[0].userId, p2.user.id);
    assert.equal(ended.lastResult.players.find((p) => p.userId === p1.user.id).folded, true);

    // Ván 2: p1 disconnect khi đang là lượt của mình → tự fold ngay, giữ ghế tạm thời
    const hand2 = await waitForState(sock2, (s) => s.hand && s.hand.handNumber === 2, 4000, 'hand 2 start');
    const turnSeat = hand2.hand.currentTurnSeat;
    const turnUser = hand2.seats[turnSeat].userId;
    if (turnUser === p1.user.id) {
      sock1.disconnect();
    } else {
      // Nếu p2 đi trước, cho p2 call để đến lượt p1 rồi mới ngắt kết nối
      await emitAck(sock2, 'game:action', { roomId: timeoutRoom.id, action: 'call' });
      await waitForState(sock2, (s) => s.hand && s.hand.handNumber === 2 && s.hand.currentTurnSeat === 0, 2000, 'p1 turn');
      sock1.disconnect();
    }

    const disconnectedFold = await waitForState(
      sock2,
      (s) => s.lastResult && s.lastResult.handNumber === 2 && !s.hand,
      3000,
      'disconnect fold'
    );
    assert.equal(disconnectedFold.lastResult.players.find((p) => p.userId === p1.user.id).folded, true);
    assert.equal(disconnectedFold.lastResult.winners[0].userId, p2.user.id);

    // Ghế của p1 được giữ tạm thời (disconnected) rồi thu hồi sau DISCONNECT_GRACE_MS
    const removed = await waitForState(sock2, (s) => s.seats.filter(Boolean).length === 1, 2500, 'grace expiry');
    assert.equal(removed.seats[0], null);

    await emitAck(sock2, 'room:stand', { roomId: timeoutRoom.id });

    // Kết nối lại socket p1 cho các test sau
    sock1 = await connectSocket(p1.token);
  } finally {
    config.TURN_TIME_MS = oldTurnTime;
  }
});

test('phòng rỗng tự xóa khi mọi người rời đi / mất kết nối quá thời gian giữ ghế', async () => {
  // Tạo phòng với form tối giản (chỉ tên + số ghế) → blind/buy-in mặc định cố định
  const created = await api('POST', '/api/rooms', { name: 'Bàn Tối Giản', maxSeats: 4 }, p1.token);
  assert.equal(created.status, 201);
  const r = created.data.room;
  assert.equal(r.smallBlind, 10);
  assert.equal(r.bigBlind, 20);
  assert.equal(r.minBuyIn, 1000);
  assert.equal(r.maxBuyIn, 4000);
  assert.equal(r.maxSeats, 4);
  assert.equal(r.isPrivate, false);

  // Giá trị gửi tường minh nhưng không hợp lệ vẫn bị từ chối
  const badBlind = await api('POST', '/api/rooms', { name: 'Bàn Lỗi Blind', smallBlind: 10, bigBlind: 25 }, p1.token);
  assert.equal(badBlind.status, 400);
  assert.equal(badBlind.data.code, 'INVALID_BLINDS');

  // Vào xem rồi rời phòng (không ngồi ghế) → phòng không còn ai → tự xóa khỏi DB/lobby
  assert.equal((await emitAck(sock1, 'room:subscribe', { roomId: r.id })).ok, true);
  const leave = await emitAck(sock1, 'room:leave', { roomId: r.id });
  assert.equal(leave.ok, true);
  await waitFor(() => !roomManager.rooms.has(r.id), 3000, 'empty room removed from manager');
  const dbRow = db.prepare('SELECT id FROM rooms WHERE id = ?').get(r.id);
  assert.equal(dbRow, undefined);
  const listAfter = await api('GET', '/api/rooms', undefined, p1.token);
  assert.ok(!listAfter.data.rooms.some((x) => x.id === r.id));

  // Ngồi vào ghế rồi ngắt kết nối → sau DISCONNECT_GRACE_MS ghế bị thu hồi, hoàn chip, phòng tự xóa
  const created2 = await api('POST', '/api/rooms', { name: 'Bàn Ngắt Kết Nối' }, p1.token);
  assert.equal(created2.status, 201);
  const r2 = created2.data.room;
  const meBefore = await api('GET', '/api/auth/me', undefined, p1.token);
  const before2 = meBefore.data.user.balance;

  const temp = await connectSocket(p1.token);
  assert.equal((await emitAck(temp, 'room:subscribe', { roomId: r2.id })).ok, true);
  assert.equal((await emitAck(temp, 'room:sit', { roomId: r2.id, buyIn: 1000 })).ok, true);
  temp.disconnect();

  await waitFor(() => !roomManager.rooms.has(r2.id), 4000, 'disconnected room removed');
  const meAfter = await api('GET', '/api/auth/me', undefined, p1.token);
  assert.equal(meAfter.data.user.balance, before2, 'chip buy-in được hoàn lại khi ghế bị thu hồi');
  const dbRow2 = db.prepare('SELECT id FROM rooms WHERE id = ?').get(r2.id);
  assert.equal(dbRow2, undefined);
});

test('AFK hết giờ liên tiếp: tự Check/Fold, gắn nhãn AFK và tự rời ghế sau 2 ván', async () => {
  assert.ok(config.AFK_LEAVE_AFTER >= 2);
  const oldTurnTime = config.TURN_TIME_MS;
  config.TURN_TIME_MS = 300;

  try {
    const created = await api('POST', '/api/rooms', { name: 'Bàn AFK', maxSeats: 2 }, p1.token);
    assert.equal(created.status, 201);
    const afkRoom = created.data.room;
    assert.equal((await emitAck(sock1, 'room:subscribe', { roomId: afkRoom.id })).ok, true);
    assert.equal((await emitAck(sock2, 'room:subscribe', { roomId: afkRoom.id })).ok, true);

    const me0 = await api('GET', '/api/auth/me', undefined, p1.token);
    const p1Before = me0.data.user.balance;
    assert.equal((await emitAck(sock1, 'room:sit', { roomId: afkRoom.id, buyIn: 1000, seatIndex: 0 })).ok, true);
    assert.equal((await emitAck(sock2, 'room:sit', { roomId: afkRoom.id, buyIn: 1000, seatIndex: 1 })).ok, true);

    // Ván 1: p1 (SB) không phản hồi → tự fold; cuối ván p1 bị gắn nhãn AFK + 1 strike
    const ended1 = await waitForState(
      sock2,
      (s) => s.lastResult && s.lastResult.handNumber === 1 && !s.hand,
      4000,
      'hand 1 timeout end'
    );
    assert.equal(ended1.lastResult.winners[0].userId, p2.user.id);
    assert.equal(ended1.seats[0].afk, true);
    assert.equal(ended1.seats[0].afkStrikes, 1);

    // Ván 2: p2 (SB) chủ động call/check; p1 tiếp tục hết giờ (auto Check khi không phải theo cược)
    // → cuối ván p1 đủ 2 strike → tự động rời ghế và được hoàn chip còn lại
    const acted = new Set();
    let finished = false;
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      const st = latest(sock2);
      if (st && st.lastResult && st.lastResult.handNumber === 2 && !st.hand) {
        finished = true;
        break;
      }
      if (st && st.hand && st.hand.handNumber === 2 && st.hand.currentTurnSeat === 1 && st.me && st.me.legalActions) {
        const key = `${st.hand.street}:${st.hand.board.length}:${st.hand.currentBet}:${st.hand.turnDeadline}`;
        if (!acted.has(key)) {
          acted.add(key);
          const legal = st.me.legalActions;
          await emitAck(sock2, 'game:action', { roomId: afkRoom.id, action: legal.canCheck ? 'check' : 'call' });
        }
      }
      await new Promise((res) => setTimeout(res, 12));
    }
    assert.equal(finished, true, 'ván 2 phải kết thúc');
    const after2 = await waitForState(
      sock2,
      (s) => !s.hand && s.lastResult && s.lastResult.handNumber === 2 && s.seats[0] === null,
      3000,
      'AFK player auto removed'
    );
    assert.ok(after2.seats[1], 'p2 vẫn ngồi ghế');
    assert.equal(after2.seats[0], null, 'p1 bị gỡ khỏi ghế sau 2 ván AFK liên tiếp');

    // Chip còn lại của p1 được hoàn về số dư: balance = trước + net ván 1 + net ván 2
    const p1H1 = ended1.lastResult.players.find((x) => x.userId === p1.user.id);
    const p1H2 = after2.lastResult.players.find((x) => x.userId === p1.user.id);
    assert.equal(p1H1.net, -10, 'ván 1: p1 mất SB 10');
    const meEnd = await api('GET', '/api/auth/me', undefined, p1.token);
    assert.equal(meEnd.data.user.balance, p1Before + p1H1.net + p1H2.net);

    // Dọn dẹp: p2 rời phòng
    await emitAck(sock2, 'room:leave', { roomId: afkRoom.id });
    await emitAck(sock1, 'room:leave', { roomId: afkRoom.id });
    await waitFor(() => !roomManager.rooms.has(afkRoom.id), 3000, 'afk room removed after all left');
  } finally {
    config.TURN_TIME_MS = oldTurnTime;
  }
});

test('admin khóa / mở khóa, reset mật khẩu và vô hiệu hóa phiên cũ', async () => {
  // Khóa p2
  const lock = await api('PATCH', `/api/admin/users/${p2.user.id}/lock`, { locked: true }, adminToken);
  assert.equal(lock.status, 200);
  assert.equal(lock.data.user.isLocked, true);

  // Token cũ của p2 bị vô hiệu hóa
  const meLocked = await api('GET', '/api/auth/me', undefined, p2.token);
  assert.equal(meLocked.status, 401);
  const loginLocked = await api('POST', '/api/auth/login', { identifier: 'player_two', password: 'Player2#123' });
  assert.equal(loginLocked.status, 403);
  assert.equal(loginLocked.data.code, 'LOCKED');

  // Mở khóa
  const unlock = await api('PATCH', `/api/admin/users/${p2.user.id}/lock`, { locked: false }, adminToken);
  assert.equal(unlock.status, 200);
  assert.equal(unlock.data.user.isLocked, false);

  // Token cũ vẫn không dùng được sau khi mở khóa → phải đăng nhập lại
  assert.equal((await api('GET', '/api/auth/me', undefined, p2.token)).status, 401);
  const relogin = await api('POST', '/api/auth/login', { identifier: 'player_two', password: 'Player2#123' });
  assert.equal(relogin.status, 200);
  p2.token = relogin.data.token;

  // Reset mật khẩu
  const reset = await api(
    'POST',
    `/api/admin/users/${p2.user.id}/reset-password`,
    { newPassword: 'NewPass#456' },
    adminToken
  );
  assert.equal(reset.status, 200);
  assert.equal((await api('POST', '/api/auth/login', { identifier: 'player_two', password: 'Player2#123' })).status, 401);
  const newLogin = await api('POST', '/api/auth/login', { identifier: 'player_two', password: 'NewPass#456' });
  assert.equal(newLogin.status, 200);
  p2.token = newLogin.data.token;

  // Admin không thể tự khóa chính mình
  const selfLock = await api('PATCH', `/api/admin/users/${adminUser.id}/lock`, { locked: true }, adminToken);
  assert.equal(selfLock.status, 400);
  assert.equal(selfLock.data.code, 'SELF_LOCK');

  // Thống kê & phòng đang hoạt động
  // (Phòng rỗng không còn người thực tế sẽ tự bị xóa → tạo mới 2 phòng để kiểm tra danh sách admin.)
  // Form tối giản: chỉ gửi tên phòng → blind/buy-in/số ghế lấy mặc định cố định.
  const minA = await api('POST', '/api/rooms', { name: 'Phòng Quản Trị A' }, adminToken);
  assert.equal(minA.status, 201);
  assert.equal(minA.data.room.smallBlind, config.ROOM_DEFAULTS.smallBlind);
  assert.equal(minA.data.room.bigBlind, config.ROOM_DEFAULTS.bigBlind);
  assert.equal(minA.data.room.minBuyIn, config.ROOM_DEFAULTS.minBuyIn);
  assert.equal(minA.data.room.maxBuyIn, config.ROOM_DEFAULTS.maxBuyIn);
  assert.equal(minA.data.room.maxSeats, 6);
  const minB = await api('POST', '/api/rooms', { name: 'Phòng Quản Trị B', maxSeats: 4 }, adminToken);
  assert.equal(minB.status, 201);
  assert.equal(minB.data.room.maxSeats, 4);

  const stats = await api('GET', '/api/admin/stats', undefined, adminToken);
  assert.equal(stats.status, 200);
  assert.ok(stats.data.totalPlayers >= 2);
  assert.ok(stats.data.totalHands >= 3);
  const rooms = await api('GET', '/api/admin/rooms', undefined, adminToken);
  assert.equal(rooms.status, 200);
  assert.ok(rooms.data.rooms.length >= 2);
});

test('đợt 2: buy-in tự chọn, reset ALL-IN ván mới, lịch sử/thống kê không trùng và avatar đồng bộ', async () => {
  const reg = async (username) => {
    const r = await api('POST', '/api/auth/register', {
      username,
      password: 'T2Pass#123',
      displayName: username.toUpperCase(),
    });
    assert.equal(r.status, 201);
    return { token: r.data.token, user: r.data.user };
  };
  const A = await reg('t2a');
  const B = await reg('t2b');
  const C = await reg('t2c');
  assert.equal(A.user.balance, 10000);

  const created = await api('POST', '/api/rooms', { name: 'Bàn Đợt 2', maxSeats: 3 }, A.token);
  assert.equal(created.status, 201);
  const r2 = created.data.room;
  assert.equal(r2.smallBlind, 10);
  assert.equal(r2.bigBlind, 20);
  assert.equal(r2.maxSeats, 3);

  const sa = await connectSocket(A.token);
  const sb = await connectSocket(B.token);
  const sc = await connectSocket(C.token);
  try {
    for (const [sock] of [[sa], [sb], [sc]]) {
      const sub = await emitAck(sock, 'room:subscribe', { roomId: r2.id });
      assert.equal(sub.ok, true);
    }

    // ---- Bỏ giới hạn buy-in: chỉ cần số nguyên dương và ≤ số dư hiện có ----
    assert.equal((await emitAck(sa, 'room:sit', { roomId: r2.id, buyIn: 0 })).ok, false);
    assert.equal((await emitAck(sa, 'room:sit', { roomId: r2.id, buyIn: -5 })).ok, false);
    const over = await emitAck(sa, 'room:sit', { roomId: r2.id, buyIn: 10001 });
    assert.equal(over.ok, false);
    assert.equal(over.code, 'INSUFFICIENT_BALANCE');

    // 5 chip (nhỏ hơn mức tối thiểu cũ 1.000) vẫn ngồi được
    const tiny = await emitAck(sa, 'room:sit', { roomId: r2.id, buyIn: 5, seatIndex: 0 });
    assert.equal(tiny.ok, true);
    await waitForState(sa, (s) => s.seats[0] && s.seats[0].stack === 5, 2000, 'tiny sit');
    let meA = await api('GET', '/api/auth/me', undefined, A.token);
    assert.equal(meA.data.user.balance, 9995);
    assert.equal((await emitAck(sa, 'room:stand', { roomId: r2.id })).ok, true);
    await waitForState(sa, (s) => s.seats.every((p) => !p), 2000, 'stand tiny');
    meA = await api('GET', '/api/auth/me', undefined, A.token);
    assert.equal(meA.data.user.balance, 10000);

    // Buy-in toàn bộ số dư hiện có
    const allBal = await emitAck(sa, 'room:sit', { roomId: r2.id, buyIn: 10000, seatIndex: 0 });
    assert.equal(allBal.ok, true);
    meA = await api('GET', '/api/auth/me', undefined, A.token);
    assert.equal(meA.data.user.balance, 0);
    assert.equal((await emitAck(sa, 'room:stand', { roomId: r2.id })).ok, true);
    await waitForState(sa, (s) => s.seats.every((p) => !p), 2000, 'stand all');
    meA = await api('GET', '/api/auth/me', undefined, A.token);
    assert.equal(meA.data.user.balance, 10000);

    // ---- Vào bàn thật: A 3.000, B 3.000, C 100 (C sẽ all-in) ----
    assert.equal((await emitAck(sa, 'room:sit', { roomId: r2.id, buyIn: 3000, seatIndex: 0 })).ok, true);
    assert.equal((await emitAck(sb, 'room:sit', { roomId: r2.id, buyIn: 3000, seatIndex: 1 })).ok, true);
    assert.equal((await emitAck(sc, 'room:sit', { roomId: r2.id, buyIn: 100, seatIndex: 2 })).ok, true);

    const h1 = await waitForState(sa, (s) => s.hand && s.hand.handNumber === 1, 4000, 'hand 1 start');
    assert.equal(h1.hand.currentTurnSeat, 0);
    assert.equal((await emitAck(sa, 'game:action', { roomId: r2.id, action: 'raise', amount: 100 })).ok, true);
    assert.equal((await emitAck(sb, 'game:action', { roomId: r2.id, action: 'call' })).ok, true);
    assert.equal((await emitAck(sc, 'game:action', { roomId: r2.id, action: 'allin' })).ok, true);
    await waitForState(sa, (s) => s.hand && s.hand.street === 'flop', 3000, 'flop');

    // Check hết flop/turn/river: B (trái dealer) rồi A
    for (const sock of [sb, sa, sb, sa, sb, sa]) {
      const chk = await emitAck(sock, 'game:action', { roomId: r2.id, action: 'check' });
      assert.equal(chk.ok, true, 'check hợp lệ');
    }
    const end1 = await waitForState(sa, (s) => s.lastResult && s.lastResult.handNumber === 1 && !s.hand, 4000, 'hand 1 end');
    const lr1 = end1.lastResult;
    assert.equal(lr1.street, 'showdown');
    assert.ok(lr1.handId && lr1.handId.startsWith(`r${r2.id}-h1-`));
    assert.ok(lr1.winners.length >= 1);
    for (const w of lr1.winners) {
      assert.ok(w.uid && w.userId && w.username && w.displayName, 'winner đủ uid/userId/username/displayName');
      assert.equal(typeof w.amountWon, 'number');
      assert.ok(w.amountWon > 0);
      assert.equal(w.amount, w.amountWon);
    }
    assert.equal(lr1.winners.reduce((sum, w) => sum + w.amountWon, 0), lr1.totalPot);

    // Cờ all-in/cược đã được dọn ngay khi kết thúc ván
    for (const seat of end1.seats.filter(Boolean)) {
      assert.equal(seat.allIn, false);
      assert.equal(seat.inHand, false);
      assert.equal(seat.bet, 0);
      assert.equal(seat.committed, 0);
    }

    // Ván 2 tự bắt đầu — không ai bị kẹt ALL-IN / cược cũ / nhãn cũ từ ván 1
    const h2 = await waitForState(sa, (s) => s.hand && s.hand.handNumber === 2, 5000, 'hand 2 start');
    for (const seat of h2.seats.filter(Boolean)) {
      assert.equal(seat.allIn, false);
      assert.equal(seat.folded, false);
      // Chỉ được phép có nhãn blind của ván mới (SB/BB) hoặc null — không sót 'allin'/'call'/'raise' cũ
      assert.ok(seat.lastAction === null || seat.lastAction === 'SB' || seat.lastAction === 'BB', `lastAction=${seat.lastAction}`);
    }
    assert.equal(h2.hand.pot, 30);
    assert.ok(h2.hand.currentTurnSeat !== null);

    // ---- Lịch sử ván 1: đủ handId, thời gian, board, pot, winners ----
    const hist = await api('GET', `/api/history?roomId=${r2.id}`, undefined, A.token);
    assert.equal(hist.status, 200);
    assert.equal(hist.data.hands.length, 1);
    const hh = hist.data.hands[0];
    assert.equal(hh.handId, lr1.handId);
    assert.equal(hh.roomName, 'Bàn Đợt 2');
    assert.equal(hh.pot, lr1.totalPot);
    assert.deepEqual(hh.board, lr1.board);
    assert.ok(hh.startedAt && hh.endedAt);
    assert.ok(hh.summary.winners.length >= 1);
    for (const w of hh.summary.winners) {
      assert.ok(w.uid && w.username && w.displayName);
      assert.equal(typeof w.amountWon, 'number');
    }
    assert.ok(hh.me && typeof hh.me.net === 'number');

    // ---- Thống kê: gamesPlayed/gamesWon + alias totalHands/handsWon + winRate số nguyên ----
    const winnerIds = new Set(lr1.winners.map((w) => String(w.userId)));
    for (const P of [A, B, C]) {
      const st = await api('GET', '/api/auth/me', undefined, P.token);
      assert.equal(st.data.user.totalHands, 1);
      assert.equal(st.data.user.gamesPlayed, 1);
      assert.equal(st.data.user.gamesWon, st.data.user.handsWon);
      assert.equal(st.data.user.handsWon, winnerIds.has(String(P.user.id)) ? 1 : 0);
      assert.equal(st.data.user.winRate, winnerIds.has(String(P.user.id)) ? 100 : 0);
    }

    // Chèn trùng handId bị unique index bỏ qua (changes = 0) → không cộng thống kê lần 2
    const { stmts } = require('../src/db');
    const dupInfo = stmts.insertHand.run(
      lr1.handId,
      r2.id,
      1,
      'Bàn Đợt 2',
      JSON.stringify(lr1),
      lr1.totalPot,
      JSON.stringify(lr1.board),
      lr1.startedAt,
      lr1.endedAt
    );
    assert.equal(Number(dupInfo.changes), 0);
    const stAgain = await api('GET', '/api/auth/me', undefined, A.token);
    assert.equal(stAgain.data.user.totalHands, 1);

    // ---- Avatar: validate + đồng bộ sang ghế đang ngồi + sảnh ----
    const badUrl = await api('PATCH', '/api/auth/me', { displayName: 'T2A', avatar: 'javascript:alert(1)' }, A.token);
    assert.equal(badUrl.status, 400);
    assert.equal(badUrl.data.code, 'INVALID_AVATAR');
    const fakePng = `data:image/png;base64,${Buffer.from('hello world, not a png').toString('base64')}`;
    const badMagic = await api('PATCH', '/api/auth/me', { displayName: 'T2A', avatar: fakePng }, A.token);
    assert.equal(badMagic.status, 400);
    assert.equal(badMagic.data.code, 'INVALID_AVATAR');
    const tooBig = `data:image/jpeg;base64,${Buffer.alloc(160 * 1024, 1).toString('base64')}`;
    const bigRes = await api('PATCH', '/api/auth/me', { displayName: 'T2A', avatar: tooBig }, A.token);
    assert.equal(bigRes.status, 400);
    assert.equal(bigRes.data.code, 'INVALID_AVATAR');

    // URL ảnh hợp lệ → cập nhật DB + ghế + sảnh
    const urlAvatar = 'https://example.com/avatar-a.png';
    const patchUrl = await api('PATCH', '/api/auth/me', { displayName: 'T2A Mới', avatar: urlAvatar }, A.token);
    assert.equal(patchUrl.status, 200);
    assert.equal(patchUrl.data.user.avatar, urlAvatar);
    assert.equal(patchUrl.data.user.displayName, 'T2A Mới');
    const synced = await waitForState(
      sb,
      (s) => {
        const seat = s.seats.find((p) => p && p.userId === A.user.id);
        return seat && seat.avatar === urlAvatar && seat.displayName === 'T2A Mới' ? s : null;
      },
      3000,
      'avatar sync to seat'
    );
    assert.ok(synced);
    const lobby = await api('GET', '/api/rooms', undefined, B.token);
    const lobbyRoom = lobby.data.rooms.find((r) => r.id === r2.id);
    assert.ok(lobbyRoom && lobbyRoom.seatedAvatars.includes(urlAvatar));

    // Data URL JPEG hợp lệ (có magic bytes) → lưu và đồng bộ
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0]);
    const dataAvatar = `data:image/jpeg;base64,${jpegBytes.toString('base64')}`;
    const patchData = await api('PATCH', '/api/auth/me', { displayName: 'T2A Mới', avatar: dataAvatar }, A.token);
    assert.equal(patchData.status, 200);
    assert.equal(patchData.data.user.avatar, dataAvatar);
    await waitForState(
      sb,
      (s) => {
        const seat = s.seats.find((p) => p && p.userId === A.user.id);
        return seat && seat.avatar === dataAvatar ? s : null;
      },
      3000,
      'data avatar sync to seat'
    );
    // PATCH không gửi avatar → giữ nguyên avatar cũ
    const keep = await api('PATCH', '/api/auth/me', { displayName: 'T2A Mới 2' }, A.token);
    assert.equal(keep.status, 200);
    assert.equal(keep.data.user.avatar, dataAvatar);
    assert.equal(keep.data.user.displayName, 'T2A Mới 2');
  } finally {
    sa.disconnect();
    sb.disconnect();
    sc.disconnect();
  }
});

test('đợt 2: thắng do fold vẫn ghi winners; winRate làm tròn đúng và khớp Bảng xếp hạng', async () => {
  const reg = async (username) => {
    const r = await api('POST', '/api/auth/register', {
      username,
      password: 'T2Pass#123',
      displayName: username.toUpperCase(),
    });
    assert.equal(r.status, 201);
    return { token: r.data.token, user: r.data.user };
  };
  const D = await reg('t2d');
  const E = await reg('t2e');
  const created = await api('POST', '/api/rooms', { name: 'Bàn Fold', maxSeats: 2 }, D.token);
  const r3 = created.data.room;
  const sd = await connectSocket(D.token);
  const se = await connectSocket(E.token);
  try {
    assert.equal((await emitAck(sd, 'room:subscribe', { roomId: r3.id })).ok, true);
    assert.equal((await emitAck(se, 'room:subscribe', { roomId: r3.id })).ok, true);
    assert.equal((await emitAck(sd, 'room:sit', { roomId: r3.id, buyIn: 1000, seatIndex: 0 })).ok, true);
    assert.equal((await emitAck(se, 'room:sit', { roomId: r3.id, buyIn: 1000, seatIndex: 1 })).ok, true);

    // Ván 1: D (dealer/SB) fold → E thắng do fold
    await waitForState(sd, (s) => s.hand && s.hand.handNumber === 1, 4000, 'fold hand 1');
    assert.equal((await emitAck(sd, 'game:action', { roomId: r3.id, action: 'fold' })).ok, true);
    const end1 = await waitForState(sd, (s) => s.lastResult && s.lastResult.handNumber === 1 && !s.hand, 4000, 'fold end 1');
    assert.equal(end1.lastResult.street, 'fold');
    assert.equal(end1.lastResult.winners.length, 1);
    assert.equal(end1.lastResult.winners[0].uid, E.user.id);
    assert.equal(end1.lastResult.winners[0].username, 't2e');
    assert.equal(end1.lastResult.winners[0].amountWon, 30);
    assert.equal(end1.lastResult.winners[0].handName, null);

    const histE = await api('GET', `/api/history?roomId=${r3.id}`, undefined, E.token);
    assert.equal(histE.data.hands.length, 1);
    assert.equal(histE.data.hands[0].summary.winners[0].displayName, 'T2E');
    assert.equal(histE.data.hands[0].summary.winners[0].amountWon, 30);
    assert.equal(histE.data.hands[0].me.net, 10);
    const histD = await api('GET', `/api/history?roomId=${r3.id}`, undefined, D.token);
    assert.equal(histD.data.hands[0].me.net, -10);

    // Ván 2: dealer xoay sang seat 1 (E đi trước) → E fold, D thắng
    await waitForState(sd, (s) => s.hand && s.hand.handNumber === 2, 5000, 'fold hand 2');
    assert.equal((await emitAck(se, 'game:action', { roomId: r3.id, action: 'fold' })).ok, true);
    const end2 = await waitForState(sd, (s) => s.lastResult && s.lastResult.handNumber === 2 && !s.hand, 4000, 'fold end 2');
    assert.equal(end2.lastResult.winners[0].uid, D.user.id);
    assert.equal(end2.lastResult.winners[0].amountWon, 30);

    // Mỗi người 2 ván, 1 thắng → winRate = 50 (số nguyên)
    for (const P of [D, E]) {
      const st = await api('GET', '/api/auth/me', undefined, P.token);
      assert.equal(st.data.user.totalHands, 2);
      assert.equal(st.data.user.gamesPlayed, 2);
      assert.equal(st.data.user.handsWon, 1);
      assert.equal(st.data.user.gamesWon, 1);
      assert.equal(st.data.user.winRate, 50);
    }
    const lb = await api('GET', '/api/leaderboard', undefined, D.token);
    for (const P of [D, E]) {
      const row = lb.data.players.find((p) => p.id === P.user.id);
      assert.ok(row);
      assert.equal(row.totalHands, 2);
      assert.equal(row.handsWon, 1);
      assert.equal(row.winRate, 50);
      assert.equal(typeof row.winRate, 'number');
    }
  } finally {
    sd.disconnect();
    se.disconnect();
  }
});

test('cấu hình công khai /api/config và CORS cho GitHub Pages', async () => {
  // /api/config không cần đăng nhập, không lộ bí mật
  const cfg = await api('GET', '/api/config');
  assert.equal(cfg.status, 200);
  assert.equal(cfg.data.name, 'Poker Arena');
  assert.equal(typeof cfg.data.rtdbEnabled, 'boolean');
  assert.equal(cfg.data.rtdbUrl, null); // test không cấu hình RTDB
  assert.equal(cfg.data.JWT_SECRET, undefined);

  // Origin GitHub Pages được phép
  const allowed = await fetch(baseUrl + '/api/config', {
    headers: { Origin: 'https://thahv-code.github.io' },
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://thahv-code.github.io');

  // Origin lạ không nhận được header CORS
  const blocked = await fetch(baseUrl + '/api/config', {
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(blocked.headers.get('access-control-allow-origin'), null);

  // Preflight cho Authorization + JSON
  const preflight = await fetch(baseUrl + '/api/auth/login', {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://thahv-code.github.io',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type,authorization',
    },
  });
  assert.ok(preflight.status === 204 || preflight.status === 200);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://thahv-code.github.io');
  const allowHeaders = (preflight.headers.get('access-control-allow-headers') || '').toLowerCase();
  assert.ok(allowHeaders.includes('authorization'));
  assert.ok(allowHeaders.includes('content-type'));
});
