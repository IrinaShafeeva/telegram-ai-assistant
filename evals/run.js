#!/usr/bin/env node
/**
 * Прогон реального пайплайна разбора на eval-сете.
 *
 *   npm run eval                        — все кейсы, текущий пайплайн
 *   npm run eval -- --pipeline=agent    — тот же сет через агента с инструментами
 *   npm run eval -- --filter=cur-       — только кейсы, у которых id содержит 'cur-'
 *   npm run eval -- --only=intent       — только классификация интента
 *   npm run eval -- --only=parse        — только разбор транзакций
 *   OPENAI_PARSE_MODEL=gpt-4o npm run eval   — сравнить другую модель
 *
 * Нужен только OPENAI_API_KEY (база и Telegram не требуются).
 *
 * Зачем: пока точность разбора не измеряется, любая правка промта — это вера.
 * Сейчас прогон даёт точность по каждому полю (тип, сумма, валюта, категория,
 * проект, число транзакций) и список конкретных провалов.
 */

require('dotenv').config();

const fs = require('fs');
const path = require('path');

// Проверяем ключ ДО импорта сервисов: SDK OpenAI бросает исключение прямо
// в конструкторе, если ключа нет, — без этой проверки вместо понятного
// сообщения пользователь увидел бы стектрейс.
if (!process.env.OPENAI_API_KEY) {
  console.error('❌ Нужен OPENAI_API_KEY (в .env или в переменных окружения).');
  process.exit(2);
}

const openaiService = require('../src/services/openai');
const { classifyIntent } = require('../src/utils/intentClassifier');
const { collapseSplitTransactions, hasExplicitCurrencyMarker } = require('../src/utils/transactionNormalizer');
const {
  pickDefaultProject,
  normalizeParsedTransaction,
  resolveProjectWithReason,
  resolveCategoryWithReason
} = require('../src/utils/resolveTransaction');
const { canonicalLabel } = require('../src/config/taxonomy');
const { runAgent } = require('../src/agent');

const CASES_PATH = path.join(__dirname, 'cases.jsonl');
const CONTEXTS_PATH = path.join(__dirname, 'contexts.json');
const CONCURRENCY = Number(process.env.EVAL_CONCURRENCY || 4);

const args = process.argv.slice(2);
const getArg = name => {
  const found = args.find(arg => arg.startsWith(`--${name}=`));
  return found ? found.split('=').slice(1).join('=') : null;
};

const filter = getArg('filter');
const only = getArg('only');              // 'parse' | 'intent'
const pipeline = getArg('pipeline') || 'current';   // 'current' | 'agent'
const verbose = args.includes('--verbose');

if (!['current', 'agent'].includes(pipeline)) {
  console.error(`❌ Неизвестный пайплайн «${pipeline}». Допустимо: current, agent.`);
  process.exit(2);
}

function loadCases() {
  const contexts = JSON.parse(fs.readFileSync(CONTEXTS_PATH, 'utf8'));
  const cases = fs.readFileSync(CASES_PATH, 'utf8')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => JSON.parse(line));

  return cases
    .map(testCase => ({ ...testCase, ctx: contexts[testCase.context] }))
    .filter(testCase => {
      if (filter && !testCase.id.includes(filter)) return false;
      const isIntent = Boolean(testCase.expect.intent);
      // Агент пока отвечает только за запись: вопросы к аналитике — этап 3.
      if (pipeline === 'agent' && isIntent) return false;
      if (only === 'intent') return isIntent;
      if (only === 'parse') return !isIntent;
      return true;
    });
}

/** Полный путь, которым бот обрабатывает текстовое сообщение. */
async function runParseCase(testCase) {
  const { ctx, text } = testCase;
  const userContext = {
    categories: ctx.categories,
    projects: ctx.projects.map(p => ({ id: p.id, name: p.name, keywords: p.keywords })),
    primaryCurrency: ctx.primaryCurrency,
    defaultProjectName: ctx.defaultProjectName
  };

  const parsed = await openaiService.parseTransaction(text, userContext);
  const asArray = Array.isArray(parsed) ? parsed : [parsed];
  const collapsed = Array.isArray(parsed) ? collapseSplitTransactions(text, asArray, userContext) : asArray;

  const defaultProject = pickDefaultProject(ctx.projects, { default_project_id: null });

  const items = collapsed.map(item => {
    const normalized = normalizeParsedTransaction(item.description || text, item);
    const itemText = collapsed.length > 1 ? (normalized.description || text) : text;

    let currency = normalized.currency;
    if (!currency || (currency === 'RUB' && ctx.primaryCurrency !== 'RUB' && !hasExplicitCurrencyMarker(itemText, 'RUB'))) {
      currency = ctx.primaryCurrency;
    }

    const projectChoice = resolveProjectWithReason(itemText, userContext.projects, ctx.projects, normalized, defaultProject);
    const categoryChoice = resolveCategoryWithReason(itemText, userContext.categories, normalized.category);

    return {
      type: normalized.type,
      amount: Number(normalized.amount),
      currency,
      description: normalized.description,
      category: categoryChoice.category,
      categoryCanonical: canonicalLabel(categoryChoice.category, { type: normalized.type }),
      project: projectChoice.project?.name || null,
      decidedBy: { project: projectChoice.reason, category: categoryChoice.reason }
    };
  });

  return items;
}

