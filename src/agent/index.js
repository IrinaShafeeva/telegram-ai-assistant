/**
 * Агент: один цикл с инструментами вместо «промт → распарсить JSON → залатать
 * регулярками» для записи и вместо «вывалить год транзакций в промт» для
 * аналитики.
 *
 * Что заменяет:
 *   • openaiService.parseTransaction — промт на 100 строк и ручной JSON.parse;
 *   • collapseSplitTransactions — склеивание того, что модель зря разделила
 *     (правило живёт в описании инструмента);
 *   • intentClassifier — «это запись или вопрос» решает выбор инструмента
 *     моделью, а не 30 регулярок (из-за них «в августе купила кофе 500»
 *     уезжало в аналитику);
 *   • analytics.getFinancialSummary как источник цифр для модели — теперь
 *     суммы считает код (finance.js), модель только формулирует ответ.
 *
 * Что сохраняет без изменений (решения владельца продукта):
 *   • приоритет ручных правил над моделью — resolveTransaction.js;
 *   • названия категорий в базе не канонизируются до одобрения миграции.
 *
 * Модуль не знает про Telegram: возвращает данные, а сообщения и клавиатуры
 * рисует обработчик. Благодаря этому его можно прогонять на eval-сете.
 */

const openaiService = require('../services/openai');
const userContextService = require('../services/userContext');
const learningService = require('../services/learning');
const { projectService } = require('../services/supabase');
const logger = require('../utils/logger');
const { pickDefaultProject } = require('../utils/resolveTransaction');
const { buildSystemPrompt, buildUserMessage } = require('./prompt');
const { buildToolSchemas, validateRecordArgs, validateAskArgs } = require('./tools');
const { applyRules } = require('./rules');
const { queryFinances } = require('./finance');

const MAX_ROUNDS = 3;

/** Агент включается флагом: старый путь остаётся рабочим по умолчанию. */
function isAgentEnabled() {
  return String(process.env.USE_AGENT_PARSER || '').toLowerCase() === 'true';
}

/** Собрать контекст пользователя, если его не передали (в eval передают свой). */
async function loadContext(user) {
  const [userContext, allProjects, rules] = await Promise.all([
    userContextService.getUserContext(user.id),
    projectService.findByUserId(user.id),
    learningService.getRules(user.id, { confirmedOnly: true })
  ]);

  const defaultProject = pickDefaultProject(allProjects, user);

  return {
    categories: userContext.categories || [],
    ucProjects: userContext.projects || [],
    allProjects: allProjects || [],
    defaultProject,
    defaultProjectName: defaultProject ? defaultProject.name : null,
    primaryCurrency: userContext.primaryCurrency || user.primary_currency || 'RUB',
    rules: rules || []
  };
}

function parseToolCalls(message) {
  const calls = (message && message.tool_calls) || [];
  const parsed = [];

  for (const call of calls) {
    const name = call.function && call.function.name;
    let args = {};
    try {
      args = JSON.parse((call.function && call.function.arguments) || '{}');
    } catch (error) {
      logger.warn(`🤖 Агент: не удалось разобрать аргументы ${name}: ${error.message}`);
      continue;
    }
    parsed.push({ id: call.id, name, args });
  }

  return parsed;
}

function collectRecordItems(calls, today) {
  const items = [];
  const errors = [];
  for (const call of calls) {
    const validated = validateRecordArgs(call.args, { today });
    items.push(...validated.items);
    errors.push(...validated.errors);
  }
  return { items, errors };
}

/**
 * Прогнать сообщение пользователя через агента.
 *
 * @param {object} input
 * @param {object} input.user              строка пользователя из базы
 * @param {string} input.text              сообщение (или распознанная речь)
 * @param {'text'|'voice'} [input.inputKind]
 * @param {object} [input.context]         контекст (для тестов и eval)
 * @param {Date}   [input.today]
 * @returns {Promise<object>} {kind: 'transactions'|'answer'|'question'|'failed', ...}
 */
