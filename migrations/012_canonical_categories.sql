-- Этап 1: сведение категорий к единому канону.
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
    '\s+', ' ', 'g'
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

  ('food', 'expense', 'Еда и рестораны'),
  ('еда', 'expense', 'Еда и рестораны'),
  ('еда и напитки', 'expense', 'Еда и рестораны'),
  ('продукты', 'expense', 'Еда и рестораны'),
  ('продукты питания', 'expense', 'Еда и рестораны'),
  ('питание', 'expense', 'Еда и рестораны'),
  ('кафе', 'expense', 'Еда и рестораны'),
  ('кафе и рестораны', 'expense', 'Еда и рестораны'),
  ('рестораны', 'expense', 'Еда и рестораны'),
  ('ресторан', 'expense', 'Еда и рестораны'),
  ('groceries', 'expense', 'Еда и рестораны'),
  ('доставка еды', 'expense', 'Еда и рестораны'),
  ('кофе', 'expense', 'Еда и рестораны'),
  ('transport', 'expense', 'Транспорт'),
  ('такси', 'expense', 'Транспорт'),
  ('проезд', 'expense', 'Транспорт'),
  ('бензин', 'expense', 'Транспорт'),
  ('топливо', 'expense', 'Транспорт'),
  ('авто', 'expense', 'Транспорт'),
  ('автомобиль', 'expense', 'Транспорт'),
  ('машина', 'expense', 'Транспорт'),
  ('парковка', 'expense', 'Транспорт'),
  ('taxi', 'expense', 'Транспорт'),
  ('housing', 'expense', 'Жильё'),
  ('аренда', 'expense', 'Жильё'),
  ('аренда жилья', 'expense', 'Жильё'),
  ('квартира', 'expense', 'Жильё'),
  ('ипотека', 'expense', 'Жильё'),
  ('rent', 'expense', 'Жильё'),
  ('utilities', 'expense', 'Коммуналка'),
  ('коммунальные', 'expense', 'Коммуналка'),
  ('жкх', 'expense', 'Коммуналка'),
  ('свет', 'expense', 'Коммуналка'),
  ('газ', 'expense', 'Коммуналка'),
  ('вода', 'expense', 'Коммуналка'),
  ('электричество', 'expense', 'Коммуналка'),
  ('home', 'expense', 'Дом и быт'),
  ('дом', 'expense', 'Дом и быт'),
  ('быт', 'expense', 'Дом и быт'),
  ('хозтовары', 'expense', 'Дом и быт'),
  ('хозяйственные', 'expense', 'Дом и быт'),
  ('ремонт', 'expense', 'Дом и быт'),
  ('мебель', 'expense', 'Дом и быт'),
  ('уборка', 'expense', 'Дом и быт'),
  ('communication', 'expense', 'Связь и интернет'),
  ('связь', 'expense', 'Связь и интернет'),
  ('интернет', 'expense', 'Связь и интернет'),
  ('телефон', 'expense', 'Связь и интернет'),
  ('мобильная связь', 'expense', 'Связь и интернет'),
  ('internet', 'expense', 'Связь и интернет'),
  ('subscriptions', 'expense', 'Подписки'),
  ('подписка', 'expense', 'Подписки'),
  ('сервисы', 'expense', 'Подписки'),
  ('clothes', 'expense', 'Одежда и красота'),
  ('одежда', 'expense', 'Одежда и красота'),
  ('красота', 'expense', 'Одежда и красота'),
  ('обувь', 'expense', 'Одежда и красота'),
  ('косметика', 'expense', 'Одежда и красота'),
  ('салон', 'expense', 'Одежда и красота'),
  ('beauty', 'expense', 'Одежда и красота'),
  ('health', 'expense', 'Здоровье'),
  ('аптека', 'expense', 'Здоровье'),
  ('лекарства', 'expense', 'Здоровье'),
  ('врач', 'expense', 'Здоровье'),
  ('клиника', 'expense', 'Здоровье'),
  ('медицина', 'expense', 'Здоровье'),
  ('анализы', 'expense', 'Здоровье'),
  ('fun', 'expense', 'Развлечения'),
  ('досуг', 'expense', 'Развлечения'),
  ('кино', 'expense', 'Развлечения'),
  ('бар', 'expense', 'Развлечения'),
  ('хобби', 'expense', 'Развлечения'),
  ('отдых', 'expense', 'Развлечения'),
  ('путешествия', 'expense', 'Развлечения'),
  ('entertainment', 'expense', 'Развлечения'),
  ('education', 'expense', 'Образование'),
  ('учеба', 'expense', 'Образование'),
  ('курсы', 'expense', 'Образование'),
  ('книги', 'expense', 'Образование'),
  ('школа', 'expense', 'Образование'),
  ('kids', 'expense', 'Дети'),
  ('ребенок', 'expense', 'Дети'),
  ('садик', 'expense', 'Дети'),
  ('игрушки', 'expense', 'Дети'),
  ('pets', 'expense', 'Питомцы'),
  ('животные', 'expense', 'Питомцы'),
  ('кот', 'expense', 'Питомцы'),
  ('собака', 'expense', 'Питомцы'),
  ('корм', 'expense', 'Питомцы'),
  ('ветеринар', 'expense', 'Питомцы'),
  ('shopping', 'expense', 'Покупки'),
  ('шопинг', 'expense', 'Покупки'),
  ('маркетплейс', 'expense', 'Покупки'),
  ('техника', 'expense', 'Покупки'),
  ('электроника', 'expense', 'Покупки'),
  ('credits', 'expense', 'Кредиты'),
  ('кредит', 'expense', 'Кредиты'),
  ('займ', 'expense', 'Кредиты'),
  ('рассрочка', 'expense', 'Кредиты'),
  ('долг', 'expense', 'Кредиты'),
  ('credit', 'expense', 'Кредиты'),
  ('loan', 'expense', 'Кредиты'),
  ('taxes', 'expense', 'Налоги'),
  ('налог', 'expense', 'Налоги'),
  ('взносы', 'expense', 'Налоги'),
  ('пошлина', 'expense', 'Налоги'),
  ('insurance', 'expense', 'Страховки'),
  ('страховка', 'expense', 'Страховки'),
  ('страхование', 'expense', 'Страховки'),
  ('finance', 'expense', 'Финансы'),
  ('банк', 'expense', 'Финансы'),
  ('комиссия', 'expense', 'Финансы'),
  ('комиссии', 'expense', 'Финансы'),
  ('проценты', 'expense', 'Финансы'),
  ('обслуживание', 'expense', 'Финансы'),
  ('other', 'expense', 'Прочее'),
  ('другое', 'expense', 'Прочее'),
  ('разное', 'expense', 'Прочее'),
  ('без категории', 'expense', 'Прочее'),
  ('misc', 'expense', 'Прочее'),
  ('salary', 'income', 'Зарплата'),
  ('зп', 'income', 'Зарплата'),
  ('оклад', 'income', 'Зарплата'),
  ('аванс', 'income', 'Зарплата'),
  ('freelance', 'income', 'Фриланс'),
  ('подработка', 'income', 'Фриланс'),
  ('заказ', 'income', 'Фриланс'),
  ('contract', 'income', 'Договор'),
  ('контракт', 'income', 'Договор'),
  ('гонорар', 'income', 'Договор'),
  ('sales', 'income', 'Продажи'),
  ('продажа', 'income', 'Продажи'),
  ('выручка', 'income', 'Продажи'),
  ('revenue', 'income', 'Продажи'),
  ('rent income', 'income', 'Аренда'),
  ('сдача', 'income', 'Аренда'),
  ('арендный доход', 'income', 'Аренда'),
  ('rent', 'income', 'Аренда'),
  ('benefits', 'income', 'Пенсия/пособия'),
  ('пенсия', 'income', 'Пенсия/пособия'),
  ('пособие', 'income', 'Пенсия/пособия'),
  ('пособия', 'income', 'Пенсия/пособия'),
  ('выплата', 'income', 'Пенсия/пособия'),
  ('gifts', 'income', 'Подарки'),
  ('подарок', 'income', 'Подарки'),
  ('other income', 'income', 'Прочие доходы'),
  ('прочий доход', 'income', 'Прочие доходы'),
  ('другие доходы', 'income', 'Прочие доходы'),
  ('прочее', 'income', 'Прочие доходы'),
  ('другое', 'income', 'Прочие доходы'),
  ('разное', 'income', 'Прочие доходы')
