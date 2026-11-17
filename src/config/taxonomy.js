/**
 * Единый справочник категорий — единственный источник истины.
 *
 * До этого файла в проекте жило пять конкурирующих списков категорий:
 *   1. DEFAULT_CATEGORIES в constants.js       (то, что видно в кнопках)
 *   2. список внутри промта parseTransaction   (Еда, Транспорт, Покупки…)
 *   3. EXPENSE_PARSING_PROMPT в constants.js   (Еда и рестораны, …)
 *   4. transactionNormalizer.js                (Еда, Дом и быт — перезапись после AI)
 *   5. PLANNED_PAYMENT_CATEGORIES / PLANNED_INCOME_CATEGORIES
 *
 * Из-за этого «Еда» и «Еда и рестораны» попадали в базу как разные категории,
 * а аналитика группировала по сырой строке и размазывала суммы.
 *
 * Здесь: канонический список + алиасы (все варианты, которые когда-либо могли
 * попасть в базу) + canonicalizeCategory() для приведения строки к канону.
 *
 * ВАЖНО: этот модуль ничего не пишет в базу и ничего не переименовывает.
 * Миграция данных — отдельный шаг (scripts/category-report.js → миграция 012).
 */

/** @typedef {{slug: string, label: string, emoji: string, kind: 'expense'|'income', aliases: string[]}} Category */

/** @type {Category[]} */
const EXPENSE_CATEGORIES = [
  {
    slug: 'food',
    label: 'Еда и рестораны',
    emoji: '🍕',
    kind: 'expense',
    aliases: [
      'еда', 'еда и рестораны', 'еда и напитки', 'продукты', 'продукты питания',
      'питание', 'кафе', 'кафе и рестораны', 'рестораны', 'ресторан', 'food',
      'groceries', 'доставка еды', 'кофе'
    ]
  },
  {
    slug: 'transport',
    label: 'Транспорт',
    emoji: '🚗',
    kind: 'expense',
    aliases: [
      'транспорт', 'такси', 'проезд', 'бензин', 'топливо', 'авто', 'автомобиль',
      'машина', 'парковка', 'transport', 'taxi'
    ]
  },
  {
    slug: 'housing',
    label: 'Жильё',
    emoji: '🏡',
    kind: 'expense',
    aliases: ['жилье', 'жильё', 'аренда', 'аренда жилья', 'квартира', 'ипотека', 'rent', 'housing']
  },
  {
    slug: 'utilities',
    label: 'Коммуналка',
    emoji: '💡',
    kind: 'expense',
    aliases: ['коммуналка', 'коммунальные', 'жкх', 'свет', 'газ', 'вода', 'электричество', 'utilities']
  },
  {
    slug: 'home',
    label: 'Дом и быт',
    emoji: '🏠',
    kind: 'expense',
    aliases: ['дом', 'быт', 'дом и быт', 'хозтовары', 'хозяйственные', 'ремонт', 'мебель', 'уборка', 'home']
  },
  {
    slug: 'communication',
    label: 'Связь и интернет',
    emoji: '📱',
    kind: 'expense',
    aliases: ['связь', 'связь и интернет', 'интернет', 'телефон', 'мобильная связь', 'internet']
  },
  {
    slug: 'subscriptions',
    label: 'Подписки',
    emoji: '🔄',
    kind: 'expense',
    aliases: ['подписки', 'подписка', 'сервисы', 'subscriptions']
  },
  {
    slug: 'clothes',
    label: 'Одежда и красота',
    emoji: '👕',
    kind: 'expense',
    aliases: ['одежда', 'одежда и красота', 'красота', 'обувь', 'косметика', 'салон', 'clothes', 'beauty']
  },
  {
    slug: 'health',
    label: 'Здоровье',
    emoji: '💊',
    kind: 'expense',
    aliases: ['здоровье', 'аптека', 'лекарства', 'врач', 'клиника', 'медицина', 'анализы', 'health']
  },
  {
    slug: 'fun',
    label: 'Развлечения',
    emoji: '🎬',
    kind: 'expense',
    aliases: ['развлечения', 'досуг', 'кино', 'бар', 'хобби', 'отдых', 'путешествия', 'fun', 'entertainment']
  },
  {
    slug: 'education',
    label: 'Образование',
    emoji: '📚',
    kind: 'expense',
    aliases: ['образование', 'учеба', 'учёба', 'курсы', 'книги', 'школа', 'education']
  },
  {
    slug: 'kids',
    label: 'Дети',
    emoji: '🧸',
    kind: 'expense',
    aliases: ['дети', 'ребенок', 'ребёнок', 'садик', 'игрушки', 'kids']
  },
  {
    slug: 'pets',
    label: 'Питомцы',
    emoji: '🐾',
    kind: 'expense',
    aliases: ['питомцы', 'животные', 'кот', 'собака', 'корм', 'ветеринар', 'pets']
  },
  {
    slug: 'shopping',
    label: 'Покупки',
    emoji: '🛍',
    kind: 'expense',
    aliases: ['покупки', 'шопинг', 'маркетплейс', 'техника', 'электроника', 'shopping']
  },
  {
    slug: 'credits',
    label: 'Кредиты',
    emoji: '🏦',
    kind: 'expense',
    aliases: ['кредиты', 'кредит', 'займ', 'рассрочка', 'долг', 'credit', 'loan']
  },
  {
    slug: 'taxes',
    label: 'Налоги',
    emoji: '🧾',
    kind: 'expense',
    aliases: ['налоги', 'налог', 'взносы', 'пошлина', 'taxes']
  },
  {
    slug: 'insurance',
    label: 'Страховки',
    emoji: '🛡',
    kind: 'expense',
    aliases: ['страховки', 'страховка', 'страхование', 'insurance']
  },
  {
    slug: 'finance',
    label: 'Финансы',
    emoji: '💳',
    kind: 'expense',
    aliases: ['финансы', 'банк', 'комиссия', 'комиссии', 'проценты', 'обслуживание', 'finance']
  },
  {
    slug: 'other',
    label: 'Прочее',
    emoji: '❓',
    kind: 'expense',
    aliases: ['прочее', 'другое', 'разное', 'без категории', 'other', 'misc']
  }
];

