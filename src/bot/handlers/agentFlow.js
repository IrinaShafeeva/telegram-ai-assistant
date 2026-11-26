/**
 * Telegram-обвязка агента: превращает результат runAgent в сообщения.
 *
 * Гибридное подтверждение (решение владельца продукта):
 *   • уверенная запись сохраняется сразу и показывается с кнопкой «Исправить»;
 *   • сомнительная (низкая уверенность, нет категории, доход) показывается
 *     обычной карточкой «Всё верно?» — той же, что и раньше.
 *
 * Сохранение намеренно идёт через существующие handleSaveExpense /
 * handleSaveIncome: там уже живут Google Sheets, уведомления участникам
 * проекта и недельные ориентиры семейного бюджета. Дублировать это здесь
 * значило бы снова получить два пути записи, которые разъезжаются.
 *
 * require('./messages') и require('./callbacks') сделаны ленивыми: эти модули
 * ссылаются друг на друга, и импорт на уровне файла дал бы циклическую
 * зависимость с пустыми экспортами.
 */

const { getBot } = require('../../utils/bot');
const logger = require('../../utils/logger');
const learningService = require('../../services/learning');
const { generateShortId } = require('../../utils/shortId');
const { getExpenseConfirmationKeyboard, getIncomeConfirmationKeyboard } = require('../keyboards/inline');
const { runAgent } = require('../../agent');

function formatAmount(amount) {
  return Number(amount) % 1 === 0 ? String(Number(amount)) : Number(amount).toFixed(2);
}

function buildSavedText(item, projectName, dateLabel) {
  const sign = item.type === 'income' ? '+' : '-';
  const lines = [
    `✅ Записала: ${item.description}`,
    `${sign}${formatAmount(item.amount)} ${item.currency} · ${item.category} · ${projectName}`
  ];
  if (dateLabel) lines.push(`📅 ${dateLabel}`);
  return lines.join('\n');
}

function buildConfirmationText(item, projectName, index, total) {
  const title = item.type === 'income' ? '💰 Подтвердите доход' : '💰 Подтвердите расход';
  const counter = total > 1 ? ` ${index + 1}/${total}` : '';
  return [
    `${title}${counter}:`,
    '',
    `📝 Описание: ${item.description}`,
    `💵 Сумма: ${formatAmount(item.amount)} ${item.currency}`,
    `📂 Категория: ${item.category || 'не определена'}`,
    `📅 Дата: ${item.date}`,
    `📋 Проект: ${projectName}`,
    '',
    `Всё верно?${item.reason ? `\n(спрашиваю: ${item.reason})` : ''}`
  ].join('\n');
}

/** Данные для вставки в базу — ровно те поля, что есть в таблицах. */
function buildRow(item, user) {
  if (item.type === 'income') {
    return {
      user_id: user.id,
      project_id: item.projectId,
      amount: item.amount,
      currency: item.currency,
      category: item.category || 'Прочие доходы',
      description: item.description,
      income_date: item.date,
      source_text: item.sourceText || null
    };
  }
  return {
    user_id: user.id,
    project_id: item.projectId,
    amount: item.amount,
    currency: item.currency,
    category: item.category || 'Прочее',
    description: item.description,
    expense_date: item.date
  };
}

async function showConfirmationCard(chatId, item, user, tempId, index, total, messageId) {
  const bot = getBot();
  const { tempExpenses, tempIncomes } = require('./messages');
  const store = item.type === 'income' ? tempIncomes : tempExpenses;
  const keyboard = item.type === 'income'
    ? getIncomeConfirmationKeyboard(tempId)
    : getExpenseConfirmationKeyboard(tempId);

  store.set(tempId, buildRow(item, user));
  setTimeout(() => store.delete(tempId), 5 * 60 * 1000);

  const text = buildConfirmationText(item, item.project || 'не определён', index, total);

  if (messageId) {
    await bot.editMessageText(text, { chat_id: chatId, message_id: messageId, reply_markup: keyboard });
  } else {
    await bot.sendMessage(chatId, text, { reply_markup: keyboard });
  }
}

