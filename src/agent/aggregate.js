/**
 * Подсчёт итогов по строкам транзакций. Чистый модуль: ни базы, ни сети —
 * поэтому арифметику, из-за которой бот раньше врал в отчётах, проверяют тесты.
 */

const MAX_CATEGORIES = 12;
const MAX_MATCHES = 30;
const MAX_MONTHS = 18;

/** Переводы между проектами — не доход и не расход, их в аналитику не берём. */
function dropTransfers(rows) {
  return (rows || []).filter(row => row && row.source !== 'transfer');
}

function round(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function matchesQuery(row, query) {
  if (!query) return true;
  const haystack = `${row.description || ''} ${row.category || ''} ${row.project_name || ''}`.toLowerCase();
  return haystack.includes(String(query).toLowerCase());
}

function aggregate(rows, dateField) {
  const total = rows.reduce((sum, row) => sum + Math.abs(Number(row.amount) || 0), 0);

  const byCategory = new Map();
  const byProject = new Map();
  const byMonth = new Map();

  for (const row of rows) {
    const amount = Math.abs(Number(row.amount) || 0);

    const category = row.category || 'Без категории';
    const categoryEntry = byCategory.get(category) || { amount: 0, count: 0 };
    categoryEntry.amount += amount;
    categoryEntry.count += 1;
    byCategory.set(category, categoryEntry);

    const project = row.project_name || 'Без проекта';
    const projectEntry = byProject.get(project) || { amount: 0, count: 0 };
    projectEntry.amount += amount;
    projectEntry.count += 1;
    byProject.set(project, projectEntry);

    const month = String(row[dateField] || '').slice(0, 7);
    if (month) {
      const monthEntry = byMonth.get(month) || { amount: 0, count: 0 };
      monthEntry.amount += amount;
      monthEntry.count += 1;
      byMonth.set(month, monthEntry);
    }
  }

  const toList = (map, limit) => [...map.entries()]
    .map(([key, value]) => ({
      name: key,
      amount: round(value.amount),
      count: value.count,
      share: total > 0 ? Math.round((value.amount / total) * 100) : 0
    }))
    .sort((a, b) => b.amount - a.amount)
    .slice(0, limit);

  return {
    total: round(total),
    count: rows.length,
    byCategory: toList(byCategory, MAX_CATEGORIES),
    byProject: toList(byProject, MAX_CATEGORIES),
    byMonth: [...byMonth.entries()]
      .map(([month, value]) => ({ month, amount: round(value.amount), count: value.count }))
      .sort((a, b) => b.month.localeCompare(a.month))
      .slice(0, MAX_MONTHS)
  };
}


module.exports = {
  aggregate,
  dropTransfers,
  matchesQuery,
  round,
  MAX_CATEGORIES,
  MAX_MATCHES,
  MAX_MONTHS
};
