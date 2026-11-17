-- Отчёт по категориям без локальных ключей: выполнить в Supabase SQL Editor.
--
-- Нужен, если SUPABASE_URL / SUPABASE_SERVICE_KEY лежат только на хостинге,
-- и запустить `npm run report:categories` локально нельзя.
--
-- Запрос только читает. Пришли результат — на его основе я сделаю миграцию
-- сведения категорий ровно под реальные данные.

-- 1. Какие строки категорий реально лежат в транзакциях и сколько их
WITH cats AS (
  SELECT
    'expense'::text AS kind,
    COALESCE(NULLIF(TRIM(category), ''), '(пусто)') AS category,
    COUNT(*) AS records,
    SUM(ABS(amount)) AS total_amount,
    MIN(expense_date) AS first_seen,
    MAX(expense_date) AS last_seen
  FROM expenses
  GROUP BY 1, 2

  UNION ALL

  SELECT
    'income'::text AS kind,
    COALESCE(NULLIF(TRIM(category), ''), '(пусто)') AS category,
    COUNT(*) AS records,
    SUM(ABS(amount)) AS total_amount,
    MIN(income_date) AS first_seen,
    MAX(income_date) AS last_seen
  FROM incomes
  GROUP BY 1, 2
)
SELECT
  kind,
  category,
  records,
  ROUND(total_amount::numeric, 2) AS total_amount,
  first_seen,
  last_seen
FROM cats
ORDER BY kind, records DESC;

-- 2. Кастомные категории пользователей (их канон не тронет)
-- SELECT user_id, emoji, name, keywords FROM custom_categories ORDER BY user_id, name;

-- 3. Категории плановых платежей и доходов семейного бюджета
-- SELECT 'planned_payment' AS source, COALESCE(NULLIF(TRIM(category), ''), '(пусто)') AS category, COUNT(*) AS records
-- FROM planned_payments GROUP BY 1, 2
-- UNION ALL
-- SELECT 'planned_income', COALESCE(NULLIF(TRIM(category), ''), '(пусто)'), COUNT(*)
-- FROM planned_incomes GROUP BY 1, 2
-- ORDER BY source, records DESC;

-- 4. Проверка, что телеметрия из миграции 011 на месте
-- SELECT
--   (SELECT COUNT(*) FROM agent_traces) AS traces,
--   (SELECT COUNT(*) FROM transaction_corrections) AS corrections,
--   (SELECT COUNT(*) FROM learned_rules) AS rules;
