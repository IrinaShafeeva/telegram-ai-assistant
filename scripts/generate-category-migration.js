#!/usr/bin/env node
/**
 * Генератор миграции сведения категорий.
 *
 *   npm run generate:category-migration
 *
 * Пишет два файла:
 *   migrations/012_canonical_categories.sql           — сведение к канону
 *   migrations/012_canonical_categories_rollback.sql  — полный откат
 *
 * Карта алиасов берётся из src/config/taxonomy.js, чтобы не появился второй
 * источник истины: меняешь справочник — перегенерируешь миграцию.
 *
 * Безопасность:
 *   • перед обновлением каждая изменяемая строка пишется в
 *     category_migration_backup (старое и новое значение);
 *   • откат восстанавливает значения из этой таблицы построчно;
 *   • кастомные категории пользователя не трогаются: если у него есть своя
 *     категория с таким же названием, строка остаётся как есть;
 *   • суммы, даты, описания, проекты не меняются — только название категории.
 */

const fs = require('fs');
const path = require('path');
const { EXPENSE_CATEGORIES, INCOME_CATEGORIES, normalizeKey } = require('../src/config/taxonomy');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations');

function sqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Нормализация ровно как в SQL-функции category_norm: любой не-буквенно-цифровой
 * символ превращается в пробел. Важно, чтобы ключи совпадали: в JS-версии
 * normalizeKey, например, «Пенсия/пособия» сохраняет слэш, а в SQL — нет,
 * и такой алиас никогда бы не сматчился.
 */
