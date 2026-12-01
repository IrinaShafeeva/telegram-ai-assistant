/**
 * Загрузка файла с операциями: CSV, Excel, PDF, текст.
 *
 * Сценарий:
 *   файл (можно с подписью «за 28 ноября») → разбор построчно → предпросмотр
 *   с итогами → подтверждение → запись пачкой → возможность отменить импорт.
 *
 * Почему с предпросмотром: записать 200 строк молча нельзя. Для одной
 * операции агент может сохранить сразу, для файла подтверждение обязательно.
 *
 * Дата проведения берётся из подписи к файлу, иначе из столбца с датой,
 * иначе сегодняшняя. Её можно поменять кнопкой уже после разбора.
 */

const axios = require('axios');
const { getBot } = require('../../utils/bot');
const logger = require('../../utils/logger');
const { generateShortId } = require('../../utils/shortId');
const { stateManager, STATE_TYPES } = require('../../utils/stateManager');
const { expenseService, incomeService } = require('../../services/supabase');
const learningService = require('../../services/learning');
const fileImport = require('../../services/fileImport');
const { loadContext } = require('../../agent');
const { buildImportItems, summarizeImport } = require('../../agent/importFile');
const { parseDateHint, formatDateHuman } = require('../../utils/dateHint');

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const PENDING_TTL_MS = 60 * 60 * 1000;
const PREVIEW_LINES = 10;

/** importId → {userId, chatId, items, skipped, summary, fileName, dateOverride, context, savedIds} */
const pendingImports = new Map();

function rememberImport(importId, payload) {
  pendingImports.set(importId, { ...payload, expiresAt: Date.now() + PENDING_TTL_MS });
}

function getImport(importId) {
  const pending = pendingImports.get(importId);
  if (!pending) return null;
  if (pending.expiresAt <= Date.now()) {
    pendingImports.delete(importId);
    return null;
  }
  return pending;
}

setInterval(() => {
  const now = Date.now();
  for (const [id, pending] of pendingImports.entries()) {
    if (pending.expiresAt <= now) pendingImports.delete(id);
  }
}, 10 * 60 * 1000).unref?.();

function formatAmount(amount) {
  return Number(amount) % 1 === 0 ? String(Number(amount)) : Number(amount).toFixed(2);
}

function buildPreviewText(pending) {
  const { summary, fileName, skipped, items, dateOverride } = pending;
  const lines = [`📄 ${fileName}`, ''];

  lines.push(`Нашла операций: ${summary.count}`);
  if (summary.expenseCount > 0) {
    lines.push(`💸 Расходы: ${summary.expenseCount} на ${formatAmount(summary.expenseTotal)} ${summary.currency}`);
  }
  if (summary.incomeCount > 0) {
    lines.push(`💰 Доходы: ${summary.incomeCount} на ${formatAmount(summary.incomeTotal)} ${summary.currency}`);
  }

  if (dateOverride) {
    lines.push(`📅 Все операции проведу за ${formatDateHuman(dateOverride)}`);
  } else if (summary.dateFrom && summary.dateTo) {
    const fromFile = items.some(item => item.dateSource === 'file');
    const label = summary.dateFrom === summary.dateTo
      ? formatDateHuman(summary.dateFrom)
      : `${formatDateHuman(summary.dateFrom)} — ${formatDateHuman(summary.dateTo)}`;
    lines.push(`📅 Даты ${fromFile ? 'из файла' : '(сегодня, в файле дат не было)'}: ${label}`);
  }

  const projects = summary.projects.slice(0, 5)
    .map(project => `${project.name} (${project.count})`)
    .join(', ');
  if (projects) lines.push(`📋 Проекты: ${projects}`);

  if (summary.mixedCurrencies) {
    lines.push('⚠️ В файле несколько валют — записываю каждую как в файле.');
  }

  if (skipped.length > 0) {
    lines.push('', `⏭️ Пропущу ${skipped.length} строк(и): ${skipped.slice(0, 3).map(row => `${row.line} — ${row.reason}`).join('; ')}`);
  }

  lines.push('', 'Записать?');
  return lines.join('\n');
}

