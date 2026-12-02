/**
 * Инструменты агента: схемы для tool-calling + строгая валидация аргументов.
 *
 * Почему через инструменты, а не «верни JSON»: модель сама выбирает действие,
 * а схема инструмента гарантирует форму ответа. Это убирает три источника
 * ошибок старого пути — срезание markdown-обёртки из ответа, JSON.parse в
 * try/catch и «модель вернула текст вместо JSON» (ошибка «Не удалось понять
 * запись», которую видел пользователь).
 *
 * Валидация здесь намеренно строгая и чистая (без сети и базы) — её можно
 * прогонять тестами, а не ловить ошибки в проде.
 */

const { SUPPORTED_CURRENCIES } = require('../config/constants');

const MAX_ITEMS = 20;
const MAX_FUTURE_DAYS = 1;      // «на завтра» бывает, дальше — ошибка распознавания
const MAX_PAST_DAYS = 730;      // два года назад

/** Схемы инструментов в формате OpenAI tools. */
function buildToolSchemas() {
  return [
    {
      type: 'function',
      function: {
        name: 'record_transactions',
        description: [
          'Записать одну или несколько финансовых операций из сообщения пользователя.',
          'Одна покупка = один элемент, даже если в описании есть союз «и»',
          '(«булки и кофе 12» — один элемент).',
          'Разные суммы = разные элементы.'
        ].join(' '),
        parameters: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_ITEMS,
              items: {
                type: 'object',
                properties: {
                  type: {
                    type: 'string',
                    enum: ['expense', 'income'],
                    description: 'Расход или доход. Кэшбэк, возврат и компенсация без явных слов о зачислении — расход.'
                  },
                  amount: {
                    type: 'number',
                    description: 'Сумма, положительное число без валюты.'
                  },
                  currency: {
                    type: ['string', 'null'],
                    description: 'Код валюты, если он следует из текста (RUB, USD, EUR, GBP, JPY, CNY, KZT, UAH). null — если валюта не названа.'
                  },
                  description: {
                    type: 'string',
                    description: 'Короткое описание на русском, без суммы и валюты.'
                  },
                  category: {
                    type: ['string', 'null'],
                    description: 'Точное название категории из списка в контексте. null — если ни одна не подходит.'
                  },
                  project: {
                    type: ['string', 'null'],
                    description: 'Точное название проекта из списка в контексте. null — если в тексте нет признаков конкретного проекта.'
                  },
                  date: {
                    type: ['string', 'null'],
                    description: 'Дата операции в формате YYYY-MM-DD, когда она названа: «вчера», «позавчера», «28 ноября», «3 дня назад», «в прошлую пятницу». Год считай от сегодняшней даты; день и месяц без года — ближайшая такая дата в прошлом. null — если даты в тексте нет.'
                  },
                  confidence: {
                    type: 'number',
                    description: 'Насколько уверенно разобрана операция, от 0 до 1. Ниже 0.75 бот спросит подтверждение.'
                  }
                },
                required: ['type', 'amount', 'currency', 'description', 'category', 'project', 'date', 'confidence'],
                additionalProperties: false
              }
            }
          },
          required: ['items'],
          additionalProperties: false
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'query_finances',
        description: [
          'Посмотреть цифры по финансам пользователя: суммы, разбивку по категориям и проектам,',
          'конкретные записи. Считает база, не ты — вызови инструмент и перескажи результат.',
          'Используй для любых вопросов «сколько», «на что», «покажи записи», «баланс», «что с деньгами».'
        ].join(' '),
        parameters: {
          type: 'object',
          properties: {
            period: {
              type: 'string',
              enum: [
                'today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month',
                'last_3_months', 'last_6_months', 'this_year', 'last_year', 'all_time', 'month'
              ],
              description: 'Период. Если пользователь назвал конкретный месяц — period: "month" и month: "YYYY-MM".'
            },
            month: {
              type: ['string', 'null'],
              description: 'Конкретный месяц в формате YYYY-MM, если он назван.'
            },
            from: {
              type: ['string', 'null'],
              description: 'Начало произвольного диапазона, YYYY-MM-DD.'
            },
            to: {
              type: ['string', 'null'],
              description: 'Конец произвольного диапазона, YYYY-MM-DD.'
            },
            type: {
              type: 'string',
              enum: ['expense', 'income', 'all'],
              description: 'Что интересует: расходы, доходы или всё.'
            },
            category: {
              type: ['string', 'null'],
              description: 'Фильтр по категории, если пользователь её назвал.'
            },
            project: {
              type: ['string', 'null'],
              description: 'Фильтр по проекту. null — по всем проектам пользователя.'
            },
            query: {
              type: ['string', 'null'],
              description: 'Поиск по описанию записи («вкусняшки», «такси в аэропорт»).'
            },
            list_transactions: {
              type: 'boolean',
              description: 'true, если пользователь просит показать сами записи, а не только сумму.'
            },
            limit: {
              type: ['number', 'null'],
              description: 'Сколько записей вернуть, если их просят показать.'
            }
          },
          required: ['period', 'month', 'from', 'to', 'type', 'category', 'project', 'query', 'list_transactions', 'limit'],
          additionalProperties: false
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'ask_user',
        description: [
          'Задать один короткий уточняющий вопрос, если из сообщения непонятно главное',
          '(например, не названа сумма). Не использовать для уточнения категории или проекта —',
          'их бот подставит сам и даст поправить.'
        ].join(' '),
        parameters: {
          type: 'object',
          properties: {
            question: { type: 'string', description: 'Один короткий вопрос на русском.' }
          },
          required: ['question'],
          additionalProperties: false
        }
      }
    }
  ];
}

