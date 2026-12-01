/**
 * Дата из человеческой фразы: «за 28 ноября», «28.11», «вчера», «01.12.2026».
 *
 * Нужна в двух местах:
 *   • подпись к загруженному файлу («проведи за 30 ноября») — чтобы импорт
 *     лёг на нужную дату, а не на сегодня;
 *   • правка даты у существующей записи («📅 Дата» в меню правки).
 *
 * Раньше провести операцию задним числом было нельзя вообще: дата всегда
 * бралась как new Date() в момент записи.
 */

// Точные формы, а не основы слова. Основа 'ма' для мая ловила «2 магазина» как
// 2 мая, 'март' ловил «мартини». Пока разбор даты применялся только к явному
// вводу даты, это было неважно; теперь он применяется к тексту операции.
const MONTHS = [
  [['январь', 'января', 'январе'], 1],
  [['февраль', 'февраля', 'феврале'], 2],
  [['март', 'марта', 'марте'], 3],
  [['апрель', 'апреля', 'апреле'], 4],
  [['май', 'мая', 'мае'], 5],
  [['июнь', 'июня', 'июне'], 6],
  [['июль', 'июля', 'июле'], 7],
  [['август', 'августа', 'августе'], 8],
  [['сентябрь', 'сентября', 'сентябре'], 9],
  [['октябрь', 'октября', 'октябре'], 10],
  [['ноябрь', 'ноября', 'ноябре'], 11],
  [['декабрь', 'декабря', 'декабре'], 12]
];

/** Номер месяца по слову целиком, иначе null. */
function monthFromWord(word) {
  const normalized = String(word || '').toLowerCase().replace(/ё/g, 'е');
  for (const [forms, month] of MONTHS) {
    if (forms.includes(normalized)) return month;
  }
  return null;
}

const MONTH_LABELS = [
  'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'
];

function toIso(date) {
  return date.toISOString().slice(0, 10);
}

function utc(year, month, day) {
  return new Date(Date.UTC(year, month - 1, day));
}

function isRealDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = utc(year, month, day);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/**
 * @param {string} input          фраза пользователя
 * @param {Date}   [now]
 * @param {object} [options]
 * @param {number} [options.maxFutureDays]  насколько далеко в будущее пускать (по умолчанию 1)
 * @returns {string|null} дата в формате YYYY-MM-DD
 */
function parseDateHint(input, now = new Date(), options = {}) {
  const maxFutureDays = options.maxFutureDays === undefined ? 1 : options.maxFutureDays;
  const text = String(input || '').toLowerCase().replace(/ё/g, 'е').trim();
  if (!text) return null;

  const today = new Date(`${toIso(now)}T00:00:00Z`);
  const shiftDays = (days) => toIso(utc(today.getUTCFullYear(), today.getUTCMonth() + 1, today.getUTCDate() + days));

  const accept = (iso) => {
    if (!iso) return null;
    const diff = Math.round((new Date(`${iso}T00:00:00Z`) - today) / 86400000);
    if (diff > maxFutureDays) return null;
    if (diff < -3650) return null;
    return iso;
  };

  // Границы слова задаём через \p{L}: JS-овский \b работает только с латиницей,
  // поэтому /\bвчера\b/ никогда не срабатывал бы на кириллице.
  const word = (stem) => new RegExp(`(?<![\\p{L}])${stem}(?![\\p{L}])`, 'u');

  const stem = (value) => new RegExp(`(?<![\\p{L}])${value}`, 'u');

  if (stem('позавчера').test(text) || stem('позавчерашн').test(text)) return shiftDays(-2);
  if (word('сегодня').test(text) || stem('сегодняшн').test(text) || word('today').test(text)) return shiftDays(0);
  if (word('вчера').test(text) || stem('вчерашн').test(text) || word('yesterday').test(text)) return shiftDays(-1);

  const daysAgo = text.match(/(\d+)\s*(?:дн|день|дня|дней)\w*\s*назад/);
  if (daysAgo) return accept(shiftDays(-Number(daysAgo[1])));

  // ISO: 2026-12-01
  const iso = text.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    const [, year, month, day] = iso.map(Number);
    if (isRealDate(year, month, day)) return accept(toIso(utc(year, month, day)));
  }

  // 01.12.2026, 1/12/26, 28.11
  const numeric = text.match(/(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?/);
  // «28.11» без года неотличимо от суммы «4.5» или «15.5». В тексте операции
  // такую запись принимаем только с предлогом: «за 28.11», «от 28.11».
  const numericAllowed = numeric && (
    Boolean(numeric[3])
    || !options.numericNeedsMarker
    || /(?:^|[^\p{L}])(?:за|от|на|число|числом|датой)\s*$/u.test(text.slice(0, numeric.index))
  );
  if (numeric && numericAllowed) {
    const day = Number(numeric[1]);
    const month = Number(numeric[2]);
    let year;
    if (numeric[3]) {
      year = numeric[3].length === 2 ? 2000 + Number(numeric[3]) : Number(numeric[3]);
    } else {
      year = today.getUTCFullYear();
      // «28.11» в начале декабря — это ноябрь того же года; «30.12» в январе — прошлый год.
      const candidate = isRealDate(year, month, day) ? utc(year, month, day) : null;
      if (candidate && (candidate - today) / 86400000 > maxFutureDays) year -= 1;
    }
    if (isRealDate(year, month, day)) return accept(toIso(utc(year, month, day)));
  }

  // «28 ноября», «за 1 декабря 2025»
  const words = text.match(/(\d{1,2})\s+([а-я]+)(?:\s+(\d{4}))?/);
  if (words) {
    const day = Number(words[1]);
    const monthWord = words[2];
    const month = monthFromWord(monthWord);
    if (month) {
      let year = words[3] ? Number(words[3]) : today.getUTCFullYear();
      if (!words[3] && isRealDate(year, month, day)) {
        const candidate = utc(year, month, day);
        if ((candidate - today) / 86400000 > maxFutureDays) year -= 1;
      }
      if (isRealDate(year, month, day)) return accept(toIso(utc(year, month, day)));
    }
  }

  return null;
}

/** 2026-11-28 → «28 ноября 2026» */
function formatDateHuman(iso) {
  const match = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return String(iso || '');
  const [, year, month, day] = match;
  return `${Number(day)} ${MONTH_LABELS[Number(month) - 1]} ${year}`;
}

/**
 * Дата проведения операции: из фразы, иначе сегодня.
 *
 * Строгий режим по умолчанию: в тексте операции «кофе 4.5» не должно читаться
 * как 4 мая. Относительные слова, «28 ноября», ISO и дата с годом работают.
 */
function operationDate(text, now = new Date()) {
  const hint = parseDateHint(text, now, { numericNeedsMarker: true });
  return hint || new Date(now).toISOString().slice(0, 10);
}

/** 2026-11-30 → «30.11.2026», как в подтверждениях бота. */
function formatDateShort(iso) {
  const match = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? `${match[3]}.${match[2]}.${match[1]}` : String(iso || '');
}

module.exports = {
  parseDateHint,
  formatDateHuman,
  formatDateShort,
  monthFromWord,
  operationDate
};
