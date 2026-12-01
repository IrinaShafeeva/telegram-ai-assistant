/**
 * Разбор загруженных файлов в строки операций: CSV, TSV, Excel, PDF, текст.
 *
 * Логика двухуровневая и это сделано намеренно:
 *   1. Если в файле есть распознаваемые столбцы (дата, сумма, описание) —
 *      операции собираются КОДОМ, без обращения к модели. Это точно, быстро и
 *      бесплатно, а для выгрузки из банка на 300 строк ещё и единственный
 *      разумный путь.
 *   2. Строки, которые разобрать не удалось, отправляются агенту пачками —
 *      там, где нужен человеческий смысл («Пятёрочка 1 234,56» без столбцов).
 *
 * Excel и PDF подключаются мягко (optional require): если библиотека не
 * установилась на хостинге, бот не падает, а просит прислать CSV.
 */

const logger = require('../utils/logger');

const MAX_ROWS = 1000;

const KIND_BY_EXTENSION = {
  csv: 'csv',
  tsv: 'csv',
  txt: 'text',
  xlsx: 'xlsx',
  xlsm: 'xlsx',
  xls: 'xlsx',
  pdf: 'pdf'
};

/** Заголовки столбцов, которые встречаются в выгрузках банков и в ручных табличках. */
const COLUMN_PATTERNS = {
  date: ['дата', 'date', 'дата операции', 'дата проводки', 'дата транзакции', 'когда', 'день'],
  description: ['описание', 'назначение', 'комментарий', 'операция', 'наименование', 'куда', 'на что', 'товар', 'место', 'description', 'merchant', 'details', 'narrative'],
  amount: ['сумма', 'amount', 'сумма операции', 'сумма в валюте счёта', 'сумма в валюте счета', 'итого', 'цена', 'стоимость', 'value', 'total'],
  currency: ['валюта', 'currency', 'cur'],
  category: ['категория', 'category', 'тип расхода', 'статья'],
  project: ['проект', 'project', 'счёт', 'счет', 'кошелёк', 'кошелек', 'account'],
  type: ['тип', 'type', 'доход/расход', 'операция тип', 'направление'],
  debit: ['расход', 'списание', 'debit', 'выдача', 'расходы'],
  credit: ['доход', 'поступление', 'credit', 'зачисление', 'приход', 'доходы']
};

function detectKind(fileName = '', mimeType = '') {
  const extension = String(fileName).toLowerCase().split('.').pop();
  if (KIND_BY_EXTENSION[extension]) return KIND_BY_EXTENSION[extension];

  const mime = String(mimeType).toLowerCase();
  if (mime.includes('csv')) return 'csv';
  if (mime.includes('spreadsheet') || mime.includes('excel')) return 'xlsx';
  if (mime.includes('pdf')) return 'pdf';
  if (mime.startsWith('text/')) return 'text';
  return null;
}

/** Какой разделитель в CSV: запятая, точка с запятой или табуляция. */
function guessDelimiter(text) {
  const sample = text.split(/\r?\n/).slice(0, 5).join('\n');
  const counts = [
    { delimiter: ';', count: (sample.match(/;/g) || []).length },
    { delimiter: '\t', count: (sample.match(/\t/g) || []).length },
    { delimiter: ',', count: (sample.match(/,/g) || []).length }
  ].sort((a, b) => b.count - a.count);
  return counts[0].count > 0 ? counts[0].delimiter : ',';
}

/**
 * Разбор CSV без внешних библиотек: кавычки, экранированные кавычки внутри
 * значения, переводы строк внутри кавычек, BOM.
 */
function parseCsv(input, delimiterOverride = null) {
  const text = String(input || '').replace(/^﻿/, '');
  const delimiter = delimiterOverride || guessDelimiter(text);

  const rows = [];
  let row = [];
  let value = '';
  let inQuotes = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];

    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          value += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        value += char;
      }
      continue;
    }

    if (char === '"') {
      inQuotes = true;
      continue;
    }
    if (char === delimiter) {
      row.push(value.trim());
      value = '';
      continue;
    }
    if (char === '\n') {
      row.push(value.trim());
      value = '';
      if (row.some(cell => cell !== '')) rows.push(row);
      row = [];
      continue;
    }
    if (char === '\r') continue;

    value += char;
  }

  row.push(value.trim());
  if (row.some(cell => cell !== '')) rows.push(row);

  return rows;
}

