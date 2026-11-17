/**
 * Обучение на правках пользователя + измеримость качества разбора.
 *
 * Зачем: раньше каждая ручная правка категории или проекта применялась к одной
 * записи и выбрасывалась. Бот не мог стать точнее, а мы не могли сказать,
 * стал ли он лучше после правки промта. Теперь каждый разбор пишется в
 * agent_traces, каждая правка — в transaction_corrections.
 *
 * Главная метрика качества: доля записей, которые пользователь поправил руками.
 *
 * Безопасность для работающего бота:
 *  • любая ошибка логирования глотается — запись транзакции важнее телеметрии;
 *  • если миграция 011 не запущена, сервис один раз пишет предупреждение
 *    и отключается до перезапуска процесса.
 */

const { supabase } = require('./supabase');
const logger = require('../utils/logger');

const SUGGESTION_TTL_MS = 30 * 60 * 1000;

/** tempId → { traceId, userId, rawText, resolved, resolvedBy, expiresAt } */
const suggestions = new Map();

let disabled = false;
let disabledReason = null;

function isMissingTableError(error) {
  const code = error?.code || '';
  const message = String(error?.message || '');
  return code === '42P01' || code === 'PGRST205' || /relation .* does not exist|could not find the table/i.test(message);
}

function handleError(scope, error) {
  if (isMissingTableError(error)) {
    if (!disabled) {
      disabled = true;
      disabledReason = 'миграция 011_agent_learning.sql не применена';
      logger.warn(`📉 Телеметрия разбора отключена: ${disabledReason}. Бот работает как обычно.`);
    }
    return;
  }
  logger.warn(`📉 learning.${scope} failed: ${error?.message || error}`);
}

function cleanupSuggestions() {
  const now = Date.now();
  for (const [tempId, value] of suggestions.entries()) {
    if (value.expiresAt <= now) suggestions.delete(tempId);
  }
}

setInterval(cleanupSuggestions, 10 * 60 * 1000).unref?.();

/**
 * Записать разбор одного сообщения (одной транзакции из сообщения).
 *
 * @param {object} input
 * @param {string} input.tempId          id карточки подтверждения
 * @param {number|string} input.userId
 * @param {number|string} [input.chatId]
 * @param {string} input.rawText         исходная фраза пользователя
 * @param {'text'|'voice'} [input.inputKind]
 * @param {number} [input.itemIndex]
 * @param {number} [input.itemCount]
 * @param {string} [input.model]
 * @param {number} [input.latencyMs]
 * @param {object} [input.parsed]        что вернула модель
 * @param {object} [input.resolved]      что бот показал пользователю
 * @param {object} [input.resolvedBy]    {project, category} — кто принял решение
 * @returns {Promise<string|null>} traceId
 */
async function recordTrace(input) {
  const {
    tempId, userId, chatId, rawText, inputKind = 'text',
    itemIndex = 0, itemCount = 1, model, latencyMs,
    parsed, resolved, resolvedBy
  } = input || {};

  if (tempId) {
    suggestions.set(tempId, {
      traceId: null,
      userId,
      rawText,
      resolved: resolved || null,
      resolvedBy: resolvedBy || null,
      expiresAt: Date.now() + SUGGESTION_TTL_MS
    });
  }

  if (disabled || !userId || !rawText) return null;

  try {
    const { data, error } = await supabase
      .from('agent_traces')
      .insert({
        user_id: userId,
        chat_id: chatId || null,
        temp_id: tempId || null,
        input_kind: inputKind,
        raw_text: rawText,
        item_index: itemIndex,
        item_count: itemCount,
        model: model || null,
        latency_ms: latencyMs || null,
        parsed: parsed || null,
        resolved: resolved || null,
        resolved_by: resolvedBy || null
      })
      .select('id')
      .single();

    if (error) {
      handleError('recordTrace', error);
      return null;
    }

    if (tempId && suggestions.has(tempId)) {
      suggestions.get(tempId).traceId = data.id;
    }
    return data.id;
  } catch (error) {
    handleError('recordTrace', error);
    return null;
  }
}

/** Что бот предложил по этой карточке — нужно, чтобы понять, что именно поправили. */
function getSuggestion(tempId) {
  if (!tempId) return null;
  const value = suggestions.get(tempId);
  if (!value) return null;
  if (value.expiresAt <= Date.now()) {
    suggestions.delete(tempId);
    return null;
  }
  return value;
}

/**
 * Записать правку пользователя.
 *
 * @param {object} input
 * @param {number|string} input.userId
 * @param {string} input.field                 category | project | type | amount | currency | description
 * @param {string} [input.oldValue]
 * @param {string} input.newValue
 * @param {'before_save'|'after_save'} [input.stage]
 * @param {string} [input.tempId]              карточка, если правка до сохранения
 * @param {string} [input.rawText]
 * @param {string} [input.transactionType]
 * @param {string} [input.transactionId]
 */