function buildPreviewKeyboard(importId) {
  return {
    inline_keyboard: [
      [{ text: '✅ Записать всё', callback_data: `import_confirm:${importId}` }],
      [
        { text: '📅 Задать дату', callback_data: `import_date:${importId}` },
        { text: '👀 Показать строки', callback_data: `import_rows:${importId}` }
      ],
      [{ text: '❌ Отмена', callback_data: `import_cancel:${importId}` }]
    ]
  };
}

function buildRowsText(pending) {
  const lines = [`👀 Первые ${Math.min(PREVIEW_LINES, pending.items.length)} из ${pending.items.length}:`, ''];
  pending.items.slice(0, PREVIEW_LINES).forEach((item, index) => {
    const sign = item.type === 'income' ? '+' : '-';
    lines.push(
      `${index + 1}. ${item.date} · ${sign}${formatAmount(item.amount)} ${item.currency} · ${item.category || 'без категории'} · ${item.project || 'без проекта'}`
    );
    lines.push(`   ${item.description}`);
  });
  if (pending.items.length > PREVIEW_LINES) {
    lines.push('', `… и ещё ${pending.items.length - PREVIEW_LINES}`);
  }
  return lines.join('\n');
}

async function downloadDocument(document) {
  const bot = getBot();
  const fileLink = await bot.getFileLink(document.file_id);
  const response = await axios.get(fileLink, {
    responseType: 'arraybuffer',
    timeout: 60000,
    maxContentLength: MAX_FILE_BYTES
  });
  return Buffer.from(response.data);
}

/** Пересобрать операции под новую дату проведения, не трогая остальное. */
function applyDateOverride(pending, dateIso) {
  return pending.items.map(item => ({
    ...item,
    date: dateIso,
    dateSource: 'override'
  }));
}

async function handleDocument(msg) {
  const bot = getBot();
  const chatId = msg.chat.id;
  const user = msg.user;
  const document = msg.document;

  if (!document) return;

  const kind = fileImport.detectKind(document.file_name, document.mime_type);
  if (!kind) {
    await bot.sendMessage(chatId, [
      '📄 Не понимаю этот формат.',
      '',
      'Пришлите CSV, Excel или PDF. Самый надёжный вариант — CSV со столбцами:',
      '`сумма, описание` или `дата, описание, сумма, валюта`.',
      '',
      'Подпись к файлу задаёт дату проведения: «за 28 ноября».'
    ].join('\n'), { parse_mode: 'Markdown' });
    return;
  }

  if (document.file_size && document.file_size > MAX_FILE_BYTES) {
    await bot.sendMessage(chatId, '📄 Файл больше 10 МБ. Пришлите выгрузку меньшего периода.');
    return;
  }

  const processing = await bot.sendMessage(chatId, '📄 Читаю файл…');

  try {
    const buffer = await downloadDocument(document);
    const extracted = await fileImport.extractRows({
      buffer,
      fileName: document.file_name || 'file',
      mimeType: document.mime_type
    });

    const parsed = fileImport.rowsToRecords(extracted.rows);
    if (parsed.records.length === 0 && parsed.unparsed.length === 0) {
      await bot.editMessageText('📄 В файле не нашлось строк с операциями.', {
        chat_id: chatId,
        message_id: processing.message_id
      });
      return;
    }

    const context = await loadContext(user);
    if (!context.defaultProject) {
      await bot.editMessageText('📋 Сначала создайте проект — операции некуда записывать.', {
        chat_id: chatId,
        message_id: processing.message_id,
        reply_markup: { inline_keyboard: [[{ text: '➕ Создать проект', callback_data: 'create_project' }]] }
      });
      return;
    }

    // Дата проведения из подписи к файлу: «за 28 ноября», «вчера».
    const dateOverride = parseDateHint(msg.caption || '', new Date());

    await bot.editMessageText(
      `📄 Разбираю ${parsed.records.length + parsed.unparsed.length} строк…`,
      { chat_id: chatId, message_id: processing.message_id }
    );

    const { items, skipped, meta } = await buildImportItems({
      records: parsed.records,
      unparsed: parsed.unparsed,
      context,
      dateOverride
    });

    if (items.length === 0) {
      await bot.editMessageText([
        '📄 Ни одной операции разобрать не удалось.',
        skipped.length > 0 ? `\nПричины: ${[...new Set(skipped.map(row => row.reason))].join(', ')}` : '',
        '\nСамый надёжный формат — CSV со столбцами `сумма, описание`.'
      ].join(''), {
        chat_id: chatId,
        message_id: processing.message_id,
        parse_mode: 'Markdown'
      });
      return;
    }

    const importId = generateShortId();
    const pending = {
      userId: user.id,
      chatId,
      user,
      context,
      items,
      skipped,
      summary: summarizeImport(items, context.primaryCurrency),
      fileName: document.file_name || 'файл',
      dateOverride,
      meta,
      savedIds: []
    };
    rememberImport(importId, pending);

    await bot.editMessageText(buildPreviewText(pending), {
      chat_id: chatId,
      message_id: processing.message_id,
      reply_markup: buildPreviewKeyboard(importId)
    });

    logger.info(`📄 Импорт ${importId}: ${items.length} операц. из «${pending.fileName}», пачек к модели ${meta.batches}`);
  } catch (error) {
    logger.error(`📄 Импорт файла не удался: ${error.message}`);
    const message = error.code === 'MODULE_MISSING' || error.code === 'EMPTY_PDF' || error.code === 'UNSUPPORTED'
      ? error.message
      : 'Не получилось прочитать файл. Попробуйте прислать его в CSV.';
    await bot.editMessageText(`📄 ${message}`, {
      chat_id: chatId,
      message_id: processing.message_id
    }).catch(() => bot.sendMessage(chatId, `📄 ${message}`));
  }
}