ON CONFLICT (alias, kind) DO UPDATE SET canon = EXCLUDED.canon;


-- expenses: расходы
-- Сначала бэкап того, что изменится, потом само обновление.
INSERT INTO category_migration_backup (source_table, row_id, old_category, new_category)
SELECT 'expenses', t.id, t.category, m.canon
FROM expenses t
JOIN category_canon_map m ON m.alias = category_norm(t.category) AND m.kind = 'expense'
WHERE t.category IS NOT NULL
  AND t.category <> m.canon
    AND NOT EXISTS (
      SELECT 1 FROM custom_categories c
      WHERE c.user_id = t.user_id
        AND category_norm(c.name) = category_norm(t.category)
    );

UPDATE expenses t
SET category = m.canon
FROM category_canon_map m
WHERE m.alias = category_norm(t.category)
  AND m.kind = 'expense'
  AND t.category IS NOT NULL
  AND t.category <> m.canon
    AND NOT EXISTS (
      SELECT 1 FROM custom_categories c
      WHERE c.user_id = t.user_id
        AND category_norm(c.name) = category_norm(t.category)
    );


-- incomes: доходы
-- Сначала бэкап того, что изменится, потом само обновление.
INSERT INTO category_migration_backup (source_table, row_id, old_category, new_category)
SELECT 'incomes', t.id, t.category, m.canon
FROM incomes t
JOIN category_canon_map m ON m.alias = category_norm(t.category) AND m.kind = 'income'
WHERE t.category IS NOT NULL
  AND t.category <> m.canon
    AND NOT EXISTS (
      SELECT 1 FROM custom_categories c
      WHERE c.user_id = t.user_id
        AND category_norm(c.name) = category_norm(t.category)
    );

