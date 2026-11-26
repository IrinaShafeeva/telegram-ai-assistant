/**
 * Инструмент query_finances: цифры считает код, модель только пересказывает.
 *
 * Это ответ на главную причину неверных ответов бота. Старый путь
 * (analytics.getFinancialSummary) брал весь год плюс два года вперёд,
 * конвертировал всё, обрезал список до 100 транзакций и просил модель
 * «использовать только эти данные» — то есть считать глазами. Поэтому
 * «сколько я потратила в августе» и не могло быть правдой.
 *
 * Здесь период превращается в границы дат (period.js), строки берутся из базы
 * по этим границам, суммы и доли считает JavaScript. Модель получает готовые
 * числа и формулирует ответ словами.
 */

const { expenseService, incomeService, projectService } = require('../services/supabase');
const currencyService = require('../services/currency');
const logger = require('../utils/logger');
const { resolvePeriod } = require('./period');
const {
  aggregate,
  dropTransfers,
  matchesQuery,
  round,
  MAX_MATCHES
} = require('./aggregate');

/**
 * Выполнить запрос агента к финансам пользователя.
 *
 * @param {object} input
 * @param {object} input.user
 * @param {object} input.args                 аргументы инструмента от модели
 * @param {object} [input.context]            контекст с проектами и валютой
 * @param {string} [input.questionText]       исходный вопрос (подстраховка по месяцу)
 * @param {Date}   [input.now]
 */
async function queryFinances(input) {
  const { user, args = {}, context = {}, questionText = '' } = input;
  const now = input.now || new Date();

  const period = resolvePeriod(args, now, questionText);
  const currency = context.primaryCurrency || user.primary_currency || 'RUB';
  const startDate = new Date(`${period.from}T00:00:00Z`);
  const endDate = new Date(`${period.to}T23:59:59Z`);

  // Проект: по названию из запроса модели. Если проект не назван — все проекты
  // пользователя, включая общие (в них транзакции мог добавить партнёр, и
  // фильтр по user_id их бы потерял).
  const allProjects = context.allProjects && context.allProjects.length > 0
    ? context.allProjects
    : await projectService.findByUserId(user.id);

  let projectIds = (allProjects || []).map(project => project.id);
  let projectLabel = 'все проекты';

  if (args.project) {
    const wanted = String(args.project).toLowerCase();
    const found = (allProjects || []).find(project => String(project.name).toLowerCase() === wanted)
      || (allProjects || []).find(project => String(project.name).toLowerCase().includes(wanted));
    if (found) {
      projectIds = [found.id];
      projectLabel = found.name;
    }
  }

  if (projectIds.length === 0) {
    return {
      period,
      currency,
      project: projectLabel,
      note: 'У пользователя нет проектов — данных для анализа нет.',
      expense: { total: 0, count: 0, byCategory: [], byProject: [], byMonth: [] },
      income: { total: 0, count: 0, byCategory: [], byProject: [], byMonth: [] },
      net: 0,
      matches: []
    };
  }

  const wantExpenses = args.type !== 'income';
  const wantIncomes = args.type !== 'expense';

  const [expenseRows, incomeRows] = await Promise.all([
    wantExpenses
      ? Promise.all(projectIds.map(id => expenseService.getExpensesForExportByProject(id, startDate, endDate)))
          .then(lists => lists.flat())
      : Promise.resolve([]),
    wantIncomes
      ? Promise.all(projectIds.map(id => incomeService.getIncomesForExportByProject(id, startDate, endDate)))
          .then(lists => lists.flat())
      : Promise.resolve([])
  ]);

  const filterRows = (rows) => {
    let filtered = dropTransfers(rows);
    if (args.category) {
      const wanted = String(args.category).toLowerCase();
      filtered = filtered.filter(row => String(row.category || '').toLowerCase().includes(wanted));
    }
    if (args.query) {
      filtered = filtered.filter(row => matchesQuery(row, args.query));
    }
    return filtered;
  };

  const expenses = filterRows(expenseRows);
  const incomes = filterRows(incomeRows);

  // Конвертация в основную валюту пользователя — иначе 100 ₽ и 100 € сложатся.
  const [convertedExpenses, convertedIncomes] = await Promise.all([
    expenses.length > 0 ? currencyService.convertExpenses(expenses, currency) : [],
    incomes.length > 0 ? currencyService.convertIncomes(incomes, currency) : []
  ]);

  const expenseStats = aggregate(convertedExpenses, 'expense_date');
  const incomeStats = aggregate(convertedIncomes, 'income_date');

  // Конкретные записи нужны, когда спрашивают «покажи последние» или ищут по слову.
  const wantsMatches = Boolean(args.query) || Boolean(args.list_transactions) || Boolean(args.limit);
  const limit = Math.min(Number(args.limit) || MAX_MATCHES, MAX_MATCHES);
  const matches = wantsMatches
    ? [
        ...convertedExpenses.map(row => ({ ...row, _type: 'expense', _date: row.expense_date })),
        ...convertedIncomes.map(row => ({ ...row, _type: 'income', _date: row.income_date }))
      ]
        .sort((a, b) => String(b._date).localeCompare(String(a._date)))
        .slice(0, limit)
        .map(row => ({
          date: row._date,
          type: row._type,
          description: row.description,
          amount: round(row.amount),
          currency,
          originalAmount: row.originalAmount !== undefined && row.originalCurrency !== currency
            ? `${round(row.originalAmount)} ${row.originalCurrency}`
            : undefined,
          category: row.category,
          project: row.project_name
        }))
    : [];

  const days = Math.max(
    1,
    Math.round((new Date(`${period.to}T00:00:00Z`) - new Date(`${period.from}T00:00:00Z`)) / 86400000) + 1
  );

  const result = {
    period,
    currency,
    project: projectLabel,
    filters: {
      type: args.type || 'all',
      category: args.category || null,
      query: args.query || null
    },
    expense: expenseStats,
    income: incomeStats,
    net: round(incomeStats.total - expenseStats.total),
    averageExpensePerDay: round(expenseStats.total / days),
    days,
    matches
  };

  logger.info(`📊 query_finances: ${period.from}…${period.to}, проект «${projectLabel}», расходов ${expenseStats.count}, доходов ${incomeStats.count}`);

  return result;
}

module.exports = {
  queryFinances
};