async function autoSave(chatId, item, user, tempId, messageId) {
  const bot = getBot();
  const { tempExpenses, tempIncomes } = require('./messages');
  const { handleSaveExpense, handleSaveIncome } = require('./callbacks');

  const store = item.type === 'income' ? tempIncomes : tempExpenses;
  store.set(tempId, buildRow(item, user));

  // Сообщение, которое существующий обработчик отредактирует своим результатом.
  const placeholder = messageId
    ? { message_id: messageId }
    : await bot.sendMessage(chatId, '💾 Записываю…');

  const saved = item.type === 'income'
    ? await handleSaveIncome(chatId, placeholder.message_id, `save_income:${tempId}`, user)
    : await handleSaveExpense(chatId, placeholder.message_id, `save_expense:${tempId}`, user);

  if (!saved || !saved.id) {
    // Обработчик сам написал пользователю, что пошло не так.
    return null;
  }

  const dateLabel = item.date === new Date().toISOString().slice(0, 10) ? null : item.date;
  const text = buildSavedText(item, item.project || '—', dateLabel);

  try {
    await bot.editMessageText(text, {
      chat_id: chatId,
      message_id: placeholder.message_id,
      reply_markup: {
        inline_keyboard: [[
          { text: '✏️ Исправить', callback_data: `fix_transaction:${item.type}:${saved.id}` }
        ]]
      }
    });
  } catch (error) {
    const description = (error.response && error.response.body && error.response.body.description) || error.message;
    if (!/message is not modified/i.test(description || '')) {
      logger.warn(`Не удалось показать карточку сохранённой записи: ${description}`);
    }
  }

  return saved;
}

/**
 * Обработать сообщение агентом.
 *
 * @returns {Promise<boolean>} true — сообщение обработано; false — нужно
 *          откатиться на старый путь разбора (агент не справился).
 */
async function handleWithAgent(msg, options = {}) {
  const bot = getBot();
  const chatId = msg.chat.id;
  const user = msg.user;
  const text = options.text || msg.text;
  const inputKind = options.inputKind || 'text';
  let messageId = options.messageId || null;

  let result;
  try {
    result = await runAgent({ user, text, inputKind });
  } catch (error) {
    logger.error(`🤖 Агент упал, откатываюсь на старый разбор: ${error.message}`);
    return false;
  }

  if (result.kind === 'failed') {
    logger.warn(`🤖 Агент не справился (${(result.errors || []).join('; ')}), откатываюсь на старый разбор`);
    return false;
  }

  if (result.kind === 'answer') {
    // Ответ на вопрос о деньгах: цифры посчитал код, модель их пересказала.
    if (messageId) {
      await bot.editMessageText(result.text, { chat_id: chatId, message_id: messageId });
    } else {
      await bot.sendMessage(chatId, result.text);
    }
    learningService.recordTrace({
      userId: user.id,
      chatId,
      rawText: text,
      inputKind,
      model: result.meta && result.meta.model,
      latencyMs: result.meta && result.meta.latencyMs,
      parsed: { pipeline: 'agent', kind: 'answer' },
      resolvedBy: { pipeline: 'agent', tools: (result.meta && result.meta.toolsUsed) || [] }
    });
    return true;
  }

  if (result.kind === 'question') {
    const question = `🤔 ${result.question}`;
    if (messageId) {
      await bot.editMessageText(question, { chat_id: chatId, message_id: messageId });
    } else {
      await bot.sendMessage(chatId, question);
    }
    return true;
  }

  const items = result.items.filter(item => item.projectId);
  const skipped = result.items.length - items.length;
  if (skipped > 0) {
    await bot.sendMessage(chatId, '📋 Сначала создайте проект для учёта транзакций.');
    if (items.length === 0) return true;
  }

  if (items.length > 1) {
    const summary = `🔢 Нашла ${items.length} операц. в сообщении:`;
    if (messageId) {
      await bot.editMessageText(summary, { chat_id: chatId, message_id: messageId });
      messageId = null; // дальше каждая операция — своим сообщением
    } else {
      await bot.sendMessage(chatId, summary);
    }
  }

  for (let index = 0; index < items.length; index += 1) {
    const item = { ...items[index], sourceText: text };
    const tempId = generateShortId();

    learningService.recordTrace({
      tempId,
      userId: user.id,
      chatId,
      rawText: text,
      inputKind,
      itemIndex: index,
      itemCount: items.length,
      model: result.meta && result.meta.model,
      latencyMs: result.meta && result.meta.latencyMs,
      parsed: { ...item, pipeline: 'agent' },
      resolved: { ...buildRow(item, user), project_name: item.project },
      resolvedBy: {
        ...(item.decidedBy || {}),
        pipeline: 'agent',
        confirmation: item.needsConfirmation ? item.reason : 'auto'
      }
    });

    const useMessageId = index === 0 ? messageId : null;

    try {
      if (item.needsConfirmation) {
        await showConfirmationCard(chatId, item, user, tempId, index, items.length, useMessageId);
      } else {
        await autoSave(chatId, item, user, tempId, useMessageId);
      }
    } catch (error) {
      logger.error(`🤖 Не удалось обработать операцию ${index + 1}: ${error.message}`);
      await bot.sendMessage(chatId, `❌ Не получилось записать «${item.description}». Попробуйте ещё раз.`);
    }
  }

  return true;
}

module.exports = {
  handleWithAgent,
  buildSavedText,
  buildConfirmationText,
  buildRow
};