async function refreshPreview(chatId, messageId, importId) {
  const bot = getBot();
  const pending = getImport(importId);
  if (!pending) return;
  await bot.editMessageText(buildPreviewText(pending), {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: buildPreviewKeyboard(importId)
  });
}

async function handleImportCallback(chatId, messageId, data, user) {
  const bot = getBot();
  const [action, importId] = data.split(':');
  const pending = getImport(importId);

  if (!pending) {
    await bot.editMessageText('📄 Этот импорт уже неактуален. Пришлите файл снова.', {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  if (pending.userId !== user.id) {
    await bot.editMessageText('📄 Этот импорт начинал другой пользователь.', {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  if (action === 'import_cancel') {
    pendingImports.delete(importId);
    await bot.editMessageText('📄 Импорт отменён, ничего не записано.', {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  if (action === 'import_rows') {
    await bot.editMessageText(buildRowsText(pending), {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: buildPreviewKeyboard(importId)
    });
    return;
  }

  if (action === 'import_date') {
    stateManager.setState(chatId, STATE_TYPES.IMPORT_WAITING_DATE, { importId, messageId }, 15);
    await bot.editMessageText([
      '📅 За какое число провести операции?',
      '',
      'Напишите, например: «28 ноября», «28.11», «вчера» или «2026-11-28».',
      'Чтобы оставить даты из файла — напишите «из файла».'
    ].join('\n'), {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  if (action === 'import_undo') {
    await undoImport(chatId, messageId, importId);
    return;
  }

  if (action === 'import_confirm') {
    await saveImport(chatId, messageId, importId);
  }
}

/** Ввод даты проведения после кнопки «Задать дату». */
async function handleImportDateInput(msg, userState) {
  const bot = getBot();
  const chatId = msg.chat.id;
  const text = String(msg.text || '').trim();
  const { importId, messageId } = userState.data || {};
  const pending = getImport(importId);

  stateManager.clearState(chatId);

  if (!pending) {
    await bot.sendMessage(chatId, '📄 Этот импорт уже неактуален. Пришлите файл снова.');
    return;
  }

  if (/из файла|как в файле/i.test(text)) {
    pending.dateOverride = null;
    const todayIso = new Date().toISOString().slice(0, 10);
    pending.items = pending.items.map(item => ({
      ...item,
      date: item.fileDate || todayIso,
      dateSource: item.fileDate ? 'file' : 'today'
    }));
    pending.summary = summarizeImport(pending.items, pending.context.primaryCurrency);
    await refreshPreview(chatId, messageId, importId);
    return;
  }

  const dateIso = parseDateHint(text, new Date());
  if (!dateIso) {
    stateManager.setState(chatId, STATE_TYPES.IMPORT_WAITING_DATE, { importId, messageId }, 15);
    await bot.sendMessage(chatId, '📅 Не поняла дату. Попробуйте «28 ноября», «28.11» или «2026-11-28».');
    return;
  }

  pending.dateOverride = dateIso;
  pending.items = applyDateOverride(pending, dateIso);
  pending.summary = summarizeImport(pending.items, pending.context.primaryCurrency);

  await refreshPreview(chatId, messageId, importId);
  await bot.sendMessage(chatId, `📅 Проведу все операции за ${formatDateHuman(dateIso)}.`);
}

async function saveImport(chatId, messageId, importId) {
  const bot = getBot();
  const pending = getImport(importId);
  if (!pending) return;

  await bot.editMessageText(`💾 Записываю ${pending.items.length} операц.…`, {
    chat_id: chatId,
    message_id: messageId
  });

  const savedIds = { expense: [], income: [] };
  const failures = [];

  for (const item of pending.items) {
    const row = item.type === 'income'
      ? {
          user_id: pending.userId,
          project_id: item.projectId,
          amount: item.amount,
          currency: item.currency,
          category: item.category || 'Прочие доходы',
          description: item.description,
          income_date: item.date,
          source_text: item.rawLine || null,
          source: 'import'
        }
      : {
          user_id: pending.userId,
          project_id: item.projectId,
          amount: item.amount,
          currency: item.currency,
          category: item.category || 'Прочее',
          description: item.description,
          expense_date: item.date,
          source: 'import'
        };

    try {
      const saved = item.type === 'income'
        ? await incomeService.create(row)
        : await expenseService.create(row);
      if (saved && saved.id) savedIds[item.type].push(saved.id);
    } catch (error) {
      failures.push({ line: item.line, reason: error.message });
      logger.warn(`📄 Импорт: строка ${item.line} не записана: ${error.message}`);
    }
  }

  pending.savedIds = savedIds;
  const total = savedIds.expense.length + savedIds.income.length;

  learningService.recordTrace({
    userId: pending.userId,
    chatId,
    rawText: `[импорт файла] ${pending.fileName}`,
    inputKind: 'text',
    itemCount: pending.items.length,
    model: pending.meta && pending.meta.model,
    parsed: { pipeline: 'import', count: pending.items.length },
    resolvedBy: { pipeline: 'import', batches: (pending.meta && pending.meta.batches) || 0 }
  });

  const lines = [`✅ Записано операций: ${total}`];
  if (pending.dateOverride) {
    lines.push(`📅 Все за ${formatDateHuman(pending.dateOverride)}`);
  }
  if (failures.length > 0) {
    lines.push(`⚠️ Не записалось: ${failures.length} (строки ${failures.slice(0, 5).map(f => f.line).join(', ')})`);
  }
  lines.push('', 'Google Sheets этот импорт не затронул — чтобы выгрузить, напишите «синк».');

  await bot.editMessageText(lines.join('\n'), {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: {
      inline_keyboard: [[{ text: '↩️ Отменить импорт', callback_data: `import_undo:${importId}` }]]
    }
  });
}

async function undoImport(chatId, messageId, importId) {
  const bot = getBot();
  const pending = getImport(importId);
  if (!pending || !pending.savedIds) return;

  let removed = 0;
  for (const id of pending.savedIds.expense || []) {
    try {
      await expenseService.delete(id, pending.userId);
      removed += 1;
    } catch (error) {
      logger.warn(`📄 Откат импорта: расход ${id} не удалён: ${error.message}`);
    }
  }
  for (const id of pending.savedIds.income || []) {
    try {
      await incomeService.delete(id, pending.userId);
      removed += 1;
    } catch (error) {
      logger.warn(`📄 Откат импорта: доход ${id} не удалён: ${error.message}`);
    }
  }

  pendingImports.delete(importId);

  await bot.editMessageText(`↩️ Импорт отменён, удалено записей: ${removed}.`, {
    chat_id: chatId,
    message_id: messageId
  });
}

module.exports = {
  handleDocument,
  handleImportCallback,
  handleImportDateInput,
  buildPreviewText,
  buildRowsText,
  pendingImports
};