/**
 * Сумма из текста выгрузки: «1 234,56», «-500», «(500)», «500 ₽», «1,234.56».
 * @returns {{amount: number, negative: boolean}|null}
 */
function parseAmountCell(input) {
  if (typeof input === 'number') {
    return Number.isFinite(input) ? { amount: Math.abs(input), negative: input < 0 } : null;
  }

  let text = String(input || '').trim();
  if (!text) return null;

  const inBrackets = /^\(.*\)$/.test(text);
  const hasMinus = /^-|−/.test(text) || /-\s*$/.test(text);

  text = text
    .replace(/[()]/g, '')
    .replace(/[^\d.,\-−]/g, '')
    .replace(/[−]/g, '-')
    .replace(/-/g, '');

  if (!text) return null;

  const lastComma = text.lastIndexOf(',');
  const lastDot = text.lastIndexOf('.');

  // Десятичный разделитель — тот знак, который стоит правее, если за ним 1-2 цифры.
  let normalized = text;
  const decimalPosition = Math.max(lastComma, lastDot);
  if (decimalPosition > -1 && text.length - decimalPosition - 1 <= 2) {
    normalized = `${text.slice(0, decimalPosition).replace(/[.,]/g, '')}.${text.slice(decimalPosition + 1)}`;
  } else {
    normalized = text.replace(/[.,]/g, '');
  }

  const amount = Number.parseFloat(normalized);
  if (!Number.isFinite(amount) || amount === 0) return null;

  return { amount: Math.abs(amount), negative: inBrackets || hasMinus };
}

const CURRENCY_BY_MARKER = [
  [/₽|руб|rub|rur/i, 'RUB'],
  [/€|eur|евро/i, 'EUR'],
  [/\$|usd|доллар/i, 'USD'],
  [/₴|грн|uah|грив/i, 'UAH'],
  [/£|gbp|фунт/i, 'GBP'],
  [/₸|kzt|тенге/i, 'KZT'],
  [/¥|jpy|cny|юан|иен/i, 'JPY']
];

function parseCurrencyCell(input) {
  const text = String(input || '');
  if (!text.trim()) return null;
  for (const [pattern, code] of CURRENCY_BY_MARKER) {
    if (pattern.test(text)) return code;
  }
  return null;
}

/** Дата из ячейки: ISO, 01.12.2026, 1/12/26, 2026/12/01, Excel-серийный номер. */
function parseDateCell(input) {
  if (input instanceof Date && !Number.isNaN(input.getTime())) {
    return input.toISOString().slice(0, 10);
  }

  // Excel хранит даты числом дней от 1899-12-30.
  if (typeof input === 'number' && input > 20000 && input < 60000) {
    const base = Date.UTC(1899, 11, 30);
    return new Date(base + input * 86400000).toISOString().slice(0, 10);
  }

  const text = String(input || '').trim();
  if (!text) return null;

  const iso = text.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/);
  if (iso) {
    return `${iso[1]}-${String(iso[2]).padStart(2, '0')}-${String(iso[3]).padStart(2, '0')}`;
  }

  const dmy = text.match(/^(\d{1,2})[-./](\d{1,2})[-./](\d{2,4})/);
  if (dmy) {
    const year = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
    return `${year}-${String(dmy[2]).padStart(2, '0')}-${String(dmy[1]).padStart(2, '0')}`;
  }

  return null;
}

