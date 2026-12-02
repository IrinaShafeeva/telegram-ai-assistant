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
const { parseDateHint } = require('../utils/dateHint');

/**
 * Дата проведения: явная дата из текста, иначе дата от модели, иначе сегодня.
 *
 * Детерминированный разборщик стоит выше модели ровно в одном случае — когда
 * в сообщении одна операция и дата в тексте названа явно («вчера», «28
 * ноября»). Он не зависит от того, сообразила ли модель заполнить поле, а
 * именно на этом «такси 28 ноября 3 евро» и записалось на сегодня.
 *
 * Когда операций несколько, у каждой может быть своя дата, и тогда решает
 * модель: подсказка из текста применяется только к операциям без даты.
 */
function resolveDate(item, originalText, today, itemCount) {
  const todayIso = today.toISOString().slice(0, 10);
  const hint = parseDateHint(originalText, today, { numericNeedsMarker: true });

  if (hint && (itemCount === 1 || !item.date)) return hint;
  return item.date || todayIso;
}

/**
 * Применить к операции правила пользователя и дополнить её тем, что должен
 * знать код, а не модель: валюта по умолчанию, дата, проект по ключевым словам.
 */
function applyRules(item, originalText, context, today = new Date(), options = {}) {
  const itemText = item.description ? `${originalText} ${item.description}` : originalText;
  const itemCount = options.itemCount === undefined ? 1 : options.itemCount;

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
    date: resolveDate(item, originalText, today, itemCount),
    confidence: item.confidence,
    decidedBy: { project: projectChoice.reason, category: categoryChoice.reason }
  };

  const confirmation = decideConfirmation(resolved);
  return { ...resolved, ...confirmation };
}


module.exports = {
  applyRules,
  resolveDate
};