async function recordCorrection(input) {
  const {
    userId, field, oldValue, newValue, stage = 'before_save',
    tempId, rawText, transactionType, transactionId
  } = input || {};

  if (!userId || !field || newValue === undefined || newValue === null) return;

  const normalize = value => String(value === null || value === undefined ? '' : value).trim();
  if (normalize(oldValue) === normalize(newValue)) return; // пользователь выбрал то же самое

  const suggestion = getSuggestion(tempId);
  const text = rawText || suggestion?.rawText || null;
  const decidedBy = suggestion?.resolvedBy?.[field] || null;

  logger.info(`📝 Правка: ${field} "${normalize(oldValue) || '—'}" → "${normalize(newValue)}"${text ? ` для "${text}"` : ''}`);

  if (disabled) return;

  try {
    const { error } = await supabase
      .from('transaction_corrections')
      .insert({
        user_id: userId,
        trace_id: suggestion?.traceId || null,
        raw_text: text,
        field,
        old_value: normalize(oldValue) || null,
        new_value: normalize(newValue),
        stage,
        decided_by: decidedBy,
        transaction_type: transactionType || null,
        transaction_id: transactionId || null
      });

    if (error) {
      handleError('recordCorrection', error);
      return;
    }

    if (suggestion?.traceId) {
      await supabase
        .from('agent_traces')
        .update({ corrected: true })
        .eq('id', suggestion.traceId);
    }
  } catch (error) {
    handleError('recordCorrection', error);
  }
}

/** Отметить, что карточку сохранили (знаменатель для метрики качества). */
async function markSaved(tempId) {
  const suggestion = getSuggestion(tempId);
  if (disabled || !suggestion?.traceId) return;
  try {
    const { error } = await supabase
      .from('agent_traces')
      .update({ saved: true })
      .eq('id', suggestion.traceId);
    if (error) handleError('markSaved', error);
  } catch (error) {
    handleError('markSaved', error);
  }
}

/** Точность разбора за период: 1 − доля поправленных записей. */
async function getQualityStats(userId, days = 30) {
  if (disabled) return null;
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  try {
    const [tracesResult, correctionsResult] = await Promise.all([
      supabase
        .from('agent_traces')
        .select('corrected', { count: 'exact' })
        .eq('user_id', userId)
        .gte('created_at', since),
      supabase
        .from('transaction_corrections')
        .select('field')
        .eq('user_id', userId)
        .gte('created_at', since)
    ]);

    if (tracesResult.error) {
      handleError('getQualityStats', tracesResult.error);
      return null;
    }

    const traces = tracesResult.data || [];
    const corrected = traces.filter(trace => trace.corrected).length;
    const byField = (correctionsResult.data || []).reduce((acc, row) => {
      acc[row.field] = (acc[row.field] || 0) + 1;
      return acc;
    }, {});

    return {
      days,
      total: traces.length,
      corrected,
      accuracy: traces.length > 0 ? Math.round(((traces.length - corrected) / traces.length) * 100) : null,
      byField
    };
  } catch (error) {
    handleError('getQualityStats', error);
    return null;
  }
}

/** Выученные правила пользователя (наполняет этап 4). */
async function getRules(userId, { field = null, confirmedOnly = false } = {}) {
  if (disabled || !userId) return [];
  try {
    let query = supabase
      .from('learned_rules')
      .select('pattern, field, target, hits, confirmed')
      .eq('user_id', userId)
      .eq('muted', false)
      .order('hits', { ascending: false })
      .limit(50);

    if (field) query = query.eq('field', field);
    if (confirmedOnly) query = query.eq('confirmed', true);

    const { data, error } = await query;
    if (error) {
      handleError('getRules', error);
      return [];
    }
    return data || [];
  } catch (error) {
    handleError('getRules', error);
    return [];
  }
}

function isEnabled() {
  return !disabled;
}

/**
 * Телеметрия не имеет права уронить обработку транзакции: любой отказ
 * проглатывается здесь, включая unhandled rejection при вызове без await.
 */
function safe(fn, fallback = null) {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch (error) {
      handleError(fn.name, error);
      return fallback;
    }
  };
}

module.exports = {
  recordTrace: safe(recordTrace),
  recordCorrection: safe(recordCorrection),
  getSuggestion,
  markSaved: safe(markSaved),
  getQualityStats: safe(getQualityStats),
  getRules: safe(getRules, []),
  isEnabled,
  disabledReason: () => disabledReason
};