function sqlNorm(value) {
  return normalizeKey(value)
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Пары (нормализованный алиас → каноническое название) для одного типа. */
function buildPairs(categories) {
  const pairs = new Map();
  for (const category of categories) {
    const canonKey = sqlNorm(category.label);
    for (const alias of [category.slug, category.label, ...category.aliases]) {
      const key = sqlNorm(alias);
      if (!key || key.length < 2) continue;
      if (key === canonKey) continue; // уже канон, обновлять нечего
      if (!pairs.has(key)) pairs.set(key, category.label);
    }
  }
  return [...pairs.entries()];
}

function valuesBlock(pairs) {
  return pairs
    .map(([alias, canon]) => `    (${sqlString(alias)}, ${sqlString(canon)})`)
    .join(',\n');
}

const expensePairs = buildPairs(EXPENSE_CATEGORIES);
const incomePairs = buildPairs(INCOME_CATEGORIES);

const header = `-- Этап 1: сведение категорий к единому канону.
--
-- СГЕНЕРИРОВАНО scripts/generate-category-migration.js из src/config/taxonomy.js.
-- Не правьте руками: поменяйте справочник и перегенерируйте.
--
-- Что делает: приводит названия категорий в expenses, incomes,
-- planned_payments и planned_incomes к единому списку. До этого «Еда»,
-- «Еда и рестораны», «Продукты» и «🍕 Еда и рестораны» были РАЗНЫМИ
-- категориями: аналитика группировала по сырой строке и размазывала суммы
-- между ними.
--
-- Что НЕ делает: не меняет суммы, даты, описания и проекты, не трогает
-- кастомные категории пользователя (если у пользователя есть своя категория
-- с таким названием, его записи остаются как есть).
--
-- Запускать можно повторно: миграция идемпотентна.
-- Откат: migrations/012_canonical_categories_rollback.sql.

-- Нормализация названия: без эмодзи и знаков, ё → е, нижний регистр,
-- одинарные пробелы. Та же логика, что в normalizeKey() в taxonomy.js.
CREATE OR REPLACE FUNCTION category_norm(value TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT btrim(regexp_replace(
    regexp_replace(lower(translate(coalesce(value, ''), 'ёЁ', 'ее')), '[^[:alnum:][:space:]]', ' ', 'g'),
    '\\s+', ' ', 'g'
  ));
$$;

-- Карта «алиас → канон». Таблица остаётся в базе: по ней видно, что и во что
-- сводилось, и её можно пересоздать генератором.
CREATE TABLE IF NOT EXISTS category_canon_map (
  alias TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('expense', 'income')),
  canon TEXT NOT NULL,
  PRIMARY KEY (alias, kind)
);

-- Бэкап изменённых строк: нужен для отката и для ответа на вопрос
-- «а что здесь было раньше».
CREATE TABLE IF NOT EXISTS category_migration_backup (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_table TEXT NOT NULL,
  row_id UUID NOT NULL,
  old_category TEXT,
  new_category TEXT,
  migrated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_category_backup_row ON category_migration_backup(source_table, row_id);

TRUNCATE category_canon_map;

INSERT INTO category_canon_map (alias, kind, canon) VALUES
`;

function valuesRows(pairs, kind) {
  return pairs
    .map(([alias, canon]) => `  (${sqlString(alias)}, '${kind}', ${sqlString(canon)})`)
    .join(',\n');
}

function migrationFor(table, kind, options = {}) {
  const respectCustom = options.respectCustom === true;
  const customGuard = respectCustom
    ? `
    AND NOT EXISTS (
      SELECT 1 FROM custom_categories c
      WHERE c.user_id = t.user_id
        AND category_norm(c.name) = category_norm(t.category)
    )`
    : '';

  return `
-- ${table}: ${kind === 'income' ? 'доходы' : 'расходы'}
-- Сначала бэкап того, что изменится, потом само обновление.
INSERT INTO category_migration_backup (source_table, row_id, old_category, new_category)
SELECT '${table}', t.id, t.category, m.canon
FROM ${table} t
JOIN category_canon_map m ON m.alias = category_norm(t.category) AND m.kind = '${kind}'
WHERE t.category IS NOT NULL
  AND t.category <> m.canon${customGuard};

UPDATE ${table} t
SET category = m.canon
FROM category_canon_map m
WHERE m.alias = category_norm(t.category)
  AND m.kind = '${kind}'
  AND t.category IS NOT NULL
  AND t.category <> m.canon${customGuard};
`;
}

const migration = [
  header,
  [valuesRows(expensePairs, 'expense'), valuesRows(incomePairs, 'income')].join(',\n') + '\nON CONFLICT (alias, kind) DO UPDATE SET canon = EXCLUDED.canon;\n',
  migrationFor('expenses', 'expense', { respectCustom: true }),
  migrationFor('incomes', 'income', { respectCustom: true }),
  migrationFor('planned_payments', 'expense'),
  migrationFor('planned_incomes', 'income'),
  `
-- Что получилось
DO $$
DECLARE
  changed INTEGER;
BEGIN
  SELECT COUNT(*) INTO changed
  FROM category_migration_backup
  WHERE migrated_at > NOW() - INTERVAL '5 minutes';
  RAISE NOTICE 'Категории сведены к канону. Изменено строк: %. Откат: migrations/012_canonical_categories_rollback.sql', changed;
END
$$;
`
].join('\n');

const rollback = `-- Откат миграции 012: возвращает категории к значениям до сведения.
--
-- СГЕНЕРИРОВАНО scripts/generate-category-migration.js.
--
-- Восстанавливает каждую строку из category_migration_backup. Строки, которые
-- вы поправили руками ПОСЛЕ миграции, тоже вернутся к старому значению —
-- если это нежелательно, сначала посмотрите, что в бэкапе:
--   SELECT * FROM category_migration_backup ORDER BY migrated_at DESC;

UPDATE expenses t
SET category = b.old_category
FROM category_migration_backup b
WHERE b.source_table = 'expenses' AND b.row_id = t.id;

UPDATE incomes t
SET category = b.old_category
FROM category_migration_backup b
WHERE b.source_table = 'incomes' AND b.row_id = t.id;

UPDATE planned_payments t
SET category = b.old_category
FROM category_migration_backup b
WHERE b.source_table = 'planned_payments' AND b.row_id = t.id;

UPDATE planned_incomes t
SET category = b.old_category
FROM category_migration_backup b
WHERE b.source_table = 'planned_incomes' AND b.row_id = t.id;

DO $$
BEGIN
  RAISE NOTICE 'Категории возвращены к значениям до миграции 012. Таблица category_migration_backup оставлена как есть.';
END
$$;
`;

fs.writeFileSync(path.join(MIGRATIONS_DIR, '012_canonical_categories.sql'), migration);
fs.writeFileSync(path.join(MIGRATIONS_DIR, '012_canonical_categories_rollback.sql'), rollback);

console.log('✅ Сгенерировано:');
console.log('   migrations/012_canonical_categories.sql');
console.log('   migrations/012_canonical_categories_rollback.sql');
console.log(`   алиасов расходов: ${expensePairs.length}, доходов: ${incomePairs.length}`);
