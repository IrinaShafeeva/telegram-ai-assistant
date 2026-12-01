/**
 * Импорт операций из файла: строки → готовые транзакции.
 *
 * Два уровня по стоимости и точности:
 *   1. Что файл сказал прямо (сумма, дата, валюта, иногда категория) берётся
 *      как есть, без модели. Для выгрузки на 300 строк это единственный
 *      разумный путь: быстро, бесплатно, без фантазий.
 *   2. Модель вызывается ОДИН раз на пачку строк и только для того, чего в
 *      файле нет: тип операции, категория, нормальное описание.
 *
 * Поверх этого применяются те же правила пользователя, что и в обычных
 * записях (ключевые слова проектов и категорий) — чтобы импорт и ручной ввод
 * не расходились.
 */

const openaiService = require('../services/openai');
const logger = require('../utils/logger');
const {
  resolveProjectWithReason,
  resolveCategoryWithReason
} = require('../utils/resolveTransaction');
const { listCategories } = require('../config/taxonomy');
const { inferTypePolicy, needsModel, summarizeImport } = require('./importRules');

const BATCH_SIZE = 40;
const MAX_BATCHES = 10;

function buildClassifyTool() {
  return [{
    type: 'function',
    function: {
      name: 'classify_import_rows',
      description: [
        'Определить тип, категорию и описание для строк из загруженного файла.',
        'Верни ровно по одному элементу на каждую строку, сохраняя её номер line.'
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                line: { type: 'number', description: 'Номер строки, как во входных данных.' },
                type: {
                  type: 'string',
                  enum: ['expense', 'income'],
                  description: 'Расход или доход. Зарплата, поступление, возврат от клиента — доход.'
                },
                category: {
                  type: ['string', 'null'],
                  description: 'Точное название категории из списка в системном сообщении, иначе null.'
                },
                description: {
                  type: ['string', 'null'],
                  description: 'Короткое человеческое описание без суммы и даты. null — оставить как в файле.'
                },
                amount: {
                  type: ['number', 'null'],
                  description: 'Сумма, только если в строке её не удалось выделить кодом.'
                },
                skip: {
                  type: 'boolean',
                  description: 'true для строк, которые не являются операцией (заголовки, итоги, остаток по счёту).'
                }
              },
              required: ['line', 'type', 'category', 'description', 'amount', 'skip'],
              additionalProperties: false
            }
          }
        },
        required: ['items'],
        additionalProperties: false
      }
    }
  }];
}

function buildClassifySystemPrompt(context) {
  const expenseCategories = listCategories('expense').map(category => category.label);
  const customCategories = (context.categories || [])
    .map(category => category && category.name)
    .filter(Boolean);

  const unique = [];
  for (const name of [...customCategories, ...expenseCategories]) {
    if (!unique.some(existing => existing.toLowerCase() === name.toLowerCase())) unique.push(name);
  }

  return [
    'Ты разбираешь выгрузку операций из файла пользователя (банк, таблица, PDF-выписка).',
    'Для каждой присланной строки определи тип операции, категорию и короткое описание.',
    '',
    'Правила:',
    '- Одна строка файла = одна операция. Не объединяй и не разделяй строки.',
    '- Строки, которые не являются операцией (заголовки, «Итого», «Остаток на счёте», разделители), помечай skip: true.',
    '- Зарплата, поступление, возврат от клиента, проценты по вкладу — income. Остальное — expense.',
    '- Кэшбэк и возврат покупки без явного зачисления считай expense.',
    '- category — точное название из списка ниже либо null. Новых названий не придумывай.',
    '- description — чисти от служебного мусора выгрузки: «RUS MOSCOW», номера карт, коды авторизации.',
    '- amount заполняй только если в строке сумму не выделили заранее.',
    '',
    `КАТЕГОРИИ РАСХОДОВ: ${unique.join(', ')}`,
    `КАТЕГОРИИ ДОХОДОВ: ${listCategories('income').map(category => category.label).join(', ')}`
  ].join('\n');
}

async function classifyBatch(rows, context) {
  const tools = buildClassifyTool();
  const payload = rows
    .map(row => `${row.line}: ${row.rawLine || row.description || ''}`)
    .join('\n');

  const response = await openaiService.callWithTools({
    messages: [
      { role: 'system', content: buildClassifySystemPrompt(context) },
      { role: 'user', content: `Строки файла:\n${payload}` }
    ],
    tools,
    toolChoice: 'required',
    maxTokens: 2000
  });

  const call = ((response.message && response.message.tool_calls) || [])[0];
  if (!call) return { byLine: new Map(), model: response.model, latencyMs: response.latencyMs };

  let args = {};
  try {
    args = JSON.parse((call.function && call.function.arguments) || '{}');
  } catch (error) {
    logger.warn(`📄 Импорт: не разобрал ответ модели: ${error.message}`);
    return { byLine: new Map(), model: response.model, latencyMs: response.latencyMs };
  }

  const byLine = new Map();
  for (const item of (args.items || [])) {
    if (typeof item.line !== 'number') continue;
    byLine.set(item.line, item);
  }

  return { byLine, model: response.model, latencyMs: response.latencyMs };
}

