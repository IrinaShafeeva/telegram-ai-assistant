/**
 * Чистая логика разбора транзакции: выбор проекта, категории, нормализация типа.
 *
 * Вынесено из messages.js без изменения поведения, кроме одного исправления:
 * ключевые слова теперь матчатся с начала слова, а не подстрокой в любом месте
 * (раньше ключевое слово «дом» срабатывало на «бездомный», «еда» — на «обеда»).
 *
 * Модуль намеренно не зависит ни от Telegram, ни от Supabase, ни от OpenAI —
 * только так его можно прогонять на eval-сете (`npm run eval`).
 */

const logger = require('./logger');
const { normalizeCategoryFromText } = require('./transactionNormalizer');

/** ё→е, нижний регистр — для сравнения текста с ключевыми словами. */
function normalizeText(text) {
  return String(text || '').toLowerCase().replace(/ё/g, 'е');
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Совпадает ли ключевое слово с текстом.
 *
 * Матчим с начала слова и разрешаем любой хвост — это покрывает русскую
 * морфологию, которую пользователь имеет в виду, когда пишет ключевое слово
 * «аренд» («аренда», «аренды», «аренде»), и при этом не ловит ложные
 * срабатывания внутри слова («дом» ≠ «бездомный»).
 */
function keywordMatches(text, keyword) {
  const normalizedText = normalizeText(text);
  const normalizedKeyword = normalizeText(keyword).trim();
  if (!normalizedKeyword) return false;
  const pattern = new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegExp(normalizedKeyword)}`, 'u');
  return pattern.test(normalizedText);
}

/** 'аренда, машина' → ['аренда', 'машина'] */
function parseKeywords(keywords) {
  return String(keywords || '')
    .split(',')
    .map(keyword => keyword.trim())
    .filter(Boolean);
}

/** Первое ключевое слово из списка, которое совпало с текстом. */
function firstKeywordHit(text, keywords) {
  for (const keyword of parseKeywords(keywords)) {
    if (keywordMatches(text, keyword)) return keyword;
  }
  return null;
}

// Pick the user's default project: explicit user setting → family budget →
// personal project → first project. `allProjects` are full rows from
// projectService.findByUserId, `user` is the current user row (may carry
// default_project_id).
function pickDefaultProject(allProjects, user) {
  if (!allProjects || allProjects.length === 0) return null;

  if (user && user.default_project_id) {
    const chosen = allProjects.find(p => p.id === user.default_project_id);
    if (chosen) return chosen;
  }

  const family = allProjects.find(
    p => p.is_family_budget && p.is_active !== false
  );
  if (family) return family;

  const personal = allProjects.find(
    p => p.name === 'Личные траты' || p.name === 'Личные расходы'
  );
  return personal || allProjects[0];
}

function hasRefundLikeMarker(text) {
  return /(к[эе]шб[эе]к|cashback|возврат|вернул[аи]?|вернули|компенсац|refund|refunded|reimburse)/i.test(text || '');
}

function hasExplicitIncomeMarker(text) {
  return /(получил|получила|получили|приш[её]л|пришла|пришло|зачисл|доход|зарплат|оплатили|перевели|продал|продала)/i.test(text || '');
}

function mentionsNonDefaultProjectName(text, allProjects, defaultProject) {
  return (allProjects || []).some((project) => {
    if (!project?.name || project.id === defaultProject?.id) return false;
    return keywordMatches(text, project.name);
  });
}

function findProjectMentionedByName(text, allProjects) {
  return (allProjects || []).find((project) => {
    if (!project?.name) return false;
    return keywordMatches(text, project.name);
  }) || null;
}

function shouldPreferDefaultProject(text, allProjects, defaultProject) {
  return !!defaultProject?.is_family_budget &&
    hasRefundLikeMarker(text) &&
    !mentionsNonDefaultProjectName(text, allProjects, defaultProject);
}

function normalizeParsedTransaction(text, parsedTransaction) {
  if (!parsedTransaction) return parsedTransaction;
  if (
    parsedTransaction.type === 'income' &&
    hasRefundLikeMarker(text) &&
    !hasExplicitIncomeMarker(text)
  ) {
    logger.info(`↩️ Refund/cashback-like text without income marker → treating as expense: "${text}"`);
    return {
      ...parsedTransaction,
      type: 'expense',
      category: /доход/i.test(parsedTransaction.category || '') ? null : parsedTransaction.category
    };
  }
  return parsedTransaction;
}

/**
 * Выбрать проект для транзакции и объяснить, почему именно он.
 *
 * Приоритет (решение пользователя: ручное правило выше модели):
 *   упоминание названия проекта > ключевое слово > семейный дефолт >
 *   подсказка AI > дефолтный проект.
 *
 * @returns {{project: object|null, reason: string, keyword?: string}}
 */
function resolveProjectWithReason(text, ucProjects, allProjects, parsedTransaction, defaultProject) {
  if (shouldPreferDefaultProject(text, allProjects, defaultProject)) {
    return { project: defaultProject, reason: 'refund_to_family_default' };
  }

  const projectByName = findProjectMentionedByName(text, allProjects);
  if (projectByName) {
    return { project: projectByName, reason: 'project_name' };
  }

  // Детерминированное совпадение по ключевым словам — выигрывает у модели,
  // чтобы «семейный завтрак» всегда попадал в семейный проект.
  for (const uc of (ucProjects || [])) {
    const keyword = firstKeywordHit(text, uc.keywords);
    if (!keyword) continue;
    const match = (allProjects || []).find(p => p.id === uc.id);
    if (match) {
      return { project: match, reason: 'keyword', keyword };
    }
  }

  if (defaultProject?.is_family_budget) {
    return { project: defaultProject, reason: 'family_default' };
  }

  if (parsedTransaction && parsedTransaction.project) {
    const aiMatch = (allProjects || []).find(p => p.name === parsedTransaction.project);
    if (aiMatch) {
      return { project: aiMatch, reason: 'ai' };
    }
    logger.warn(`⚠️ AI suggested unknown project "${parsedTransaction.project}", using default`);
    return { project: defaultProject, reason: 'default_after_unknown_ai' };
  }

  return { project: defaultProject, reason: 'default' };
}

/** Обратная совместимость: прежняя подпись, возвращает только проект. */
function resolveProject(text, ucProjects, allProjects, parsedTransaction, defaultProject) {
  const { project, reason, keyword } = resolveProjectWithReason(
    text, ucProjects, allProjects, parsedTransaction, defaultProject
  );
  if (project) {
    logger.info(`📋 Project "${project.name}" chosen by ${reason}${keyword ? ` ("${keyword}")` : ''}`);
  }
  return project;
}

/**
 * Категория: ключевые слова пользователя выигрывают у подсказки AI.
 * @returns {{category: string|null, reason: string, keyword?: string}}
 */
function resolveCategoryWithReason(text, ucCategories, parsedCategory) {
  for (const category of (ucCategories || [])) {
    const keyword = firstKeywordHit(text, category.keywords);
    if (keyword) {
      return { category: category.name, reason: 'keyword', keyword };
    }
  }

  const normalized = normalizeCategoryFromText(text, parsedCategory);
  if (normalized && normalized !== parsedCategory) {
    return { category: normalized, reason: 'builtin_keyword' };
  }
  return { category: normalized, reason: parsedCategory ? 'ai' : 'none' };
}

/** Обратная совместимость: прежняя подпись. */
function resolveCategory(text, ucCategories, parsedCategory) {
  const { category, reason, keyword } = resolveCategoryWithReason(text, ucCategories, parsedCategory);
  if (category) {
    logger.info(`🏷️ Category "${category}" chosen by ${reason}${keyword ? ` ("${keyword}")` : ''}`);
  }
  return category;
}

module.exports = {
  pickDefaultProject,
  normalizeParsedTransaction,
  resolveProject,
  resolveProjectWithReason,
  resolveCategory,
  resolveCategoryWithReason,
  hasRefundLikeMarker,
  hasExplicitIncomeMarker,
  keywordMatches,
  firstKeywordHit,
  parseKeywords
};