UPDATE incomes t
SET category = m.canon
FROM category_canon_map m
WHERE m.alias = category_norm(t.category)
  AND m.kind = 'income'
  AND t.category IS NOT NULL
  AND t.category <> m.canon
    AND NOT EXISTS (
      SELECT 1 FROM custom_categories c
      WHERE c.user_id = t.user_id
        AND category_norm(c.name) = category_norm(t.category)
    );


-- planned_payments: расходы
-- Сначала бэкап того, что изменится, потом само обновление.
INSERT INTO category_migration_backup (source_table, row_id, old_category, new_category)
SELECT 'planned_payments', t.id, t.category, m.canon
FROM planned_payments t
JOIN category_canon_map m ON m.alias = category_norm(t.category) AND m.kind = 'expense'
WHERE t.category IS NOT NULL
  AND t.category <> m.canon;

UPDATE planned_payments t
SET category = m.canon
FROM category_canon_map m
WHERE m.alias = category_norm(t.category)
  AND m.kind = 'expense'
  AND t.category IS NOT NULL
  AND t.category <> m.canon;


-- planned_incomes: доходы
-- Сначала бэкап того, что изменится, потом само обновление.
INSERT INTO category_migration_backup (source_table, row_id, old_category, new_category)
SELECT 'planned_incomes', t.id, t.category, m.canon
FROM planned_incomes t
JOIN category_canon_map m ON m.alias = category_norm(t.category) AND m.kind = 'income'
WHERE t.category IS NOT NULL
  AND t.category <> m.canon;

UPDATE planned_incomes t
SET category = m.canon
FROM category_canon_map m
WHERE m.alias = category_norm(t.category)
  AND m.kind = 'income'
  AND t.category IS NOT NULL
  AND t.category <> m.canon;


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
