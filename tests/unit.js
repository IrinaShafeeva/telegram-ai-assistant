/**
 * Юнит-тесты без фреймворка: `npm run test:unit`.
 * Покрывают чистую логику, из-за которой бот раньше ошибался в категориях
 * и проектах. Запускаются за миллисекунды, не требуют ни базы, ни ключей.
 */

const assert = require('assert');
const taxonomy = require('../src/config/taxonomy');
const resolve = require('../src/utils/resolveTransaction');
const agentTools = require('../src/agent/tools');
const { applyRules } = require('../src/agent/rules');
const { decideConfirmation } = require('../src/agent/confidence');
const { buildSystemPrompt } = require('../src/agent/prompt');
const { resolvePeriod } = require('../src/agent/period');
const { aggregate, dropTransfers } = require('../src/agent/aggregate');
const fileImport = require('../src/services/fileImport');
const { parseDateHint, formatDateHuman, formatDateShort, operationDate, monthFromWord } = require('../src/utils/dateHint');
const { inferTypePolicy } = require('../src/agent/importRules');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${error.message}`);
  }
}

function group(title, fn) {
  console.log(`\n${title}`);
  fn();
}

group('Канонизация категорий', () => {
  test('варианты «еды» сводятся в одну категорию', () => {
    const expected = 'Еда и рестораны';
    for (const raw of ['Еда', '🍕 Еда и рестораны', 'еда и рестораны', 'Продукты', 'food', 'ПИТАНИЕ']) {
      assert.strictEqual(taxonomy.canonicalLabel(raw, { type: 'expense' }), expected, `«${raw}»`);
    }
  });

  test('«Другое» и «Прочее» — одна категория', () => {
    assert.strictEqual(taxonomy.canonicalLabel('Другое', { type: 'expense' }), 'Прочее');
    assert.strictEqual(taxonomy.canonicalLabel('Прочее', { type: 'expense' }), 'Прочее');
  });

  test('«Аренда» зависит от типа транзакции', () => {
    assert.strictEqual(taxonomy.canonicalLabel('Аренда', { type: 'expense' }), 'Жильё');
    assert.strictEqual(taxonomy.canonicalLabel('Аренда', { type: 'income' }), 'Аренда');
  });

  test('категории из плановых платежей сводятся к канону', () => {
    const { PLANNED_PAYMENT_CATEGORIES, PLANNED_INCOME_CATEGORIES } = require('../src/config/constants');
    for (const raw of PLANNED_PAYMENT_CATEGORIES) {
      assert.ok(taxonomy.canonicalizeCategory(raw, { type: 'expense' }), `плановый платёж «${raw}» не сопоставлен`);
    }
    for (const raw of PLANNED_INCOME_CATEGORIES) {
      assert.ok(taxonomy.canonicalizeCategory(raw, { type: 'income' }), `плановый доход «${raw}» не сопоставлен`);
    }
  });

  test('кастомная категория пользователя не переписывается', () => {
    assert.strictEqual(taxonomy.canonicalizeCategory('Вкусняшки', { type: 'expense' }), null);
    assert.strictEqual(taxonomy.canonicalLabel('Вкусняшки', { type: 'expense' }), 'Вкусняшки');
  });

  test('пустое значение не превращается в категорию', () => {
    assert.strictEqual(taxonomy.canonicalizeCategory(''), null);
    assert.strictEqual(taxonomy.canonicalizeCategory(null), null);
  });
});

group('Ключевые слова: совпадение с начала слова', () => {
  test('не ловит ключевое слово внутри другого слова', () => {
    assert.strictEqual(resolve.keywordMatches('купил корм бездомному коту', 'дом'), false);
    assert.strictEqual(resolve.keywordMatches('после обеда такси 300', 'еда'), false);
    assert.strictEqual(resolve.keywordMatches('прокатился на электричке', 'кат'), false);
  });

  test('ловит ключевое слово с русским хвостом', () => {
    assert.strictEqual(resolve.keywordMatches('домашние дела 500', 'дом'), true);
    assert.strictEqual(resolve.keywordMatches('аренды офиса 5000', 'аренд'), true);
    assert.strictEqual(resolve.keywordMatches('семейный завтрак 20', 'семей'), true);
  });

  test('регистр и ё не мешают', () => {
    assert.strictEqual(resolve.keywordMatches('Поход в КАФЕ 30', 'кафе'), true);
    assert.strictEqual(resolve.keywordMatches('подарок ёлка 100', 'елка'), true);
  });

  test('ключевое слово из нескольких слов', () => {
    assert.strictEqual(resolve.keywordMatches('аренда машины 5000', 'аренда машины'), true);
    assert.strictEqual(resolve.keywordMatches('аренда квартиры 5000', 'аренда машины'), false);
  });
});

group('Выбор проекта', () => {
  const family = { id: 'f', name: 'Семейный бюджет', is_family_budget: true, keywords: 'семей, общак' };
  const business = { id: 'b', name: 'RentaCar', keywords: 'аренда, машина, заправка' };
  const personal = { id: 'p', name: 'Личные траты', keywords: '' };
  const all = [family, business, personal];
  const uc = all.map(p => ({ id: p.id, name: p.name, keywords: p.keywords }));

  test('упоминание названия проекта выигрывает у всего', () => {
    const { project, reason } = resolve.resolveProjectWithReason(
      'rentacar заправка 50', uc, all, { project: 'Семейный бюджет' }, family
    );
    assert.strictEqual(project.id, 'b');
    assert.strictEqual(reason, 'project_name');
  });

  test('ключевое слово выигрывает у подсказки модели', () => {
    const { project, reason, keyword } = resolve.resolveProjectWithReason(
      'заправка 50 евро', uc, all, { project: 'Семейный бюджет' }, family
    );
    assert.strictEqual(project.id, 'b');
    assert.strictEqual(reason, 'keyword');
    assert.strictEqual(keyword, 'заправка');
  });

  test('без совпадений — дефолтный проект', () => {
    const { project } = resolve.resolveProjectWithReason('кофе 150', uc, all, null, family);
    assert.strictEqual(project.id, 'f');
  });

  test('кэшбэк без явного дохода уходит в семейный дефолт', () => {
    const { project, reason } = resolve.resolveProjectWithReason('кэшбэк 300', uc, all, null, family);
    assert.strictEqual(project.id, 'f');
    assert.strictEqual(reason, 'refund_to_family_default');
  });

  test('подсказка модели используется, когда правил нет', () => {
    const noFamilyDefault = [business, personal];
    const ucNoFamily = noFamilyDefault.map(p => ({ id: p.id, name: p.name, keywords: p.keywords }));
    const { project, reason } = resolve.resolveProjectWithReason(
      'подарок маме 2000', ucNoFamily, noFamilyDefault, { project: 'RentaCar' }, personal
    );
    assert.strictEqual(project.id, 'b');
    assert.strictEqual(reason, 'ai');
  });
});

group('Тип транзакции', () => {
  test('кэшбэк без слов о зачислении — это расход', () => {
    const result = resolve.normalizeParsedTransaction('кэшбэк 300', { type: 'income', category: 'Прочие доходы' });
    assert.strictEqual(result.type, 'expense');
  });

  test('«пришла зарплата» остаётся доходом', () => {
    const result = resolve.normalizeParsedTransaction('пришла зарплата 50000', { type: 'income', category: 'Зарплата' });
    assert.strictEqual(result.type, 'income');
  });
});

group('Выбор категории', () => {
  const categories = [{ id: 'c1', name: 'Вкусняшки', keywords: 'шоколад, печенье' }];

  test('кастомная категория по ключевому слову выигрывает у модели', () => {
    const { category, reason } = resolve.resolveCategoryWithReason('шоколадка 80', categories, 'Еда');
    assert.strictEqual(category, 'Вкусняшки');
    assert.strictEqual(reason, 'keyword');
  });

  test('без совпадений остаётся подсказка модели', () => {
    const { category } = resolve.resolveCategoryWithReason('билет в кино 400', categories, 'Развлечения');
    assert.strictEqual(category, 'Развлечения');
  });
});

group('Агент: валидация аргументов инструмента', () => {
  const today = new Date('2026-11-17T12:00:00Z');

  test('нормализует сумму, валюту и описание', () => {
    const { items } = agentTools.validateRecordArgs({
      items: [{ type: 'expense', amount: '1 500,50', currency: 'eur', description: '  кофе  ', category: null, project: null, date: null, confidence: 0.9 }]
    }, { today });
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].amount, 1500.5);
    assert.strictEqual(items[0].currency, 'EUR');
    assert.strictEqual(items[0].description, 'кофе');
  });

  test('отбрасывает операции с нулевой суммой и неизвестным типом', () => {
    const { items, errors } = agentTools.validateRecordArgs({
      items: [
        { type: 'expense', amount: 0, description: 'ноль', confidence: 1 },
        { type: 'перевод', amount: 100, description: 'что-то', confidence: 1 }
      ]
    }, { today });
    assert.strictEqual(items.length, 0);
    assert.strictEqual(errors.length, 2);
  });

  test('дата вне разумного окна игнорируется', () => {
    assert.strictEqual(agentTools.normalizeDate('2030-01-01', today), null);
    assert.strictEqual(agentTools.normalizeDate('2000-01-01', today), null);
    assert.strictEqual(agentTools.normalizeDate('2026-11-16', today), '2026-11-16');
    assert.strictEqual(agentTools.normalizeDate('16.11.2026', today), null);
  });

  test('уверенность приводится к диапазону 0..1', () => {
    const { items } = agentTools.validateRecordArgs({
      items: [{ type: 'expense', amount: 5, description: 'x', confidence: 7 }]
    }, { today });
    assert.strictEqual(items[0].confidence, 1);
  });

  test('ask_user требует непустой вопрос', () => {
    assert.strictEqual(agentTools.validateAskArgs({ question: '   ' }), null);
    assert.deepStrictEqual(agentTools.validateAskArgs({ question: 'Какая сумма?' }), { question: 'Какая сумма?' });
  });
});

group('Агент: гибридное подтверждение', () => {
  const base = { type: 'expense', amount: 10, category: 'Еда и рестораны', project: 'Личные траты', confidence: 0.95 };
  const options = { threshold: 0.75, confirmAboveAmount: 0, alwaysConfirmIncome: true };

  test('уверенный расход сохраняется без подтверждения', () => {
    assert.strictEqual(decideConfirmation(base, options).needsConfirmation, false);
  });

  test('низкая уверенность — спрашиваем', () => {
    assert.strictEqual(decideConfirmation({ ...base, confidence: 0.6 }, options).needsConfirmation, true);
  });

  test('нет категории — спрашиваем', () => {
    assert.strictEqual(decideConfirmation({ ...base, category: null }, options).needsConfirmation, true);
  });

  test('доход подтверждаем всегда', () => {
    assert.strictEqual(decideConfirmation({ ...base, type: 'income' }, options).needsConfirmation, true);
  });

  test('крупная сумма подтверждается, если порог включён', () => {
    const strict = { ...options, confirmAboveAmount: 1000 };
    assert.strictEqual(decideConfirmation({ ...base, amount: 5000 }, strict).needsConfirmation, true);
    assert.strictEqual(decideConfirmation({ ...base, amount: 100 }, strict).needsConfirmation, false);
  });
});

group('Агент: применение правил пользователя', () => {
  const today = new Date('2026-11-17T00:00:00Z');
  const family = { id: 'f', name: 'Семейный бюджет', is_family_budget: true, keywords: 'семей, общак' };
  const car = { id: 'c', name: 'RentaCar', keywords: 'аренда, машина, заправка' };
  const context = {
    categories: [{ id: 'k', name: 'Вкусняшки', keywords: 'шоколад, печенье' }],
    ucProjects: [family, car].map(p => ({ id: p.id, name: p.name, keywords: p.keywords })),
    allProjects: [family, car],
    defaultProject: family,
    defaultProjectName: family.name,
    primaryCurrency: 'EUR'
  };

  test('ключевое слово пользователя выигрывает у модели', () => {
    const result = applyRules(
      { type: 'expense', amount: 50, currency: null, description: 'Заправка', category: 'Транспорт', project: 'Семейный бюджет', date: null, confidence: 0.95 },
      'заправка 50', context, today
    );
    assert.strictEqual(result.project, 'RentaCar');
    assert.strictEqual(result.decidedBy.project, 'keyword');
  });

  test('кастомная категория выигрывает у модели', () => {
    const result = applyRules(
      { type: 'expense', amount: 3, currency: null, description: 'Шоколад', category: 'Еда и рестораны', project: null, date: null, confidence: 0.9 },
      'шоколадка 3', context, today
    );
    assert.strictEqual(result.category, 'Вкусняшки');
  });

  test('валюта по умолчанию подставляется, явная сохраняется', () => {
    const noCurrency = applyRules(
      { type: 'expense', amount: 10, currency: null, description: 'Кофе', category: 'Еда и рестораны', project: null, date: null, confidence: 0.9 },
      'кофе 10', context, today
    );
    assert.strictEqual(noCurrency.currency, 'EUR');

    const explicit = applyRules(
      { type: 'expense', amount: 300, currency: 'RUB', description: 'Такси', category: 'Транспорт', project: null, date: null, confidence: 0.9 },
      'такси 300 рублей', context, today
    );
    assert.strictEqual(explicit.currency, 'RUB');
  });

  test('дата из сообщения сохраняется, иначе сегодня', () => {
    const yesterday = applyRules(
      { type: 'expense', amount: 300, currency: 'EUR', description: 'Такси', category: 'Транспорт', project: null, date: '2026-11-16', confidence: 0.9 },
      'вчера такси 300', context, today
    );
    assert.strictEqual(yesterday.date, '2026-11-16');

    const noDate = applyRules(
      { type: 'expense', amount: 300, currency: 'EUR', description: 'Такси', category: 'Транспорт', project: null, date: null, confidence: 0.9 },
      'такси 300', context, today
    );
    assert.strictEqual(noDate.date, '2026-11-17');
  });

  test('модель забыла дату, а в тексте она есть — берём из текста', () => {
    // Ровно этот случай записался на сегодня: «такси 28 ноября 3 евро».
    const forgotten = applyRules(
      { type: 'expense', amount: 3, currency: 'EUR', description: 'Такси', category: 'Транспорт', project: null, date: null, confidence: 0.95 },
      'такси 28 ноября 3 евро', context, new Date('2026-12-02T00:00:00Z')
    );
    assert.strictEqual(forgotten.date, '2026-11-28');

    const voice = applyRules(
      { type: 'expense', amount: 3, currency: 'EUR', description: 'Такси', category: 'Транспорт', project: null, date: null, confidence: 0.95 },
      'вчера такси 3 евро', context, new Date('2026-12-02T00:00:00Z')
    );
    assert.strictEqual(voice.date, '2026-12-01');
  });

  test('одна операция: явная дата из текста выше даты модели', () => {
    const result = applyRules(
      { type: 'expense', amount: 3, currency: 'EUR', description: 'Такси', category: 'Транспорт', project: null, date: '2026-12-02', confidence: 0.95 },
      'такси 28 ноября 3 евро', context, new Date('2026-12-02T00:00:00Z'), { itemCount: 1 }
    );
    assert.strictEqual(result.date, '2026-11-28');
  });

  test('несколько операций: у каждой своя дата от модели', () => {
    const options = { itemCount: 2 };
    const text = 'вчера такси 300 и сегодня кофе 200';
    const first = applyRules(
      { type: 'expense', amount: 300, currency: 'EUR', description: 'Такси', category: 'Транспорт', project: null, date: '2026-12-01', confidence: 0.9 },
      text, context, new Date('2026-12-02T00:00:00Z'), options
    );
    const second = applyRules(
      { type: 'expense', amount: 200, currency: 'EUR', description: 'Кофе', category: 'Еда и рестораны', project: null, date: '2026-12-02', confidence: 0.9 },
      text, context, new Date('2026-12-02T00:00:00Z'), options
    );
    assert.strictEqual(first.date, '2026-12-01');
    assert.strictEqual(second.date, '2026-12-02');
  });

  test('сумма с точкой не превращается в дату', () => {
    const result = applyRules(
      { type: 'expense', amount: 4.5, currency: 'EUR', description: 'Шоколад', category: null, project: null, date: null, confidence: 0.9 },
      'шоколад 4.5', context, new Date('2026-12-02T00:00:00Z')
    );
    assert.strictEqual(result.date, '2026-12-02');
  });
});

group('Агент: промт', () => {
  test('промт объясняет, что делать с датой', () => {
    const prompt = buildSystemPrompt({ today: new Date('2026-12-02T00:00:00Z'), primaryCurrency: 'EUR' });
    assert.ok(prompt.includes('Сегодня: 2026-12-02'), 'в промте нет сегодняшней даты');
    assert.ok(/date заполняй/.test(prompt), 'в промте нет правила про date');
    assert.ok(/28 ноября/.test(prompt), 'в правиле нет примера с днём и месяцем');
  });

  const prompt = buildSystemPrompt({
    projects: [{ name: 'Семейный бюджет' }, { name: 'RentaCar' }],
    categories: [{ name: 'Вкусняшки' }],
    primaryCurrency: 'EUR',
    defaultProjectName: 'Семейный бюджет',
    today: new Date('2026-11-17T00:00:00Z')
  });

  test('содержит проекты и помечает дефолтный', () => {
    assert.ok(prompt.includes('RentaCar'));
    assert.ok(prompt.includes('Семейный бюджет (проект по умолчанию)'));
  });

  test('содержит кастомную категорию пользователя и дату', () => {
    assert.ok(prompt.includes('Вкусняшки'));
    assert.ok(prompt.includes('2026-11-17'));
  });

  test('не раздут: короче 3000 символов', () => {
    assert.ok(prompt.length < 3000, `длина ${prompt.length}`);
  });
});

group('Аналитика: период считает код, а не модель', () => {
  const now = new Date('2026-11-26T10:00:00Z');

  test('конкретный месяц из вопроса', () => {
    const period = resolvePeriod({ period: 'month' }, now, 'сколько я потратила в августе');
    assert.strictEqual(period.from, '2026-08-01');
    assert.strictEqual(period.to, '2026-08-31');
  });

  test('месяц, который в этом году ещё не наступил, берётся из прошлого года', () => {
    const period = resolvePeriod({ period: 'month' }, now, 'а в декабре сколько было');
    assert.strictEqual(period.from, '2025-12-01');
    assert.strictEqual(period.to, '2025-12-31');
  });

  test('прошлый месяц — целиком, с правильным последним днём', () => {
    const period = resolvePeriod({ period: 'last_month' }, now);
    assert.strictEqual(period.from, '2026-10-01');
    assert.strictEqual(period.to, '2026-10-31');
  });

  test('февраль високосного года', () => {
    const period = resolvePeriod({ period: 'month', month: '2028-02' }, now);
    assert.strictEqual(period.to, '2028-02-29');
  });

  test('эта неделя начинается с понедельника', () => {
    const period = resolvePeriod({ period: 'this_week' }, now);
    assert.strictEqual(period.from, '2026-11-23');
  });

  test('перевёрнутый диапазон дат разворачивается', () => {
    const period = resolvePeriod({ from: '2026-03-20', to: '2026-03-01' }, now);
    assert.strictEqual(period.from, '2026-03-01');
    assert.strictEqual(period.to, '2026-03-20');
  });

  test('по умолчанию — текущий месяц', () => {
    const period = resolvePeriod({}, now);
    assert.strictEqual(period.from, '2026-11-01');
    assert.strictEqual(period.to, '2026-11-26');
  });
});

group('Аналитика: суммы и доли', () => {
  const rows = [
    { amount: 100, category: 'Еда и рестораны', project_name: 'Семейный бюджет', expense_date: '2026-11-02' },
    { amount: 50, category: 'Еда и рестораны', project_name: 'Семейный бюджет', expense_date: '2026-11-03' },
    { amount: 50, category: 'Транспорт', project_name: 'RentaCar', expense_date: '2026-10-30' },
    { amount: -20, category: 'Транспорт', project_name: 'RentaCar', expense_date: '2026-10-29' }
  ];

  test('итог считается по модулю суммы', () => {
    assert.strictEqual(aggregate(rows, 'expense_date').total, 220);
  });

  test('категории отсортированы по сумме и доли сходятся', () => {
    const stats = aggregate(rows, 'expense_date');
    assert.strictEqual(stats.byCategory[0].name, 'Еда и рестораны');
    assert.strictEqual(stats.byCategory[0].amount, 150);
    assert.strictEqual(stats.byCategory[0].share, 68);
    assert.strictEqual(stats.byCategory[1].share, 32);
  });

  test('разбивка по месяцам — от новых к старым', () => {
    const stats = aggregate(rows, 'expense_date');
    assert.deepStrictEqual(stats.byMonth.map(month => month.month), ['2026-11', '2026-10']);
    assert.strictEqual(stats.byMonth[0].amount, 150);
  });

  test('пустой список не ломает подсчёт', () => {
    const stats = aggregate([], 'expense_date');
    assert.strictEqual(stats.total, 0);
    assert.deepStrictEqual(stats.byCategory, []);
  });

  test('переводы между проектами не попадают в аналитику', () => {
    const withTransfer = [...rows, { amount: 1000, category: 'Перевод', source: 'transfer', expense_date: '2026-11-05' }];
    assert.strictEqual(dropTransfers(withTransfer).length, rows.length);
  });
});

group('Импорт файла: разбор CSV', () => {
  test('кавычки, разделитель с точкой с запятой и запятая внутри значения', () => {
    const rows = fileImport.parseCsv('Дата;Описание;Сумма\n01.12.2026;"Пятёрочка, продукты";-1 234,56');
    assert.strictEqual(rows.length, 2);
    assert.strictEqual(rows[1][1], 'Пятёрочка, продукты');
  });

  test('BOM в начале файла не ломает заголовок', () => {
    const rows = fileImport.parseCsv('\uFEFFСумма,Описание\n12,кофе');
    assert.strictEqual(rows[0][0], 'Сумма');
  });

  test('табуляция как разделитель', () => {
    const rows = fileImport.parseCsv('Сумма\tОписание\n12\tкофе');
    assert.deepStrictEqual(rows[1], ['12', 'кофе']);
  });

  test('пустые строки выбрасываются', () => {
    const rows = fileImport.parseCsv('Сумма,Описание\n\n12,кофе\n\n');
    assert.strictEqual(rows.length, 2);
  });
});

group('Импорт файла: суммы и даты', () => {
  test('форматы сумм из выгрузок', () => {
    assert.deepStrictEqual(fileImport.parseAmountCell('1 234,56'), { amount: 1234.56, negative: false });
    assert.deepStrictEqual(fileImport.parseAmountCell('1,234.56'), { amount: 1234.56, negative: false });
    assert.deepStrictEqual(fileImport.parseAmountCell('-500'), { amount: 500, negative: true });
    assert.deepStrictEqual(fileImport.parseAmountCell('(500)'), { amount: 500, negative: true });
    assert.deepStrictEqual(fileImport.parseAmountCell('500 ₽'), { amount: 500, negative: false });
    assert.deepStrictEqual(fileImport.parseAmountCell(-42), { amount: 42, negative: true });
  });

  test('нули и мусор суммой не считаются', () => {
    assert.strictEqual(fileImport.parseAmountCell('0'), null);
    assert.strictEqual(fileImport.parseAmountCell('итого'), null);
    assert.strictEqual(fileImport.parseAmountCell(''), null);
  });

  test('форматы дат, включая серийный номер Excel', () => {
    assert.strictEqual(fileImport.parseDateCell('01.12.2026'), '2026-12-01');
    assert.strictEqual(fileImport.parseDateCell('2026-11-28'), '2026-11-28');
    assert.strictEqual(fileImport.parseDateCell('28/11/26'), '2026-11-28');
    assert.strictEqual(fileImport.parseDateCell(46000), '2025-12-09');
    assert.strictEqual(fileImport.parseDateCell('не дата'), null);
  });

  test('валюта из ячейки', () => {
    assert.strictEqual(fileImport.parseCurrencyCell('RUB'), 'RUB');
    assert.strictEqual(fileImport.parseCurrencyCell('12,5 €'), 'EUR');
    assert.strictEqual(fileImport.parseCurrencyCell('грн'), 'UAH');
    assert.strictEqual(fileImport.parseCurrencyCell(''), null);
  });
});

group('Импорт файла: столбцы и строки', () => {
  test('столбцы узнаются по заголовку', () => {
    const mapping = fileImport.detectColumns(['Дата операции', 'Назначение', 'Сумма', 'Валюта']);
    assert.deepStrictEqual(mapping, { date: 0, description: 1, amount: 2, currency: 3 });
  });

  test('простой формат «сумма, куда» тоже распознаётся', () => {
    const mapping = fileImport.detectColumns(['Сумма', 'Куда']);
    assert.ok(mapping);
    assert.strictEqual(mapping.amount, 0);
    assert.strictEqual(mapping.description, 1);
  });

  test('одна колонка свободного текста уходит на разбор моделью', () => {
    const { records, unparsed, mapping } = fileImport.rowsToRecords([['кофе 150'], ['такси 300']]);
    assert.strictEqual(mapping, null);
    assert.strictEqual(records.length, 0);
    assert.strictEqual(unparsed.length, 2);
  });

  test('два столбца «расход» и «доход» разводятся по типу', () => {
    const rows = [
      ['Дата', 'Описание', 'Списание', 'Поступление'],
      ['01.12.2026', 'Продукты', '1200', ''],
      ['02.12.2026', 'Зарплата', '', '90000']
    ];
    const { records } = fileImport.rowsToRecords(rows);
    assert.strictEqual(records[0].type, 'expense');
    assert.strictEqual(records[0].amount, 1200);
    assert.strictEqual(records[1].type, 'income');
    assert.strictEqual(records[1].amount, 90000);
  });

  test('строка без суммы не превращается в операцию', () => {
    const rows = [['Сумма', 'Описание'], ['', 'Итого'], ['12', 'кофе']];
    const { records, unparsed } = fileImport.rowsToRecords(rows);
    assert.strictEqual(records.length, 1);
    assert.strictEqual(unparsed.length, 1);
  });

  test('ручная табличка без минусов — это расходы', () => {
    const { records } = fileImport.rowsToRecords([['Сумма', 'Куда'], ['12', 'продукты'], ['30', 'бензин']]);
    const policy = inferTypePolicy(records);
    assert.strictEqual(policy.signMeansDirection, false);
    assert.strictEqual(policy.defaultType, 'expense');
  });

  test('выгрузка со знаками — знак означает направление', () => {
    const { records } = fileImport.rowsToRecords([['Сумма', 'Описание'], ['-12', 'продукты'], ['5000', 'зарплата']]);
    const policy = inferTypePolicy(records);
    assert.strictEqual(policy.signMeansDirection, true);
  });

  test('формат файла определяется по расширению и MIME', () => {
    assert.strictEqual(fileImport.detectKind('выписка.csv', ''), 'csv');
    assert.strictEqual(fileImport.detectKind('выписка.XLSX', ''), 'xlsx');
    assert.strictEqual(fileImport.detectKind('файл', 'application/pdf'), 'pdf');
    assert.strictEqual(fileImport.detectKind('картинка.png', 'image/png'), null);
  });
});

group('Импорт файла: столбцы без заголовка', () => {
  test('её формат «цифра и куда пошло» разбирается кодом, а не моделью', () => {
    const rows = fileImport.parseCsv('300,такси домой\n1200,продукты\n4500,заправка');
    const { records, mappingSource } = fileImport.rowsToRecords(rows);
    assert.strictEqual(mappingSource, 'content');
    assert.strictEqual(records.length, 3);
    assert.strictEqual(records[0].amount, 300);
    assert.strictEqual(records[0].description, 'такси домой');
    assert.strictEqual(records[0].line, 1);
  });

  test('обратный порядок столбцов тоже понимается', () => {
    const { records, mapping } = fileImport.rowsToRecords(fileImport.parseCsv('такси,300\nкофе,250'));
    assert.strictEqual(mapping.amount, 1);
    assert.strictEqual(mapping.description, 0);
    assert.strictEqual(records[0].amount, 300);
    assert.strictEqual(records[0].description, 'такси');
  });

  test('дата не путается с суммой', () => {
    const { records, mapping } = fileImport.rowsToRecords(
      fileImport.parseCsv('01.12.2026,такси,-300\n28.11.2026,кофе,-250')
    );
    assert.strictEqual(mapping.date, 0);
    assert.strictEqual(mapping.amount, 2);
    assert.strictEqual(records[0].date, '2026-12-01');
    assert.strictEqual(records[0].amount, 300);
    assert.strictEqual(records[0].type, 'expense');
  });

  test('последний числовой столбец — остаток по счёту, а не операция', () => {
    const { mapping } = fileImport.rowsToRecords(
      fileImport.parseCsv('01.12.2026,такси,-300,15000\n28.11.2026,кофе,-250,14750')
    );
    assert.strictEqual(mapping.amount, 2);
  });

  test('неузнанная шапка пропускается, а не идёт в модель', () => {
    const rows = fileImport.parseCsv('Operation date,Merchant,Sum\n01.12.2026,Taxi,-300\n28.11.2026,Coffee,-250\n27.11.2026,Pharmacy,-890');
    const { records, unparsed } = fileImport.rowsToRecords(rows);
    assert.strictEqual(records.length, 3);
    assert.strictEqual(unparsed.length, 0);
    assert.strictEqual(records[0].line, 2);
  });

  test('итоговая строка остаётся на усмотрение модели', () => {
    const rows = fileImport.parseCsv('300,такси\n1200,продукты\n250,кофе\nИтого,1750');
    const { records, unparsed } = fileImport.rowsToRecords(rows);
    assert.strictEqual(records.length, 3);
    assert.strictEqual(unparsed.length, 1);
    assert.ok(unparsed[0].text.includes('Итого'));
  });

  test('числа 20000-60000 не принимаются за excel-даты', () => {
    assert.strictEqual(fileImport.looksLikeDateCell('25000'), false);
    assert.strictEqual(fileImport.looksLikeDateCell('01.12.2026'), true);
    assert.strictEqual(fileImport.looksLikeDateCell(new Date('2026-12-01')), true);
    const { records } = fileImport.rowsToRecords(fileImport.parseCsv('25000,зарплата\n30000,премия'));
    assert.strictEqual(records.length, 2);
    assert.strictEqual(records[0].amount, 25000);
  });

  test('без числового столбца строки идут в модель как раньше', () => {
    assert.strictEqual(fileImport.inferColumnsByContent([['такси', 'наличными'], ['кофе', 'картой']]), null);
  });
});

group('Дата проведения задним числом', () => {
  const now = new Date('2026-12-01T10:00:00Z');

  test('словами и цифрами', () => {
    assert.strictEqual(parseDateHint('за 28 ноября', now), '2026-11-28');
    assert.strictEqual(parseDateHint('28.11', now), '2026-11-28');
    assert.strictEqual(parseDateHint('2026-11-15', now), '2026-11-15');
    assert.strictEqual(parseDateHint('15/11/26', now), '2026-11-15');
  });

  test('относительные даты, включая кириллические словоформы', () => {
    assert.strictEqual(parseDateHint('вчера', now), '2026-11-30');
    assert.strictEqual(parseDateHint('позавчера', now), '2026-11-29');
    assert.strictEqual(parseDateHint('проведи вчерашним числом', now), '2026-11-30');
    assert.strictEqual(parseDateHint('3 дня назад', now), '2026-11-28');
  });

  test('дата без года берётся из прошлого, а не из будущего', () => {
    assert.strictEqual(parseDateHint('30.12', now), '2025-12-30');
    assert.strictEqual(parseDateHint('за 5 января', now), '2026-01-05');
  });

  test('далёкое будущее не принимается', () => {
    assert.strictEqual(parseDateHint('01.01.2030', now), null);
  });

  test('фраза без даты — null', () => {
    assert.strictEqual(parseDateHint('проведи этот файл', now), null);
    assert.strictEqual(parseDateHint('', now), null);
  });

  test('человеческий формат для сообщений', () => {
    assert.strictEqual(formatDateHuman('2026-11-28'), '28 ноября 2026');
  });
});

group('Дата проведения в тексте операции', () => {
  const now = new Date('2026-12-01T10:00:00Z');

  test('относительные слова работают и на старом пути', () => {
    assert.strictEqual(operationDate('вчера такси 3 евро', now), '2026-11-30');
    assert.strictEqual(operationDate('позавчера кофе 250', now), '2026-11-29');
    assert.strictEqual(operationDate('3 дня назад обед 900', now), '2026-11-28');
  });

  test('сумма с точкой не читается как дата', () => {
    assert.strictEqual(operationDate('кофе 4.5', now), '2026-12-01');
    assert.strictEqual(operationDate('15.5 евро такси', now), '2026-12-01');
    assert.strictEqual(operationDate('такси 300', now), '2026-12-01');
  });

  test('месяц узнаётся только целым словом', () => {
    assert.strictEqual(monthFromWord('мая'), 5);
    assert.strictEqual(monthFromWord('ноября'), 11);
    assert.strictEqual(monthFromWord('августе'), 8);
    assert.strictEqual(monthFromWord('магазина'), null);
    assert.strictEqual(monthFromWord('мартини'), null);
    assert.strictEqual(monthFromWord('маршрутка'), null);
  });

  test('«2 магазина 500» — это не 2 мая', () => {
    assert.strictEqual(operationDate('2 магазина 500', now), '2026-12-01');
    assert.strictEqual(operationDate('мартини 900', now), '2026-12-01');
  });

  test('явная дата принимается', () => {
    assert.strictEqual(operationDate('28 ноября продукты 1200', now), '2026-11-28');
    assert.strictEqual(operationDate('2026-11-28 кофе', now), '2026-11-28');
    assert.strictEqual(operationDate('30.11.2026 такси', now), '2026-11-30');
    assert.strictEqual(operationDate('за 28.11 продукты', now), '2026-11-28');
  });

  test('«28.11» без предлога в тексте операции не дата', () => {
    assert.strictEqual(parseDateHint('28.11', now), '2026-11-28');
    assert.strictEqual(parseDateHint('продукты 28.11', now, { numericNeedsMarker: true }), null);
  });

  test('формат даты для подтверждений', () => {
    assert.strictEqual(formatDateShort('2026-11-30'), '30.11.2026');
    assert.strictEqual(formatDateShort(null), '');
  });
});

console.log(`\n${failed === 0 ? '✅' : '❌'} Пройдено: ${passed}, провалено: ${failed}\n`);
process.exit(failed === 0 ? 0 : 1);