function normalizeHeader(value) {
  return String(value || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9/ ]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Сопоставить столбцы файла с полями операции по заголовку.
 * @returns {object|null} {date: 0, amount: 2, ...} либо null, если заголовка нет
 */
function detectColumns(headerRow) {
  if (!Array.isArray(headerRow)) return null;
  const normalized = headerRow.map(normalizeHeader);

  const mapping = {};
  for (const [field, patterns] of Object.entries(COLUMN_PATTERNS)) {
    const index = normalized.findIndex(cell => cell && patterns.some(pattern => cell === pattern));
    if (index > -1) {
      mapping[field] = index;
      continue;
    }
    const loose = normalized.findIndex(cell => cell && patterns.some(pattern => cell.includes(pattern)));
    if (loose > -1) mapping[field] = loose;
  }

  // Заголовок считаем настоящим, только если нашлась сумма (или дебет/кредит)
  // вместе с описанием или датой.
  const hasAmount = mapping.amount !== undefined || mapping.debit !== undefined || mapping.credit !== undefined;
  const hasContext = mapping.description !== undefined || mapping.date !== undefined;
  return hasAmount && hasContext ? mapping : null;
}

/**
 * Похожа ли ячейка на дату ПО ВИДУ (а не по тому, что parseDateCell смог её
 * разобрать). Отдельная проверка нужна, потому что parseDateCell принимает
 * excel-овский серийный номер, и тогда обычная сумма 25000 выглядела бы датой.
 */
function looksLikeDateCell(value) {
  if (value instanceof Date) return !Number.isNaN(value.getTime());
  const text = String(value === undefined || value === null ? '' : value).trim();
  if (!text) return false;
  return /^\d{4}[-./]\d{1,2}[-./]\d{1,2}/.test(text) || /^\d{1,2}[-./]\d{1,2}[-./]\d{2,4}/.test(text);
}

const PROBE_ROWS = 50;
const COLUMN_CONFIDENCE = 0.6;

/**
 * Определить столбцы по СОДЕРЖИМОМУ, когда заголовка нет.
 *
 * Это главный сценарий ручной таблички: «300,такси» или «такси,300» — шапки
 * нет, но сумму и описание видно без модели. Без этого каждая строка такого
 * файла уходила бы в модель, и сумму, которую можно просто прочитать,
 * пересчитывал бы GPT.
 *
 * Порядок разбора важен: сначала даты (01.12.2026 иначе читается как сумма
 * 1122026), потом суммы, остальное — текст.
 *
 * @returns {{mapping: object, skipFirstRow: boolean}|null}
 */
function inferColumnsByContent(rows) {
  const probe = (rows || []).slice(0, PROBE_ROWS);
  if (probe.length === 0) return null;

  const width = probe.reduce((max, row) => Math.max(max, row.length), 0);
  if (width === 0) return null;

  const stats = [];
  for (let column = 0; column < width; column += 1) {
    const stat = { filled: 0, dates: 0, amounts: 0, texts: 0, negatives: 0, textLength: 0 };

    for (const row of probe) {
      const cell = row[column];
      const text = String(cell === undefined || cell === null ? '' : cell).trim();
      if (!text) continue;
      stat.filled += 1;

      if (looksLikeDateCell(cell)) {
        stat.dates += 1;
        continue;
      }

      const amount = parseAmountCell(cell);
      if (amount) {
        stat.amounts += 1;
        if (amount.negative) stat.negatives += 1;
        continue;
      }

      stat.texts += 1;
      stat.textLength += text.length;
    }

    stats.push(stat);
  }

  const share = (part, whole) => (whole > 0 ? part / whole : 0);
  const dateColumns = [];
  const amountColumns = [];
  const textColumns = [];

  stats.forEach((stat, column) => {
    if (stat.filled === 0) return;
    if (share(stat.dates, stat.filled) >= COLUMN_CONFIDENCE) dateColumns.push(column);
    else if (share(stat.amounts, stat.filled) >= COLUMN_CONFIDENCE) amountColumns.push(column);
    else if (share(stat.texts, stat.filled) >= 0.5) textColumns.push(column);
  });

  if (amountColumns.length === 0) return null;

  // Несколько числовых столбцов — последний обычно остаток по счёту, а не
  // операция. Столбец со знаком минус почти наверняка и есть сумма операции.
  let amountColumn = amountColumns.find(column => stats[column].negatives > 0);
  if (amountColumn === undefined) {
    const withoutLast = amountColumns.filter(column => column !== width - 1);
    amountColumn = (withoutLast.length > 0 ? withoutLast : amountColumns)[0];
  }

  const descriptionColumn = textColumns
    .slice()
    .sort((a, b) => stats[b].textLength - stats[a].textLength)[0];

  if (descriptionColumn === undefined && dateColumns.length === 0) return null;

  const mapping = { amount: amountColumn };
  if (descriptionColumn !== undefined) mapping.description = descriptionColumn;
  if (dateColumns.length > 0) mapping.date = dateColumns[0];

  // Шапка, названия которой мы не узнали: в первой строке суммы нет, а дальше
  // она есть. Такую строку пропускаем, чтобы не отдавать её модели.
  const amountIn = (row) => Boolean(row && parseAmountCell(row[amountColumn]));
  const skipFirstRow = probe.length >= 3
    && !amountIn(probe[0])
    && probe.slice(1).filter(amountIn).length >= 2;

  return { mapping, skipFirstRow };
}

function cellValue(row, index) {
  if (index === undefined || index === null) return '';
  const value = row[index];
  return value === undefined || value === null ? '' : value;
}

function detectTypeFromCell(value) {
  const text = String(value || '').toLowerCase();
  if (!text) return null;
  if (/(доход|поступл|приход|зачисл|income|credit|\+)/.test(text)) return 'income';
  if (/(расход|списан|выдача|expense|debit|-)/.test(text)) return 'expense';
  return null;
}

/**
 * Превратить строки файла в операции.
 *
 * @param {Array[]} rows
 * @returns {{records: object[], unparsed: object[], mapping: object|null, headerRow: string[]|null}}
 */
function rowsToRecords(rows) {
  const clean = (rows || []).filter(row => Array.isArray(row) && row.some(cell => String(cell || '').trim() !== ''));
  if (clean.length === 0) return { records: [], unparsed: [], mapping: null, headerRow: null };

  // Сначала пробуем шапку, и только если её нет — определяем столбцы по
  // содержимому. Табличка без заголовков («300,такси») раньше целиком уходила
  // в модель, хотя сумму и описание в ней видно без неё.
  const headerMapping = detectColumns(clean[0]);
  const inferred = headerMapping ? null : inferColumnsByContent(clean);
  const mapping = headerMapping || (inferred ? inferred.mapping : null);
  const skipFirstRow = Boolean(headerMapping) || Boolean(inferred && inferred.skipFirstRow);
  const dataRows = skipFirstRow ? clean.slice(1) : clean;
  const headerRow = skipFirstRow ? clean[0] : null;

  const records = [];
  const unparsed = [];

  dataRows.slice(0, MAX_ROWS).forEach((row, index) => {
    const lineNumber = index + (skipFirstRow ? 2 : 1);
    const rawLine = row.map(cell => String(cell === undefined || cell === null ? '' : cell).trim()).filter(Boolean).join(' | ');
    if (!rawLine) return;

    if (!mapping) {
      unparsed.push({ line: lineNumber, text: rawLine });
      return;
    }

    let amountInfo = parseAmountCell(cellValue(row, mapping.amount));
    let type = null;

    // Банковские выгрузки часто дают два столбца: расход и доход.
    if (!amountInfo && mapping.debit !== undefined) {
      const debit = parseAmountCell(cellValue(row, mapping.debit));
      if (debit) {
        amountInfo = debit;
        type = 'expense';
      }
    }
    if (!amountInfo && mapping.credit !== undefined) {
      const credit = parseAmountCell(cellValue(row, mapping.credit));
      if (credit) {
        amountInfo = credit;
        type = 'income';
      }
    }

    if (!amountInfo) {
      unparsed.push({ line: lineNumber, text: rawLine });
      return;
    }

    if (!type) {
      type = detectTypeFromCell(cellValue(row, mapping.type))
        || (amountInfo.negative ? 'expense' : null);
    }

    const description = String(cellValue(row, mapping.description) || '').trim();

    records.push({
      line: lineNumber,
      type,                                   // null — тип определит агент или дефолт
      negative: amountInfo.negative,          // знак суммы: по нему видно, выгрузка это или ручная табличка
      amount: amountInfo.amount,
      currency: parseCurrencyCell(cellValue(row, mapping.currency))
        || parseCurrencyCell(cellValue(row, mapping.amount)),
      description: description || null,
      category: String(cellValue(row, mapping.category) || '').trim() || null,
      project: String(cellValue(row, mapping.project) || '').trim() || null,
      date: parseDateCell(cellValue(row, mapping.date)),
      rawLine
    });
  });

  return {
    records,
    unparsed,
    mapping,
    headerRow,
    mappingSource: headerMapping ? 'header' : (inferred ? 'content' : null)
  };
}

/** Текстовые строки PDF/txt: каждая непустая строка — кандидат на операцию. */
function textToRows(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 1)
    .map(line => [line]);
}