/** @type {Category[]} */
const INCOME_CATEGORIES = [
  {
    slug: 'salary',
    label: 'Зарплата',
    emoji: '💰',
    kind: 'income',
    aliases: ['зарплата', 'зп', 'оклад', 'аванс', 'salary']
  },
  {
    slug: 'freelance',
    label: 'Фриланс',
    emoji: '💼',
    kind: 'income',
    aliases: ['фриланс', 'подработка', 'заказ', 'freelance']
  },
  {
    slug: 'contract',
    label: 'Договор',
    emoji: '📄',
    kind: 'income',
    aliases: ['договор', 'контракт', 'гонорар', 'contract']
  },
  {
    slug: 'sales',
    label: 'Продажи',
    emoji: '🛒',
    kind: 'income',
    aliases: ['продажи', 'продажа', 'выручка', 'sales', 'revenue']
  },
  {
    slug: 'rent_income',
    label: 'Аренда',
    emoji: '🏘',
    kind: 'income',
    aliases: ['аренда', 'сдача', 'арендный доход', 'rent']
  },
  {
    slug: 'benefits',
    label: 'Пенсия/пособия',
    emoji: '🧾',
    kind: 'income',
    aliases: ['пенсия', 'пособие', 'пособия', 'пенсия/пособия', 'выплата', 'benefits']
  },
  {
    slug: 'gifts',
    label: 'Подарки',
    emoji: '🎁',
    kind: 'income',
    aliases: ['подарки', 'подарок', 'gifts']
  },
  {
    slug: 'other_income',
    label: 'Прочие доходы',
    emoji: '💸',
    kind: 'income',
    aliases: ['прочие доходы', 'прочий доход', 'другие доходы', 'прочее', 'другое', 'разное', 'other income']
  }
];

