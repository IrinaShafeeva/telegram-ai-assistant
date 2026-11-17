/**
 * Агент записи транзакций: один вызов модели с инструментами вместо
 * «промт → распарсить JSON → залатать регулярками».
 *
 * Что заменяет:
 *   • openaiService.parseTransaction — промт на 100 строк и ручной JSON.parse;
 *   • collapseSplitTransactions — склеивание того, что модель зря разделила
 *     (теперь правило живёт в описании инструмента);
 *   • часть работы intentClassifier — «это запись или вопрос» решает выбор
 *     инструмента моделью, а не 30 регулярок.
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
    parsed.push({ name, args });
  }

  return parsed;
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
 * @returns {Promise<object>} {kind: 'transactions'|'question'|'failed', items, question, errors, meta}
 */
async function runAgent(input) {
  const { user, text, inputKind = 'text' } = input;
  const today = input.today || new Date();
  const context = input.context || await loadContext(user);

  const systemPrompt = buildSystemPrompt({
    projects: context.allProjects,
    categories: context.categories,
    primaryCurrency: context.primaryCurrency,
    defaultProjectName: context.defaultProjectName,
    rules: context.rules,
    today
  });

  let response;
  try {
    response = await openaiService.callWithTools({
      system: systemPrompt,
      user: buildUserMessage(text, inputKind),
      tools: buildToolSchemas()
    });
  } catch (error) {
    logger.error(`🤖 Агент: вызов модели не удался: ${error.message}`);
    return { kind: 'failed', items: [], errors: [error.message], meta: { model: null } };
  }

  const meta = {
    model: response.model,
    latencyMs: response.latencyMs,
    usage: response.usage
  };

  const calls = parseToolCalls(response.message);
  if (calls.length === 0) {
    logger.warn('🤖 Агент не вызвал ни одного инструмента');
    return { kind: 'failed', items: [], errors: ['модель не вызвала инструмент'], meta };
  }

  const askCall = calls.find(call => call.name === 'ask_user');
  const recordCalls = calls.filter(call => call.name === 'record_transactions');

  if (recordCalls.length === 0 && askCall) {
    const ask = validateAskArgs(askCall.args);
    if (ask) return { kind: 'question', items: [], question: ask.question, meta };
  }

  const rawItems = [];
  const errors = [];
  for (const call of recordCalls) {
    const validated = validateRecordArgs(call.args, { today });
    rawItems.push(...validated.items);
    errors.push(...validated.errors);
  }

  if (rawItems.length === 0) {
    return { kind: 'failed', items: [], errors: errors.length > 0 ? errors : ['нет корректных операций'], meta };
  }

  if (errors.length > 0) {
    logger.warn(`🤖 Агент: часть операций отброшена: ${errors.join('; ')}`);
  }

  const items = rawItems.map(item => applyRules(item, text, context, today));

  logger.info(`🤖 Агент: ${items.length} операц. (подтверждение нужно для ${items.filter(i => i.needsConfirmation).length})`);

  return { kind: 'transactions', items, errors, meta };
}

module.exports = {
  runAgent,
  isAgentEnabled,
  applyRules,
  loadContext
};