/** Тот же сет через агента с инструментами. */
async function runAgentCase(testCase) {
  const { ctx, text } = testCase;
  const defaultProject = ctx.projects.find(project => project.name === ctx.defaultProjectName) || ctx.projects[0];

  const result = await runAgent({
    user: { id: 'eval' },
    text,
    inputKind: 'text',
    context: {
      categories: ctx.categories,
      ucProjects: ctx.projects.map(p => ({ id: p.id, name: p.name, keywords: p.keywords })),
      allProjects: ctx.projects,
      defaultProject,
      defaultProjectName: ctx.defaultProjectName,
      primaryCurrency: ctx.primaryCurrency,
      rules: []
    }
  });

  if (result.kind !== 'transactions') {
    throw new Error(`агент вернул «${result.kind}»${result.question ? `: ${result.question}` : ''}${(result.errors || []).length ? ` (${result.errors.join('; ')})` : ''}`);
  }

  return result.items.map(item => ({
    type: item.type,
    amount: Number(item.amount),
    currency: item.currency,
    description: item.description,
    category: item.category,
    categoryCanonical: canonicalLabel(item.category, { type: item.type }),
    project: item.project,
    decidedBy: item.decidedBy,
    needsConfirmation: item.needsConfirmation
  }));
}

function compare(testCase, items) {
  const { expect } = testCase;
  const checks = [];
  const add = (field, ok, got, want) => checks.push({ field, ok, got, want });

  if (expect.count !== undefined) {
    add('count', items.length === expect.count, items.length, expect.count);
  }

  const first = items[0] || {};
  for (const field of ['type', 'currency', 'category', 'categoryCanonical', 'project']) {
    if (expect[field] === undefined) continue;
    add(field, String(first[field] || '') === String(expect[field]), first[field], expect[field]);
  }
  if (expect.amount !== undefined) {
    add('amount', Math.abs((first.amount || 0) - expect.amount) < 0.01, first.amount, expect.amount);
  }

  return checks;
}

async function runCase(testCase) {
  try {
    if (testCase.expect.intent) {
      const intent = await classifyIntent(testCase.text);
      return {
        testCase,
        checks: [{ field: 'intent', ok: intent === testCase.expect.intent, got: intent, want: testCase.expect.intent }]
      };
    }
    const items = pipeline === 'agent'
      ? await runAgentCase(testCase)
      : await runParseCase(testCase);
    return { testCase, checks: compare(testCase, items), items };
  } catch (error) {
    return {
      testCase,
      checks: [{ field: 'error', ok: false, got: error.message, want: 'без ошибки' }]
    };
  }
}

async function runPool(cases, worker) {
  const results = new Array(cases.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(CONCURRENCY, cases.length) }, async () => {
    while (cursor < cases.length) {
      const index = cursor++;
      results[index] = await worker(cases[index]);
      process.stdout.write('.');
    }
  });
  await Promise.all(runners);
  process.stdout.write('\n');
  return results;
}

function report(results) {
  const byField = {};
  const failures = [];

  for (const result of results) {
    const failed = result.checks.filter(check => !check.ok);
    for (const check of result.checks) {
      byField[check.field] = byField[check.field] || { total: 0, ok: 0 };
      byField[check.field].total += 1;
      if (check.ok) byField[check.field].ok += 1;
    }
    if (failed.length > 0) failures.push({ result, failed });
  }

  const casesTotal = results.length;
  const casesOk = casesTotal - failures.length;

  console.log('\n═══ Точность по полям ═══');
  const rows = Object.entries(byField).sort((a, b) => a[0].localeCompare(b[0]));
  for (const [field, stats] of rows) {
    const percent = Math.round((stats.ok / stats.total) * 100);
    const bar = '█'.repeat(Math.round(percent / 5)).padEnd(20, '░');
    console.log(`  ${field.padEnd(18)} ${bar} ${String(percent).padStart(3)}%  (${stats.ok}/${stats.total})`);
  }

  console.log(`\n═══ Кейсы: ${casesOk}/${casesTotal} полностью верных (${Math.round((casesOk / casesTotal) * 100)}%) ═══`);

  if (failures.length > 0) {
    console.log('\n─── Провалы ───');
    for (const { result, failed } of failures) {
      console.log(`\n  [${result.testCase.id}] "${result.testCase.text}"`);
      for (const check of failed) {
        console.log(`     ${check.field}: получили ${JSON.stringify(check.got)}, ожидали ${JSON.stringify(check.want)}`);
      }
      if (verbose && result.items) {
        console.log(`     разбор: ${JSON.stringify(result.items)}`);
      }
    }
  }

  const reportPath = path.join(__dirname, `report-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`);
  fs.writeFileSync(reportPath, JSON.stringify({
    pipeline,
    model: openaiService.MODELS,
    createdAt: new Date().toISOString(),
    casesTotal,
    casesOk,
    byField,
    failures: failures.map(({ result, failed }) => ({
      id: result.testCase.id,
      text: result.testCase.text,
      failed,
      items: result.items
    }))
  }, null, 2));
  console.log(`\n📄 Отчёт: ${reportPath}\n`);

  return failures.length;
}

(async () => {
  const cases = loadCases();
  if (cases.length === 0) {
    console.error('❌ Кейсы не найдены (проверьте --filter / --only).');
    process.exit(2);
  }

  console.log(`▶ Прогон ${cases.length} кейсов, пайплайн: ${pipeline}, модели: ${JSON.stringify(openaiService.MODELS)}`);
  if (pipeline === 'agent') {
    console.log('  (кейсы про интент пропущены: аналитика переедет в агента на этапе 3)');
  }
  const results = await runPool(cases, runCase);
  const failed = report(results);
  process.exit(failed > 0 ? 1 : 0);
})();
