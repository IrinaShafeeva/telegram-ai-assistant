#!/usr/bin/env node
/**
 * Качество разбора на реальных данных: сколько записей бот понял без правок.
 *
 *   npm run report:quality              — за 30 дней по всем пользователям
 *   npm run report:quality -- --days=7
 *   npm run report:quality -- --user=123456789
 *
 * Работает по таблицам из миграции 011. Если миграция не применена или
 * статистики ещё нет — скажет об этом и не упадёт.
 */

require('dotenv').config();

// Проверяем доступ к базе ДО импорта клиента: createClient падает в
// конструкторе без URL — иначе вместо понятного сообщения будет стектрейс.
if (!process.env.SUPABASE_URL || !(process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)) {
  console.error('❌ Нужны SUPABASE_URL и SUPABASE_SERVICE_KEY (в .env).');
  process.exit(2);
}

const { supabase } = require('../src/services/supabase');

const args = process.argv.slice(2);
const getArg = (name, fallback = null) => {
  const found = args.find(arg => arg.startsWith(`--${name}=`));
  return found ? found.split('=').slice(1).join('=') : fallback;
};

const days = Number(getArg('days', 30));
const userFilter = getArg('user');

(async () => {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  let tracesQuery = supabase
    .from('agent_traces')
    .select('user_id, corrected, saved, input_kind, resolved_by, latency_ms, model, raw_text, created_at')
    .gte('created_at', since)
    .order('created_at', { ascending: false });
  if (userFilter) tracesQuery = tracesQuery.eq('user_id', userFilter);

  let correctionsQuery = supabase
    .from('transaction_corrections')
    .select('field, old_value, new_value, raw_text, decided_by, stage')
    .gte('created_at', since);
  if (userFilter) correctionsQuery = correctionsQuery.eq('user_id', userFilter);

  const [traces, corrections] = await Promise.all([tracesQuery, correctionsQuery]);

  if (traces.error) {
    if (/does not exist|could not find the table/i.test(traces.error.message || '')) {
      console.log('ℹ️  Таблицы телеметрии ещё нет. Примените migrations/011_agent_learning.sql в Supabase SQL Editor.');
      process.exit(0);
    }
    throw new Error(traces.error.message);
  }

  const rows = traces.data || [];
  if (rows.length === 0) {
    console.log(`ℹ️  За последние ${days} дн. нет записей телеметрии. Данные появятся после первых транзакций с новым кодом.`);
    process.exit(0);
  }

  const corrected = rows.filter(row => row.corrected).length;
  const accuracy = Math.round(((rows.length - corrected) / rows.length) * 100);
  const latencies = rows.map(row => row.latency_ms).filter(Boolean).sort((a, b) => a - b);
  const median = latencies.length > 0 ? latencies[Math.floor(latencies.length / 2)] : null;

  console.log(`\n═══ Качество разбора за ${days} дн. ═══`);
  console.log(`  Разборов:            ${rows.length}`);
  console.log(`  Поправлено руками:   ${corrected}`);
  console.log(`  Точность:            ${accuracy}%   ← главная метрика`);
  if (median) console.log(`  Медианная задержка:  ${median} мс`);

  const byKind = rows.reduce((acc, row) => {
    acc[row.input_kind] = (acc[row.input_kind] || 0) + 1;
    return acc;
  }, {});
  console.log(`  По каналу:           ${Object.entries(byKind).map(([k, v]) => `${k}: ${v}`).join(', ')}`);

  const byDecider = rows.reduce((acc, row) => {
    const project = row.resolved_by?.project || 'unknown';
    acc[project] = (acc[project] || 0) + 1;
    return acc;
  }, {});
  console.log(`\n  Кто выбирал проект:  ${Object.entries(byDecider).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}: ${v}`).join(', ')}`);

  const fields = (corrections.data || []).reduce((acc, row) => {
    acc[row.field] = (acc[row.field] || 0) + 1;
    return acc;
  }, {});
  if (Object.keys(fields).length > 0) {
    console.log(`\n═══ Что правишь чаще всего ═══`);
    for (const [field, count] of Object.entries(fields).sort((a, b) => b[1] - a[1])) {
      console.log(`  ${field.padEnd(14)} ${count}`);
    }
  }

  // Повторяющиеся правки = кандидаты в автоматические правила (этап 4).
  const repeats = new Map();
  for (const row of corrections.data || []) {
    if (!row.raw_text || !row.new_value) continue;
    const key = `${row.field}|${row.raw_text.toLowerCase().trim()}|${row.new_value}`;
    repeats.set(key, (repeats.get(key) || 0) + 1);
  }
  const candidates = [...repeats.entries()].filter(([, count]) => count > 1).sort((a, b) => b[1] - a[1]).slice(0, 15);
  if (candidates.length > 0) {
    console.log(`\n═══ Кандидаты в правила (правила, которые ты повторяешь руками) ═══`);
    for (const [key, count] of candidates) {
      const [field, text, target] = key.split('|');
      console.log(`  ${count}×  «${text}» → ${field}: ${target}`);
    }
  }

  console.log('');
  process.exit(0);
})().catch(error => {
  console.error(`❌ ${error.message}`);
  process.exit(1);
});