function requireOptional(moduleName) {
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    return require(moduleName);
  } catch (error) {
    logger.warn(`📄 Модуль ${moduleName} недоступен: ${error.message}`);
    return null;
  }
}

async function extractXlsx(buffer) {
  const ExcelJS = requireOptional('exceljs');
  if (!ExcelJS) {
    const error = new Error('Чтение Excel недоступно: не установлена библиотека exceljs. Пришлите файл в CSV.');
    error.code = 'MODULE_MISSING';
    throw error;
  }

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);

  const rows = [];
  const sheet = workbook.worksheets[0];
  if (!sheet) return rows;

  sheet.eachRow({ includeEmpty: false }, (row) => {
    const values = [];
    row.eachCell({ includeEmpty: true }, (cell) => {
      const value = cell.value;
      if (value === null || value === undefined) {
        values.push('');
      } else if (value instanceof Date) {
        values.push(value);
      } else if (typeof value === 'object') {
        // Формулы и rich text: берём отображаемый результат.
        values.push(value.result !== undefined ? value.result : (value.text !== undefined ? value.text : ''));
      } else {
        values.push(value);
      }
    });
    rows.push(values);
  });

  return rows;
}

async function extractPdf(buffer) {
  const pdfParse = requireOptional('pdf-parse');
  if (!pdfParse) {
    const error = new Error('Чтение PDF недоступно: не установлена библиотека pdf-parse. Пришлите файл в CSV.');
    error.code = 'MODULE_MISSING';
    throw error;
  }

  const parsed = await pdfParse(buffer);
  const text = String(parsed.text || '').trim();
  if (!text) {
    const error = new Error('В PDF не нашлось текста — похоже, это сканированный документ. Пришлите CSV или Excel.');
    error.code = 'EMPTY_PDF';
    throw error;
  }
  return { text, rows: textToRows(text) };
}

