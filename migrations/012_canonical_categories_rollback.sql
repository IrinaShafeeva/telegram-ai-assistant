-- Откат миграции 012: возвращает категории к значениям до сведения.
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
