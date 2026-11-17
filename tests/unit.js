/**
 * Юнит-тесты без фреймворка: `npm run test:unit`.
 * Покрывают чистую логику, из-за которой бот раньше ошибался в категориях
 * и проектах. Запускаются за миллисекунды, не требуют ни базы, ни ключей.
 */

const assert = require('assert');
const taxonomy = require('../src/config/taxonomy');
const resolve = require('../src/utils/resolveTransaction');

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

console.log(`\n${failed === 0 ? '✅' : '❌'} Пройдено: ${passed}, провалено: ${failed}\n`);
process.exit(failed === 0 ? 0 : 1);