async function runAgent(input) {
  const { user, text, inputKind = 'text' } = input;
  const today = input.today || new Date();
  const context = input.context || await loadContext(user);
  const tools = buildToolSchemas();

  const systemPrompt = buildSystemPrompt({
    projects: context.allProjects,
    categories: context.categories,
    primaryCurrency: context.primaryCurrency,
    defaultProjectName: context.defaultProjectName,
    rules: context.rules,
    today
  });

  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: buildUserMessage(text, inputKind) }
  ];

  const meta = { model: null, latencyMs: 0, rounds: 0, toolsUsed: [] };

  for (let round = 1; round <= MAX_ROUNDS; round += 1) {
    meta.rounds = round;

    let response;
    try {
      response = await openaiService.callWithTools({
        messages,
        tools,
        // На первом витке требуем инструмент: ответ текстом «я не понял» бесполезен.
        // Дальше разрешаем свободный ответ — там модель уже пересказывает цифры.
        toolChoice: round === 1 ? 'required' : 'auto'
      });
    } catch (error) {
      logger.error(`🤖 Агент: вызов модели не удался: ${error.message}`);
      return { kind: 'failed', items: [], errors: [error.message], meta };
    }

    meta.model = response.model;
    meta.latencyMs += response.latencyMs;

    const message = response.message;
    const calls = parseToolCalls(message);

    if (calls.length === 0) {
      const content = message && typeof message.content === 'string' ? message.content.trim() : '';
      if (content) return { kind: 'answer', text: content, meta };
      logger.warn('🤖 Агент не вызвал инструмент и не дал ответа');
      return { kind: 'failed', items: [], errors: ['пустой ответ модели'], meta };
    }

    meta.toolsUsed.push(...calls.map(call => call.name));

    const recordCalls = calls.filter(call => call.name === 'record_transactions');
    if (recordCalls.length > 0) {
      const { items: rawItems, errors } = collectRecordItems(recordCalls, today);
      if (rawItems.length === 0) {
        return {
          kind: 'failed',
          items: [],
          errors: errors.length > 0 ? errors : ['нет корректных операций'],
          meta
        };
      }
      if (errors.length > 0) {
        logger.warn(`🤖 Агент: часть операций отброшена: ${errors.join('; ')}`);
      }
      const items = rawItems.map(item => applyRules(item, text, context, today, { itemCount: rawItems.length }));
      logger.info(`🤖 Агент: ${items.length} операц. (подтверждение нужно для ${items.filter(item => item.needsConfirmation).length})`);
      return { kind: 'transactions', items, errors, meta };
    }

    const askCall = calls.find(call => call.name === 'ask_user');
    const queryCalls = calls.filter(call => call.name === 'query_finances');

    if (queryCalls.length === 0 && askCall) {
      const ask = validateAskArgs(askCall.args);
      if (ask) return { kind: 'question', items: [], question: ask.question, meta };
      return { kind: 'failed', items: [], errors: ['пустой вопрос от модели'], meta };
    }

    if (queryCalls.length === 0) {
      return { kind: 'failed', items: [], errors: ['неизвестный инструмент'], meta };
    }

    // Выполняем запросы к данным и возвращаем модели готовые цифры.
    messages.push(message);
    for (const call of queryCalls) {
      let payload;
      try {
        payload = await queryFinances({
          user,
          args: call.args,
          context,
          questionText: text,
          now: today
        });
      } catch (error) {
        logger.error(`🤖 query_finances упал: ${error.message}`);
        payload = { error: 'не удалось получить данные', details: error.message };
      }
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify(payload)
      });
    }

    messages.push({
      role: 'system',
      content: [
        'Ответь пользователю по этим цифрам.',
        'Все суммы уже посчитаны и переведены в основную валюту — не пересчитывай их и не придумывай новых.',
        'Коротко: главное число, затем 2-4 строки деталей. Эмодзи для категорий уместны.',
        'Если данных за период нет, скажи об этом прямо.',
        'Если просили показать записи — выведи их списком из matches.'
      ].join(' ')
    });
  }

  logger.warn('🤖 Агент исчерпал число витков без ответа');
  return { kind: 'failed', items: [], errors: ['агент не уложился в лимит витков'], meta };
}

module.exports = {
  runAgent,
  isAgentEnabled,
  applyRules,
  loadContext
};
