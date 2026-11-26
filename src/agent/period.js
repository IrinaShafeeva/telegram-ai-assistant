/**
 * Разбор периода из запроса агента. Чистая функция: даты считает код, не модель.
 *
 * Раньше на любой вопрос про деньги бот брал весь год (плюс два года вперёд),
 * обрезал список до 100 транзакций и просил модель «найди и посчитай». Поэтому
 * на «сколько я потратила в августе» приходил ответ, посчитанный глазами по
 * обрезанному списку. Теперь период превращается в границы дат здесь, а суммы
 * считаются по всем строкам из этих границ.
 */

const MONTH_NAMES = [
  'январ', 'феврал', 'март', 'апрел', 'ма', 'июн',
  'июл', 'август', 'сентябр', 'октябр', 'ноябр', 'декабр'
];

const PERIOD_LABELS = {
  today: 'сегодня',
  yesterday: 'вчера',
  this_week: 'эта неделя',
  last_week: 'прошлая неделя',
  this_month: 'этот месяц',
  last_month: 'прошлый месяц',
  last_3_months: 'последние 3 месяца',
  last_6_months: 'последние 6 месяцев',
  this_year: 'этот год',
  last_year: 'прошлый год',
  all_time: 'всё время'
};

function toIso(date) {
  return date.toISOString().slice(0, 10);
}

function utc(year, monthIndex, day) {
  return new Date(Date.UTC(year, monthIndex, day));
}

function startOfMonth(date) {
  return utc(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

function endOfMonth(date) {
  return utc(date.getUTCFullYear(), date.getUTCMonth() + 1, 0);
}

/** Понедельник недели, в которую попадает дата. */
function startOfWeek(date) {
  const day = date.getUTCDay();
  const shift = day === 0 ? 6 : day - 1;
  return utc(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - shift);
}

function isIsoDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** 'YYYY-MM' → границы месяца. */
function monthBounds(value) {
  const match = String(value || '').match(/^(\d{4})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  if (monthIndex < 0 || monthIndex > 11) return null;
  return {
    from: toIso(utc(year, monthIndex, 1)),
    to: toIso(utc(year, monthIndex + 1, 0)),
    label: `${match[1]}-${match[2]}`
  };
}

/**
 * Название месяца в тексте вопроса («в августе») — на случай, если модель
 * прислала только period: 'month' без конкретики. Берём ближайший прошедший.
 */
function monthFromText(text, today) {
  const normalized = String(text || '').toLowerCase();
  for (let index = 0; index < MONTH_NAMES.length; index += 1) {
    if (!normalized.includes(MONTH_NAMES[index])) continue;
    const year = index > today.getUTCMonth() ? today.getUTCFullYear() - 1 : today.getUTCFullYear();
    return monthBounds(`${year}-${String(index + 1).padStart(2, '0')}`);
  }
  return null;
}

/**
 * @param {object} args              {period, from, to, month} — что прислала модель
 * @param {Date}   [now]
 * @param {string} [questionText]    исходный вопрос, для подстраховки по названию месяца
 * @returns {{from: string, to: string, label: string}}
 */
function resolvePeriod(args = {}, now = new Date(), questionText = '') {
  const today = new Date(`${toIso(now)}T00:00:00Z`);

  if (isIsoDate(args.from) || isIsoDate(args.to)) {
    const from = isIsoDate(args.from) ? args.from : '1970-01-01';
    const to = isIsoDate(args.to) ? args.to : toIso(today);
    const ordered = from <= to ? { from, to } : { from: to, to: from };
    return { ...ordered, label: `${ordered.from} — ${ordered.to}` };
  }

  const explicitMonth = monthBounds(args.month);
  if (explicitMonth) return explicitMonth;

  const period = args.period || 'this_month';

  if (period === 'month') {
    const fromText = monthFromText(questionText, today);
    if (fromText) return fromText;
  }

  const label = PERIOD_LABELS[period] || PERIOD_LABELS.this_month;

  switch (period) {
    case 'today':
      return { from: toIso(today), to: toIso(today), label };
    case 'yesterday': {
      const yesterday = utc(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 1);
      return { from: toIso(yesterday), to: toIso(yesterday), label };
    }
    case 'this_week':
      return { from: toIso(startOfWeek(today)), to: toIso(today), label };
    case 'last_week': {
      const thisWeek = startOfWeek(today);
      const start = utc(thisWeek.getUTCFullYear(), thisWeek.getUTCMonth(), thisWeek.getUTCDate() - 7);
      const end = utc(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + 6);
      return { from: toIso(start), to: toIso(end), label };
    }
    case 'last_month': {
      const previous = utc(today.getUTCFullYear(), today.getUTCMonth() - 1, 1);
      return { from: toIso(startOfMonth(previous)), to: toIso(endOfMonth(previous)), label };
    }
    case 'last_3_months': {
      const start = utc(today.getUTCFullYear(), today.getUTCMonth() - 2, 1);
      return { from: toIso(start), to: toIso(today), label };
    }
    case 'last_6_months': {
      const start = utc(today.getUTCFullYear(), today.getUTCMonth() - 5, 1);
      return { from: toIso(start), to: toIso(today), label };
    }
    case 'this_year':
      return { from: toIso(utc(today.getUTCFullYear(), 0, 1)), to: toIso(today), label };
    case 'last_year': {
      const year = today.getUTCFullYear() - 1;
      return { from: toIso(utc(year, 0, 1)), to: toIso(utc(year, 11, 31)), label };
    }
    case 'all_time':
      return { from: '2000-01-01', to: toIso(today), label };
    case 'this_month':
    default:
      return { from: toIso(startOfMonth(today)), to: toIso(today), label: PERIOD_LABELS.this_month };
  }
}

module.exports = {
  resolvePeriod,
  monthBounds,
  monthFromText,
  PERIOD_LABELS
};