/**
 * Достать строки из файла.
 *
 * @param {object} input
 * @param {Buffer} input.buffer
 * @param {string} input.fileName
 * @param {string} [input.mimeType]
 * @returns {Promise<{kind: string, rows: Array[], text: string|null}>}
 */
async function extractRows({ buffer, fileName, mimeType }) {
  const kind = detectKind(fileName, mimeType);

  if (kind === 'csv') {
    const text = buffer.toString('utf8');
    return { kind, rows: parseCsv(text), text };
  }

  if (kind === 'text') {
    const text = buffer.toString('utf8');
    // Текстовый файл может оказаться CSV без расширения.
    const asCsv = parseCsv(text);
    const looksTabular = asCsv.length > 1 && asCsv[0].length > 1;
    return { kind: looksTabular ? 'csv' : 'text', rows: looksTabular ? asCsv : textToRows(text), text };
  }

  if (kind === 'xlsx') {
    return { kind, rows: await extractXlsx(buffer), text: null };
  }

  if (kind === 'pdf') {
    const { text, rows } = await extractPdf(buffer);
    return { kind, rows, text };
  }

  const error = new Error('Не понимаю этот формат. Пришлите CSV, Excel или PDF.');
  error.code = 'UNSUPPORTED';
  throw error;
}

module.exports = {
  detectKind,
  inferColumnsByContent,
  looksLikeDateCell,
  parseCsv,
  parseAmountCell,
  parseCurrencyCell,
  parseDateCell,
  detectColumns,
  rowsToRecords,
  textToRows,
  extractRows,
  MAX_ROWS
};