function parseAmount(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/[\s ]/g, '').replace(',', '.');
  const parsed = Number.parseFloat(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Дата только в разумном окне: модель иногда выдумывает 2030 год. */
function normalizeDate(value, today = new Date()) {
  if (!value) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return null;

  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return null;

  const todayUtc = new Date(`${today.toISOString().slice(0, 10)}T00:00:00Z`);
  const diffDays = Math.round((parsed.getTime() - todayUtc.getTime()) / 86400000);
  if (diffDays > MAX_FUTURE_DAYS || diffDays < -MAX_PAST_DAYS) return null;

  return value;
}

function cleanString(value, fallback = null) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed : fallback;
}

/**
 * Проверить и нормализовать аргументы record_transactions.
 *
 * @returns {{items: object[], errors: string[]}} прошедшие проверку операции и причины отказов
 */
function validateRecordArgs(args, options = {}) {
  const today = options.today || new Date();
  const errors = [];
  const rawItems = Array.isArray(args && args.items) ? args.items : [];

  if (rawItems.length === 0) {
    return { items: [], errors: ['модель не передала ни одной операции'] };
  }
  if (rawItems.length > MAX_ITEMS) {
    errors.push(`слишком много операций (${rawItems.length}), беру первые ${MAX_ITEMS}`);
  }

  const items = [];
  rawItems.slice(0, MAX_ITEMS).forEach((raw, index) => {
    const position = index + 1;

    const amount = parseAmount(raw && raw.amount);
    if (amount === null || amount <= 0) {
      errors.push(`операция ${position}: некорректная сумма (${JSON.stringify(raw && raw.amount)})`);
      return;
    }

    const rawType = raw && raw.type;
    const type = rawType === 'income' ? 'income' : (rawType === 'expense' ? 'expense' : null);
    if (!type) {
      errors.push(`операция ${position}: неизвестный тип (${JSON.stringify(rawType)})`);
      return;
    }

    const currencyRaw = cleanString(raw && raw.currency);
    const currency = currencyRaw && SUPPORTED_CURRENCIES.includes(currencyRaw.toUpperCase())
      ? currencyRaw.toUpperCase()
      : null;
    if (currencyRaw && !currency) {
      errors.push(`операция ${position}: валюта «${currencyRaw}» не поддерживается, подставлю валюту пользователя`);
    }

    const confidenceRaw = typeof (raw && raw.confidence) === 'number' ? raw.confidence : null;
    const confidence = confidenceRaw === null ? 0.5 : Math.min(1, Math.max(0, confidenceRaw));

    items.push({
      type,
      amount,
      currency,
      description: cleanString(raw && raw.description, type === 'income' ? 'Доход' : 'Расход'),
      category: cleanString(raw && raw.category),
      project: cleanString(raw && raw.project),
      date: normalizeDate(raw && raw.date, today),
      confidence
    });
  });

  return { items, errors };
}

function validateAskArgs(args) {
  const question = cleanString(args && args.question);
  return question ? { question } : null;
}

module.exports = {
  buildToolSchemas,
  validateRecordArgs,
  validateAskArgs,
  normalizeDate,
  parseAmount,
  MAX_ITEMS
};
