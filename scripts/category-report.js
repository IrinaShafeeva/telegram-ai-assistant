#!/usr/bin/env node
/**
 * Отчёт «было → станет» перед сведением категорий к единому списку.
 *
 *   npm run report:categories
 *
 * Скрипт НИЧЕГО не меняет в базе. Он только показывает:
 *   • какие строки категорий реально лежат в expenses / incomes и сколько записей;
 *   • во что каждая превратится после канонизации;
 *   • какие строки не распознаны (кастомные категории — останутся как есть);
 *   • сколько категорий склеится в одну (это и есть причина размазанной аналитики).
 *
 * Результат пишется в scripts/category-migration-plan.json — он станет входом
 * для миграции 012, когда отчёт будет одобрен.
 */

require('dotenv').config();

const fs = require('fs');
const path = require('path');

// Проверяем доступ к базе ДО импорта клиента: createClient падает в
// конструкторе без URL — иначе вместо понятного сообщения будет стектрейс.
if (!process.env.SUPABASE_URL || !(process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)) {
  console.error('❌ Нужны SUPABASE_URL и SUPABASE_SERVICE_KEY (в .env).');
  process.exit(2);
}

const { supabase } = require('../src/services/supabase');
const { canonicalizeCategory, canonicalLabel } = require('../src/config/taxonomy');

const PAGE_SIZE = 1000;

async function fetchAll(table, columns) {
  const rows = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from(table)
      .select(columns)
      .range(from, from + PAGE_SIZE - 1);

    if (error) {
      if (/does not exist|could not find the table/i.test(error.message || '')) {
        console.log(`  (таблицы ${table} нет — пропускаю)`);
        return rows;
      }
      throw new Error(`${table}: ${error.message}`);
    }
    rows.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) break;
  }
  return rows;
}

function tally(rows, type) {
  const map = new Map();
  for (const row of rows) {
    const raw = (row.category === null || row.category === undefined || String(row.category).trim() === '')
      ? '(пусто)'
      : String(row.category).trim();
    const key = `${raw}`;
    const entry = map.get(key) || { raw, type, count: 0, amount: 0 };
    entry.count += 1;
    entry.amount += Math.abs(parseFloat(row.amount) || 0);
    map.set(key, entry);
  }
  return [...map.values()];
}

function buildPlan(entries) {
  const plan = [];
  for (const entry of entries) {
    const canonical = entry.raw === '(пусто)'
      ? null
      : canonicalizeCategory(entry.raw, { type: entry.type });
    plan.push({
      ...entry,
      canonicalSlug: canonical?.slug || null,
      canonicalLabel: canonical ? canonical.label : null,
      action: !canonical
        ? 'keep_custom'
        : (canonicalLabel(entry.raw, { type: entry.type }) === entry.raw ? 'already_canonical' : 'rename')
    });
  }
  return plan;
}

function printSection(title, plan) {
  console.log(`\n${title}`);
  if (plan.length === 0) {
    console.log('  нет данных');
    return;
  }

  const renames = plan.filter(p => p.action === 'rename').sort((a, b) => b.count - a.count);
  const canonical = plan.filter(p => p.action === 'already_canonical').sort((a, b) => b.count - a.count);
  const custom = plan.filter(p => p.action === 'keep_custom').sort((a, b) => b.count - a.count);

  if (renames.length > 0) {
    console.log('\n  ПЕРЕИМЕНУЕТСЯ:');
    for (const row of renames) {
      console.log(`    ${String(row.count).padStart(5)} зап.  «${row.raw}» → «${row.canonicalLabel}»`);
    }
  }

  if (canonical.length > 0) {
    console.log('\n  УЖЕ В КАНОНЕ (не меняется):');
    for (const row of canonical) {
      console.log(`    ${String(row.count).padStart(5)} зап.  «${row.raw}»`);
    }
  }

  if (custom.length > 0) {
    console.log('\n  НЕ РАСПОЗНАНО — останется как есть (это твои кастомные категории):');
    for (const row of custom) {
      console.log(`    ${String(row.count).padStart(5)} зап.  «${row.raw}»`);
    }
  }

  // Что во что склеится — главный ответ на «аналитика врёт».
  const groups = new Map();
  for (const row of plan) {
    if (!row.canonicalLabel) continue;
    const list = groups.get(row.canonicalLabel) || [];
    list.push(row);
    groups.set(row.canonicalLabel, list);
  }
  const merges = [...groups.entries()].filter(([, list]) => list.length > 1);
  if (merges.length > 0) {
    console.log('\n  СКЛЕИТСЯ В ОДНУ КАТЕГОРИЮ (сейчас это разные строки в аналитике):');
    for (const [label, list] of merges.sort((a, b) => b[1].length - a[1].length)) {
      const total = list.reduce((sum, row) => sum + row.count, 0);
      console.log(`    «${label}» ← ${list.map(row => `«${row.raw}» (${row.count})`).join(' + ')}  = ${total} зап.`);
    }
  }
}

(async () => {
  console.log('📥 Читаю категории из базы (только чтение, ничего не меняю)…');

  const [expenses, incomes, customCategories, plannedPayments, plannedIncomes] = await Promise.all([
    fetchAll('expenses', 'category, amount'),
    fetchAll('incomes', 'category, amount'),
    fetchAll('custom_categories', 'name, keywords, emoji'),
    fetchAll('planned_payments', 'category, amount'),
    fetchAll('planned_incomes', 'category, amount')
  ]);

  const expensePlan = buildPlan(tally(expenses, 'expense'));
  const incomePlan = buildPlan(tally(incomes, 'income'));
  const plannedPlan = buildPlan([
    ...tally(plannedPayments, 'expense'),
    ...tally(plannedIncomes, 'income')
  ]);

  console.log(`\nВсего: ${expenses.length} расходов, ${incomes.length} доходов, ${customCategories.length} кастомных категорий.`);

  printSection('════ РАСХОДЫ ════', expensePlan);
  printSection('════ ДОХОДЫ ════', incomePlan);
  printSection('════ ПЛАНОВЫЕ ПЛАТЕЖИ И ДОХОДЫ ════', plannedPlan);

  if (customCategories.length > 0) {
    console.log('\n════ ТВОИ КАСТОМНЫЕ КАТЕГОРИИ (сохраняются полностью) ════');
    for (const category of customCategories) {
      const canonical = canonicalizeCategory(category.name, { type: 'expense' });
      const note = canonical ? `совпадает с канонической «${canonical.label}»` : 'уникальная, останется своей';
      console.log(`  ${category.emoji || ''} ${category.name} — ${note}`);
      if (category.keywords) console.log(`      ключевые слова: ${category.keywords}`);
    }
  }

  const renameCount = [...expensePlan, ...incomePlan, ...plannedPlan].filter(row => row.action === 'rename')
    .reduce((sum, row) => sum + row.count, 0);

  console.log(`\n📊 Итог: переименование затронет ${renameCount} записей. Данные (суммы, даты, описания) не меняются — только название категории.`);

  const planPath = path.join(__dirname, 'category-migration-plan.json');
  fs.writeFileSync(planPath, JSON.stringify({
    createdAt: new Date().toISOString(),
    expenses: expensePlan,
    incomes: incomePlan,
    planned: plannedPlan,
    customCategories
  }, null, 2));
  console.log(`📄 План миграции: ${planPath}\n`);
  process.exit(0);
})().catch(error => {
  console.error(`❌ ${error.message}`);
  process.exit(1);
});
