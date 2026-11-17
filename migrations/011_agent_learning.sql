-- Этап 0 оптимизации: измеримость и обучение на правках.
--
-- Три таблицы:
--   agent_traces           — что пользователь написал и что бот из этого понял
--   transaction_corrections — какие правки пользователь внёс руками (золотая разметка)
--   learned_rules           — правила, выученные из этих правок (заполняет этап 4)
--
-- Таблицы только дописываются, ничего существующего не меняется.
-- Бот работает и без них: если миграция не запущена, логирование само
-- отключается (см. src/services/learning.js).

CREATE TABLE IF NOT EXISTS agent_traces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
  chat_id BIGINT,
  temp_id VARCHAR(32),
  input_kind VARCHAR(10) NOT NULL DEFAULT 'text',   -- text | voice
  raw_text TEXT NOT NULL,                            -- исходная фраза пользователя
  item_index INTEGER NOT NULL DEFAULT 0,             -- номер транзакции в сообщении
  item_count INTEGER NOT NULL DEFAULT 1,
  model VARCHAR(60),
  latency_ms INTEGER,
  parsed JSONB,            -- что вернула модель
  resolved JSONB,          -- что бот показал пользователю после правил
  resolved_by JSONB,       -- {"project":"keyword","category":"ai"} — кто принял решение
  saved BOOLEAN,           -- пользователь сохранил запись
  corrected BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_traces_user_created ON agent_traces(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_traces_temp ON agent_traces(temp_id) WHERE temp_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_agent_traces_corrected ON agent_traces(user_id, corrected) WHERE corrected;

CREATE TABLE IF NOT EXISTS transaction_corrections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
  trace_id UUID REFERENCES agent_traces(id) ON DELETE SET NULL,
  raw_text TEXT,                                     -- исходная фраза
  field VARCHAR(20) NOT NULL,                        -- category | project | type | amount | currency | description
  old_value TEXT,
  new_value TEXT,
  stage VARCHAR(16) NOT NULL DEFAULT 'before_save',  -- before_save | after_save
  decided_by VARCHAR(24),                            -- кто изначально выбрал: ai | keyword | default | …
  transaction_type VARCHAR(10),                      -- expense | income
  transaction_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_corrections_user_created ON transaction_corrections(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_corrections_field ON transaction_corrections(user_id, field);

CREATE TABLE IF NOT EXISTS learned_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
  pattern TEXT NOT NULL,                             -- нормализованная фраза-триггер
  field VARCHAR(20) NOT NULL,                        -- category | project | type
  target TEXT NOT NULL,                              -- во что превращать
  hits INTEGER NOT NULL DEFAULT 1,
  confirmed BOOLEAN NOT NULL DEFAULT FALSE,          -- пользователь подтвердил правило
  muted BOOLEAN NOT NULL DEFAULT FALSE,              -- пользователь отказался от правила
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_learned_rules_unique
  ON learned_rules(user_id, field, pattern);
CREATE INDEX IF NOT EXISTS idx_learned_rules_active
  ON learned_rules(user_id, field) WHERE NOT muted;

-- RLS. Бэкенд ходит с service-role ключом и обходит RLS, политики нужны на
-- случай прямого доступа с anon/authenticated ключом.
--
-- Политики опираются на app.current_telegram_user_id() из миграции 010. Если
-- она ещё не применена, RLS всё равно включается, но без политик: service-role
-- ключ работает как обычно, а прямой доступ с anon-ключом запрещён (это даже
-- строже). После применения 010 достаточно повторно выполнить этот файл —
-- он идемпотентный.

ALTER TABLE agent_traces ENABLE ROW LEVEL SECURITY;
ALTER TABLE transaction_corrections ENABLE ROW LEVEL SECURITY;
ALTER TABLE learned_rules ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  has_helper BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'app' AND p.proname = 'current_telegram_user_id'
  ) INTO has_helper;

  IF NOT has_helper THEN
    RAISE NOTICE 'app.current_telegram_user_id() не найдена — миграция 010 не применена. Таблицы созданы, RLS включён без политик: бот (service-role) работает, прямой доступ с anon-ключом закрыт. Примените 010 и выполните этот файл снова, чтобы добавить политики.';
    RETURN;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'agent_traces' AND policyname = 'agent_traces_own_rows') THEN
    CREATE POLICY agent_traces_own_rows ON agent_traces
      USING (user_id = app.current_telegram_user_id())
      WITH CHECK (user_id = app.current_telegram_user_id());
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'transaction_corrections' AND policyname = 'corrections_own_rows') THEN
    CREATE POLICY corrections_own_rows ON transaction_corrections
      USING (user_id = app.current_telegram_user_id())
      WITH CHECK (user_id = app.current_telegram_user_id());
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'learned_rules' AND policyname = 'learned_rules_own_rows') THEN
    CREATE POLICY learned_rules_own_rows ON learned_rules
      USING (user_id = app.current_telegram_user_id())
      WITH CHECK (user_id = app.current_telegram_user_id());
  END IF;
END
$$;
