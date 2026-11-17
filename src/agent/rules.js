/**
 * Правила, которые применяются к ответу модели. Чистый модуль: ни сети, ни
 * базы, ни Telegram — поэтому прогоняется тестами и на eval-сете.
 *
 * Здесь живёт решение владельца продукта «ручное правило выше модели»:
 * подсказку модели о проекте мы передаём в resolveProjectWithReason как
 * один из кандидатов, а не как финальный ответ.
 */

const { hasExplicitCurrencyMarker } = require('../utils/transactionNormalizer');
const {
  resolveProjectWithReason,
  resolveCategoryWithReason
} = require('../utils/resolveTransaction');
const { decideConfirmation } = require('./confidence');

/**
 * Применить к операции правила пользователя и дополнить её тем, что должен
 * знать код, а не модель: валюта по умолчанию, дата, проект по ключевым словам.
 */
function applyRules(item, originalText, context, today = new Date()) {
  const itemText = item.description ? `${originalText} ${item.description}` : originalText;

  let currency = item.currency;
  if (!currency || (
    currency === 'RUB' &&
    context.primaryCurrency !== 'RUB' &&
    !hasExplicitCurrencyMarker(itemText, 'RUB')
  )) {
    currency = context.primaryCurrency;
  }

  const projectChoice = resolveProjectWithReason(
    itemText,
    context.ucProjects,
    context.allProjects,
    { project: item.project },
    context.defaultProject
  );

  const categoryChoice = resolveCategoryWithReason(itemText, context.categories, item.category);

  const resolved = {
    type: item.type,
    amount: item.amount,
    currency,
    description: item.description,
    category: categoryChoice.category,
    project: projectChoice.project ? projectChoice.project.name : null,
    projectId: projectChoice.project ? projectChoice.project.id : null,
    date: item.date || today.toISOString().slice(0, 10),
    confidence: item.confidence,
    decidedBy: { project: projectChoice.reason, category: categoryChoice.reason }
  };

  const confirmation = decideConfirmation(resolved);
  return { ...resolved, ...confirmation };
}


module.exports = {
  applyRules
};