/**
 * Собрать из строк файла готовые к записи операции.
 *
 * @param {object} input
 * @param {object[]} input.records        строки с распознанными столбцами (fileImport.rowsToRecords)
 * @param {object[]} [input.unparsed]     строки без столбцов — только текст
 * @param {object} input.context          контекст пользователя (проекты, категории, валюта)
 * @param {string} [input.dateOverride]   дата проведения для всех строк (YYYY-MM-DD)
 * @param {Date}   [input.today]
 * @param {boolean} [input.useModel]      можно ли обращаться к модели (по умолчанию да)
 */
async function buildImportItems(input) {
  const {
    records = [],
    unparsed = [],
    context = {},
    dateOverride = null,
    useModel = true
  } = input;
  const today = input.today || new Date();
  const todayIso = today.toISOString().slice(0, 10);

  const candidates = [
    ...records,
    ...unparsed.map(row => ({ line: row.line, rawLine: row.text, needsAmount: true }))
  ].sort((a, b) => (a.line || 0) - (b.line || 0));

  if (candidates.length === 0) {
    return { items: [], skipped: [], meta: { model: null, batches: 0 } };
  }

  const policy = inferTypePolicy(records);
  const meta = { model: null, batches: 0, latencyMs: 0 };

  // Один проход модели по строкам, где не хватает смысла.
  const pending = candidates.filter(record => needsModel(record));
  const classified = new Map();

  if (useModel && pending.length > 0) {
    const batches = [];
    for (let index = 0; index < pending.length; index += BATCH_SIZE) {
      batches.push(pending.slice(index, index + BATCH_SIZE));
    }

    for (const batch of batches.slice(0, MAX_BATCHES)) {
      try {
        const result = await classifyBatch(batch, context);
        meta.batches += 1;
        meta.model = result.model || meta.model;
        meta.latencyMs += result.latencyMs || 0;
        for (const [line, item] of result.byLine.entries()) classified.set(line, item);
      } catch (error) {
        logger.warn(`📄 Импорт: пачка строк не разобрана моделью: ${error.message}`);
      }
    }
  }

  const items = [];
  const skipped = [];

  for (const record of candidates) {
    const hint = classified.get(record.line) || {};

    if (hint.skip === true) {
      skipped.push({ line: record.line, text: record.rawLine, reason: 'не похоже на операцию' });
      continue;
    }

    const amount = record.amount !== undefined && record.amount !== null
      ? record.amount
      : (typeof hint.amount === 'number' && hint.amount > 0 ? hint.amount : null);

    if (!amount || !Number.isFinite(amount) || amount <= 0) {
      skipped.push({ line: record.line, text: record.rawLine, reason: 'не нашла сумму' });
      continue;
    }

    let type = record.type || hint.type || null;
    if (!type) {
      if (policy.signMeansDirection && record.negative === false) type = 'income';
      else type = policy.defaultType;
    }

    const description = (record.description && record.description.trim())
      || (hint.description && String(hint.description).trim())
      || (record.rawLine ? String(record.rawLine).slice(0, 120) : 'Операция из файла');

    const matchText = `${description} ${record.rawLine || ''}`;

    const projectChoice = resolveProjectWithReason(
      matchText,
      context.ucProjects,
      context.allProjects,
      { project: record.project },
      context.defaultProject
    );

    const categoryChoice = resolveCategoryWithReason(
      matchText,
      context.categories,
      record.category || hint.category || null
    );

    items.push({
      line: record.line,
      type,
      amount,
      currency: record.currency || context.primaryCurrency || 'RUB',
      description,
      category: categoryChoice.category,
      project: projectChoice.project ? projectChoice.project.name : null,
      projectId: projectChoice.project ? projectChoice.project.id : null,
      // Дата проведения: что сказал пользователь → что было в файле → сегодня.
      date: dateOverride || record.date || todayIso,
      dateSource: dateOverride ? 'override' : (record.date ? 'file' : 'today'),
      fileDate: record.date || null,          // чтобы можно было вернуться к датам файла
      rawLine: record.rawLine,
      decidedBy: { project: projectChoice.reason, category: categoryChoice.reason }
    });
  }

  logger.info(`📄 Импорт: ${items.length} операц. готово, ${skipped.length} строк пропущено, пачек к модели: ${meta.batches}`);

  return { items, skipped, meta };
}

module.exports = {
  buildImportItems,
  // Реэкспорт чистых правил, чтобы вызывающим не нужно было знать про два модуля.
  summarizeImport,
  inferTypePolicy,
  needsModel,
  BATCH_SIZE
};
