/**
 * Чистые правила импорта: тип операции по знаку суммы, нужна ли помощь модели,
 * сводка для предпросмотра. Без сети и базы — поэтому проверяется тестами.
 */

/**
 * Тип операции, когда в файле нет отдельного столбца.
 *
 * Если в файле есть и отрицательные, и положительные суммы — это выгрузка, где
 * знак и означает направление. Если все суммы положительные (обычная ручная
 * табличка «цифра и куда пошло») — это расходы, кроме строк, которые модель
 * опознает как доход.
 */
function inferTypePolicy(records) {
  const hasNegative = records.some(record => record.negative === true || record.type === 'expense');
  const hasPositive = records.some(record => record.negative === false);
  return {
    signMeansDirection: hasNegative && hasPositive,
    defaultType: 'expense'
  };
}

/** Строки, по которым нужна помощь модели: нет типа, категории или описания. */
function needsModel(record) {
  return !record.type || !record.category || !record.description;
}

/** Короткая сводка для предпросмотра перед записью. */
function summarizeImport(items, currency) {
  const expenses = items.filter(item => item.type === 'expense');
  const incomes = items.filter(item => item.type === 'income');
  const sum = (list) => Math.round(list.reduce((total, item) => total + Number(item.amount || 0), 0) * 100) / 100;

  const dates = items.map(item => item.date).filter(Boolean).sort();
  const byProject = new Map();
  for (const item of items) {
    const key = item.project || 'без проекта';
    byProject.set(key, (byProject.get(key) || 0) + 1);
  }

  return {
    count: items.length,
    expenseCount: expenses.length,
    incomeCount: incomes.length,
    expenseTotal: sum(expenses),
    incomeTotal: sum(incomes),
    currency: currency || (items[0] && items[0].currency) || 'RUB',
    dateFrom: dates[0] || null,
    dateTo: dates[dates.length - 1] || null,
    projects: [...byProject.entries()].map(([name, count]) => ({ name, count })),
    mixedCurrencies: new Set(items.map(item => item.currency)).size > 1
  };
}

module.exports = {
  inferTypePolicy,
  needsModel,
  summarizeImport
};