const ALL_CATEGORIES = [...EXPENSE_CATEGORIES, ...INCOME_CATEGORIES];

const EMOJI_PATTERN = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{20E3}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}]/gu;

/** Normalize a category string for comparison: no emoji, no ё, single spaces, lower case. */
function normalizeKey(value) {
  return String(value || '')
    .replace(EMOJI_PATTERN, ' ')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»"'`.,!?()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** slug/alias/label → Category. Отдельный индекс на каждый тип, чтобы
 *  'Аренда' как расход давала Жильё, а как доход — Аренду. */
function buildIndex(categories) {
  const index = new Map();
  for (const category of categories) {
    for (const key of [category.slug, category.label, ...category.aliases]) {
      const normalized = normalizeKey(key);
      if (normalized && !index.has(normalized)) index.set(normalized, category);
    }
  }
  return index;
}

const INDEX_BY_KIND = {
  expense: buildIndex(EXPENSE_CATEGORIES),
  income: buildIndex(INCOME_CATEGORIES)
};
const INDEX = buildIndex(ALL_CATEGORIES);

/**
 * Привести произвольную строку категории к канону.
 *
 * @param {string} raw            Что угодно: 'Еда', '🍕 Еда и рестораны', 'food', 'коммуналка'
 * @param {{type?: 'expense'|'income'}} [options]
 * @returns {Category|null}        null, если сопоставить не удалось (кастомная категория пользователя)
 */
function canonicalizeCategory(raw, options = {}) {
  const key = normalizeKey(raw);
  if (!key) return null;
  const type = options.type === 'income' || options.type === 'expense' ? options.type : null;

  // 1) Точное совпадение по slug / названию / алиасу внутри нужного типа.
  const direct = type ? INDEX_BY_KIND[type].get(key) : INDEX.get(key);
  if (direct) return direct;

  // 2) Частичное совпадение: 'еда и напитки прочее' → food. Берём самый
  //    длинный совпавший алиас, чтобы 'аренда жилья' не схлопнулась в 'аренда'.
  const pool = type ? listCategories(type) : ALL_CATEGORIES;
  let best = null;
  let bestLength = 0;
  for (const category of pool) {
    for (const alias of [category.label, ...category.aliases]) {
      const normalized = normalizeKey(alias);
      if (normalized.length <= 2 || normalized.length <= bestLength) continue;
      if (key === normalized || key.includes(normalized)) {
        best = category;
        bestLength = normalized.length;
      }
    }
  }

  // Не сопоставили — это кастомная категория пользователя, не трогаем её.
  return best;
}

/** Каноническое отображаемое имя или исходная строка, если категория кастомная. */
function canonicalLabel(raw, options = {}) {
  const category = canonicalizeCategory(raw, options);
  return category ? category.label : (String(raw || '').trim() || null);
}

/** 'Еда и рестораны' → '🍕 Еда и рестораны' */
function withEmoji(raw, options = {}) {
  const category = canonicalizeCategory(raw, options);
  if (!category) return String(raw || '').trim();
  return `${category.emoji} ${category.label}`;
}

function listCategories(type) {
  if (type === 'income') return [...INCOME_CATEGORIES];
  if (type === 'expense') return [...EXPENSE_CATEGORIES];
  return [...ALL_CATEGORIES];
}

/** Компактный список для промта агента: 'food (Еда и рестораны)' через запятую. */
function promptList(type) {
  return listCategories(type).map(c => `${c.slug} (${c.label})`).join(', ');
}

module.exports = {
  EXPENSE_CATEGORIES,
  INCOME_CATEGORIES,
  ALL_CATEGORIES,
  canonicalizeCategory,
  canonicalLabel,
  withEmoji,
  listCategories,
  promptList,
  normalizeKey
};
