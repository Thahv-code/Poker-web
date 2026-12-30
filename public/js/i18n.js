/**
 * Lớp i18n tối giản, sẵn sàng mở rộng song ngữ.
 * - Ngôn ngữ mặc định: Tiếng Việt ('vi').
 * - Thêm bản dịch tiếng Anh vào `dictionaries.en` và gọi I18n.setLang('en') khi cần.
 * - Có thể dùng thuộc tính data-i18n trên HTML hoặc gọi I18n.t('key') trong JS.
 */
(function () {
  'use strict';

  const dictionaries = {
    vi: {
      'brand.tagline': 'Texas Hold’em Online',
      'nav.lobby': 'Sảnh chờ',
      'nav.history': 'Lịch sử',
      'nav.leaderboard': 'Xếp hạng',
      'nav.admin': 'Quản trị',
      'nav.profile': 'Hồ sơ',
      'nav.logout': 'Đăng xuất',
      'lobby.title': 'Sảnh chờ Poker',
      'lobby.createRoom': 'Tạo bàn mới',
      'action.fold': 'Úp bài',
      'action.check': 'Xem',
      'action.call': 'Theo',
      'action.raise': 'Tố',
      'action.bet': 'Cược',
      'action.allin': 'Tất tay',
      'action.stand': 'Đứng dậy',
      'action.leave': 'Rời bàn',
      'action.sit': 'Ngồi chơi',
      'phase.preflop': 'Pre-Flop',
      'phase.flop': 'Flop',
      'phase.turn': 'Turn',
      'phase.river': 'River',
      'phase.showdown': 'Showdown',
      'phase.waiting': 'Đang chờ',
      'status.waiting': 'Đang chờ',
      'status.playing': 'Đang chơi',
      'common.online': 'Đang online',
      'common.offline': 'Offline',
    },
    en: {
      'brand.tagline': 'Texas Hold’em Online',
      'nav.lobby': 'Lobby',
      'nav.history': 'History',
      'nav.leaderboard': 'Leaderboard',
      'nav.admin': 'Admin',
      'nav.profile': 'Profile',
      'nav.logout': 'Sign out',
      'lobby.title': 'Poker Lobby',
      'lobby.createRoom': 'Create table',
      'action.fold': 'Fold',
      'action.check': 'Check',
      'action.call': 'Call',
      'action.raise': 'Raise',
      'action.bet': 'Bet',
      'action.allin': 'All-in',
      'action.stand': 'Stand up',
      'action.leave': 'Leave',
      'action.sit': 'Sit down',
      'phase.preflop': 'Pre-Flop',
      'phase.flop': 'Flop',
      'phase.turn': 'Turn',
      'phase.river': 'River',
      'phase.showdown': 'Showdown',
      'phase.waiting': 'Waiting',
      'status.waiting': 'Waiting',
      'status.playing': 'Playing',
      'common.online': 'Online',
      'common.offline': 'Offline',
    },
  };

  let current = 'vi';
  try {
    const saved = localStorage.getItem('poker_lang');
    if (saved && dictionaries[saved]) current = saved;
  } catch (_) {
    // localStorage có thể bị chặn
  }

  function t(key, vars) {
    const dict = dictionaries[current] || dictionaries.vi;
    let text = dict[key] ?? dictionaries.vi[key] ?? key;
    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
      }
    }
    return text;
  }

  function apply(root) {
    const scope = root || document;
    scope.querySelectorAll('[data-i18n]').forEach((el) => {
      el.textContent = t(el.getAttribute('data-i18n'));
    });
    scope.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      el.setAttribute('placeholder', t(el.getAttribute('data-i18n-placeholder')));
    });
  }

  function setLang(lang) {
    if (!dictionaries[lang]) return;
    current = lang;
    try {
      localStorage.setItem('poker_lang', lang);
    } catch (_) {
      // bỏ qua
    }
    document.documentElement.lang = lang;
    apply(document);
  }

  window.I18n = {
    t,
    apply,
    setLang,
    getLang: () => current,
    languages: Object.keys(dictionaries),
  };
})();
