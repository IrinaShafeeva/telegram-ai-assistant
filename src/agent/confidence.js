/**
 * Гибридное подтверждение: уверенную запись сохраняем сразу, сомнительную
 * показываем карточкой «Всё верно?».
 *
 * Решение владельца продукта: не каждая запись должна требовать нажатия, но и
 * тихо писать в базу то, в чём агент не уверен, нельзя. Правила здесь —
 * чистая функция, чтобы их можно было менять осознанно и проверять тестами.
 */

const DEFAULTS = {
  // Ниже этого уровня уверенности модели — всегда спрашиваем.
  threshold: Number(process.env.AGENT_CONFIRM_THRESHOLD || 0.75),
  // Сумма, выше которой подтверждаем всегда (0 — правило выключено).
  confirmAboveAmount: Number(process.env.AGENT_CONFIRM_AMOUNT || 0),
  // Доходы подтверждаем всегда: их мало, а ошибка в доходе заметнее.
  alwaysConfirmIncome: process.env.AGENT_CONFIRM_INCOME !== 'false'
};

/**
 * @param {object} item                        операция после применения правил
 * @param {number} item.confidence
 * @param {string} item.type                   expense | income
 * @param {number} item.amount
 * @param {string|null} item.category
 * @param {object} [item.decidedBy]            {project, category} — кто выбрал
 * @param {object} [options]
 * @returns {{needsConfirmation: boolean, reason: string}}
 */
function decideConfirmation(item, options = {}) {
  const settings = { ...DEFAULTS, ...options };

  if (!item) return { needsConfirmation: true, reason: 'нет данных' };

  if (settings.alwaysConfirmIncome && item.type === 'income') {
    return { needsConfirmation: true, reason: 'доход' };
  }

  if (!item.category) {
    return { needsConfirmation: true, reason: 'категория не определена' };
  }

  if (typeof item.confidence === 'number' && item.confidence < settings.threshold) {
    return { needsConfirmation: true, reason: `низкая уверенность (${item.confidence})` };
  }

  if (settings.confirmAboveAmount > 0 && item.amount >= settings.confirmAboveAmount) {
    return { needsConfirmation: true, reason: `крупная сумма (≥ ${settings.confirmAboveAmount})` };
  }

  if (!item.project) {
    return { needsConfirmation: true, reason: 'проект не определён' };
  }

  return { needsConfirmation: false, reason: 'уверенный разбор' };
}

module.exports = {
  decideConfirmation,
  DEFAULTS
};
