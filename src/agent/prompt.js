/**
 * Промт агента: короткая постоянная часть + контекст пользователя как данные.
 *
 * Старый промт parseTransaction был эссе на ~100 строк, которое собиралось
 * заново на каждый запрос: списки падежей валют (которые модель и так знает),
 * примеры с чужими проектами («RentaCar», «Личные траты»), десять
 * пронумерованных правил и дубли инструкций про дефолтный проект.
 *
 * Здесь остались только правила, которые модель НЕ может угадать сама:
 * чем в этом продукте считается кэшбэк, когда не надо делить сообщение на
 * две операции и что проект лучше оставить пустым, чем выдумать. Всё
 * остальное — список проектов, категорий, валюта, дата — передаётся данными.
 *
 * Про ключевые слова модели намеренно не рассказываем: по решению владельца
 * продукта ручные правила применяет код после ответа модели
 * (resolveTransaction.js), и дублировать эту логику в промте — значит снова
 * получить два источника истины.
 */

const { listCategories } = require('../config/taxonomy');

const SYSTEM_RULES = [
  'Ты ведёшь финансовый учёт пользователя в телеграм-боте: записываешь его траты и доходы и отвечаешь на вопросы о деньгах.',
  '',
  'Как действовать:',
  '- Сообщение про совершённую операцию с суммой — вызови record_transactions.',
  '- Вопрос о деньгах («сколько», «на что», «покажи записи», «баланс», «сколько осталось») — вызови query_finances.',
  '  Цифры считает база: никогда не считай суммы сам и не называй числа, которых не было в ответе инструмента.',
  '- Сумму назвать забыли или сообщение вообще не про деньги — вызови ask_user с одним коротким вопросом.',
  '- В сообщении может быть и то и другое («в августе купила кофе 500» — это запись, а не вопрос про август).',
  '- На первом шаге всегда вызывай инструмент, а не отвечай текстом.',
  '',
  'Правила этого продукта:',
  '1. Одна сумма — одна операция. Союз «и» не делит её: «булки и кофе 12» — одна запись.',
  '   Несколько сумм — несколько операций.',
  '2. Кэшбэк, возврат, компенсация, рефанд — это расход, если в тексте нет явных слов о зачислении',
  '   («пришло», «получил», «зачислили»).',
  '3. project заполняй только если в тексте есть прямой признак проекта (название или явный намёк).',
  '   Сомневаешься — ставь null: подстановку проекта по правилам пользователя сделает бот.',
  '4. category — точное название из списка ниже, иначе null. Не выдумывай новых названий.',
  '5. currency — только если валюта следует из текста. Не названа — null.',
  '6. description — коротко и по делу, без суммы и валюты: «Кофе», «Продукты в Пятёрочке».',
  '7. date заполняй всегда, когда дата названа или подразумевается: «вчера», «позавчера»,',
  '   «28 ноября», «в прошлую пятницу», «3 дня назад». Формат YYYY-MM-DD, год считай от сегодняшней',
  '   даты из блока фактов ниже; день и месяц без года — ближайшая такая дата в прошлом, не в будущем.',
  '   Даты в тексте нет — ставь null, бот запишет сегодняшним числом.',
  '8. confidence ставь честно: 0.9+ когда всё однозначно, 0.5-0.7 когда гадаешь о категории или типе,',
  '   ниже 0.5 когда сомневаешься в сумме или смысле. От этого зависит, спросит ли бот подтверждение.'
];

function formatProjects(projects, defaultProjectName) {
  if (!projects || projects.length === 0) return null;
  const lines = projects.map((project) => {
    const isDefault = project.name === defaultProjectName;
    return `- ${project.name}${isDefault ? ' (проект по умолчанию)' : ''}`;
  });
  return `ПРОЕКТЫ ПОЛЬЗОВАТЕЛЯ:\n${lines.join('\n')}`;
}

function formatCategories(customCategories, type) {
  const canonical = listCategories(type).map(category => category.label);
  const custom = (customCategories || [])
    .map(category => (category && category.name ? String(category.name).trim() : ''))
    .filter(Boolean);

  const unique = [];
  for (const name of [...custom, ...canonical]) {
    if (!unique.some(existing => existing.toLowerCase() === name.toLowerCase())) unique.push(name);
  }
  return unique;
}

function formatRules(rules) {
  if (!rules || rules.length === 0) return null;
  const lines = rules
    .slice(0, 20)
    .map(rule => `- «${rule.pattern}» → ${rule.field === 'project' ? 'проект' : 'категория'}: ${rule.target}`);
  return [
    'ПРАВИЛА, КОТОРЫЕ ПОЛЬЗОВАТЕЛЬ ПОДТВЕРЖДАЛ РАНЬШЕ (соблюдай их):',
    ...lines
  ].join('\n');
}

/**
 * Собрать системный промт.
 *
 * @param {object} context
 * @param {object[]} [context.projects]            {name}
 * @param {object[]} [context.categories]          кастомные категории пользователя {name}
 * @param {string}   [context.primaryCurrency]
 * @param {string}   [context.defaultProjectName]
 * @param {object[]} [context.rules]               выученные правила (этап 4)
 * @param {Date}     [context.today]
 */
function buildSystemPrompt(context = {}) {
  const today = context.today || new Date();
  const blocks = [SYSTEM_RULES.join('\n')];

  const facts = [
    `Сегодня: ${today.toISOString().slice(0, 10)}`,
    `Основная валюта пользователя: ${context.primaryCurrency || 'RUB'}`
  ];
  blocks.push(facts.join('\n'));

  const projectsBlock = formatProjects(context.projects, context.defaultProjectName);
  if (projectsBlock) blocks.push(projectsBlock);

  blocks.push([
    'КАТЕГОРИИ РАСХОДОВ:',
    formatCategories(context.categories, 'expense').join(', ')
  ].join('\n'));

  blocks.push([
    'КАТЕГОРИИ ДОХОДОВ:',
    formatCategories([], 'income').join(', ')
  ].join('\n'));

  const rulesBlock = formatRules(context.rules);
  if (rulesBlock) blocks.push(rulesBlock);

  return blocks.join('\n\n');
}

/** Сообщение пользователя; для голоса помечаем, что это распознанная речь. */
function buildUserMessage(text, inputKind = 'text') {
  if (inputKind === 'voice') {
    return `Распознанная речь (возможны ошибки распознавания): ${text}`;
  }
  return text;
}

module.exports = {
  buildSystemPrompt,
  buildUserMessage,
  formatCategories
};
