const { supabase, userService } = require('./supabase');
const { familyProjectService, familyMemberStateService, plannedOccurrenceService } = require('./familyBudget');
const { generateDailyInsightText } = require('./dailyInsight');
const analyticsService = require('./analytics');
const {
  getLocalHour,
  getLocalDateString,
  currentPlanMonth,
  formatPlanMonthLabel,
  sortByUpcoming,
  formatDateRu
} = require('../utils/budgetDates');
const { monthlyReviewKeyboard, plannedOccurrenceKeyboard } = require('../bot/keyboards/familyBudget');
const { getMonthReality, formatMoney, formatWeeklyGuidesBlock } = require('./monthReality');
const logger = require('../utils/logger');

const MORNING_HOUR = 9;
const MONTHLY_PLAN_HOUR = 9;
const MONTHLY_PLAN_DAY_MAX = 7;
const PLANNED_REMINDER_HOUR = 9;
const INSIGHT_HOUR = 10;
const SUMMARY_HOUR = 11;

// Все задания привязаны к целому часу, поэтому опрашивать базу раз в минуту
// незачем: тик раз в 5 минут даёт ту же точность при 12x меньшем трафике.
const TICK_MS = Math.max(
  60 * 1000,
  parseInt(process.env.SCHEDULER_TICK_MS || '', 10) || 5 * 60 * 1000
);

// Планировщику от проекта нужны только эти поля. select('*') тянул бы всю
// строку проекта на каждой проверке.
const SCHEDULER_PROJECT_FIELDS =
  'id, owner_id, budget_currency, is_family_budget, is_active, onboarding_completed, family_established_at';

// Напоминания по плану достаточно проверять раз в час, а не на каждом тике:
// события на день генерируются один раз.
const plannedCheckMarks = new Map();

function isAdvisorLoopEnabled() {
  return process.env.ENABLE_ADVISOR_LOOP !== 'false';
}

/**
 * Контекст одного тика для одного пользователя.
 *
 * Время считается один раз, а семейный проект подгружается лениво и не более
 * одного раза за тик — раньше каждое задание дёргало его заново.
 */
function buildUserContext(user, now = new Date()) {
  const tz = user.timezone || 'Europe/Moscow';
  const localDate = getLocalDateString(now, tz);
  let familyPromise = null;

  return {
    user,
    tz,
    now,
    localDate,
    hour: getLocalHour(now, tz),
    dayOfMonth: parseInt(localDate.split('-')[2], 10),
    weekday: new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(now),
    monthKey: currentPlanMonth(now),
    family() {
      if (!familyPromise) {
        familyPromise = familyProjectService.findFamilyProjectForUser(user.id, SCHEDULER_PROJECT_FIELDS);
      }
      return familyPromise;
    },
    async readyFamily() {
      const family = await this.family();
      if (!family) return null;
      return family.onboarding_completed || family.family_established_at ? family : null;
    }
  };
}

async function runSchedulerJob(name, ctx, fn) {
  try {
    await fn();
  } catch (e) {
    logger.error('scheduler job error:', {
      job: name,
      userId: ctx.user.id,
      message: e.message
    });
  }
}

async function getUsersForScheduler() {
  const { data, error } = await supabase
    .from('users')
    .select('id, timezone, last_morning_sent_date, last_insight_sent_date, last_weekly_summary_sent_date, last_monthly_summary_sent_month, primary_currency');
  if (error) {
    logger.error('scheduler users fetch:', error);
    return [];
  }
  return data || [];
}

function shouldCheckPlannedItems(ctx) {
  const mark = `${ctx.localDate}:${ctx.hour}`;
  if (plannedCheckMarks.get(ctx.user.id) === mark) return false;
  plannedCheckMarks.set(ctx.user.id, mark);
  return true;
}

async function sendPlannedItemReminders(bot, ctx) {
  if (ctx.hour < PLANNED_REMINDER_HOUR) return;
  if (!shouldCheckPlannedItems(ctx)) return;

  const family = await ctx.readyFamily();
  if (!family) return;

  const events = await plannedOccurrenceService.listDueForUser(family.id, ctx.user.id, ctx.localDate);
  if (!events.length) return;

  const currency = family.budget_currency || ctx.user.primary_currency || 'RUB';
  for (const event of events) {
    try {
      const { item } = await plannedOccurrenceService.getEventWithItem(event.id);
      const isIncome = event.item_type === 'income';
      const title = isIncome ? '📥 Ожидаемый доход' : '📤 Обязательный платёж';
      const dateLabel = event.scheduled_date === ctx.localDate
        ? 'сегодня'
        : `запланировано на ${event.scheduled_date}`;
      await bot.sendMessage(
        ctx.user.id,
        `${title}\n\n${item.title} — ${formatMoney(item.amount, currency)}\n${dateLabel}\n\nОтметьте, если уже ${isIncome ? 'пришёл' : 'оплачен'}, или перенесите только этот раз.`,
        { reply_markup: plannedOccurrenceKeyboard(event.id, event.item_type) }
      );
      await plannedOccurrenceService.markReminderSent(event.id, ctx.user.id, ctx.localDate);
    } catch (e) {
      logger.warn('planned reminder send failed:', {
        userId: ctx.user.id,
        eventId: event.id,
        message: e.message
      });
    }
  }
}

function previousWeekBounds(now) {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  const day = date.getDay() || 7;
  const start = new Date(date);
  start.setDate(date.getDate() - day - 6);
  const end = new Date(start);
  end.setDate(start.getDate() + 6);
  return { start, end };
}

function currentWeekBounds(now) {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  const day = date.getDay() || 7;
  const start = new Date(date);
  start.setDate(date.getDate() - day + 1);
  const end = new Date(start);
  end.setDate(start.getDate() + 6);
  return { start, end };
}

function previousMonthBounds(now) {
  const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const end = new Date(now.getFullYear(), now.getMonth(), 0);
  return { start, end };
}

function dateOnly(date) {
  return date.toISOString().slice(0, 10);
}

function pickEncouragement(balance) {
  if (balance > 0) return 'Хороший запас. Можно спокойно выбрать, куда его направить: подушка, долг или цель.';
  if (balance === 0) return 'Неделя сошлась почти в ноль. Это тоже контроль, не провал.';
  return 'Есть минус, но он уже виден, а значит им можно управлять. Один аккуратный шаг дальше поможет.';
}

function buildAdvisorFocus(summary) {
  if ((summary.expenseCount || 0) === 0) {
    return 'Фокус: расходов пока нет. Запишите первые траты за день, и я начну видеть ритм.';
  }
  if (summary.profitStatus === 'positive') {
    return `Фокус: закрепить плюс. Самая большая статья расходов сейчас — ${summary.topExpenseCategory}.`;
  }
  if (summary.profitStatus === 'negative') {
    return `Фокус: остановить минус. Начните с категории "${summary.topExpenseCategory}" и одного маленького лимита на сегодня.`;
  }
  return `Фокус: держать баланс. Проверьте, не прячется ли регулярный расход в категории "${summary.topExpenseCategory}".`;
}

function hasAdvisorActivity(summary) {
  return (summary.incomeCount || 0) > 0 || (summary.expenseCount || 0) > 0;
}

async function buildAdvisorSummaryText(userId, period, title) {
  const summary = await analyticsService.getFinancialSummary(userId, period);
  if (summary.error || !hasAdvisorActivity(summary)) return null;

  return (
    `${title}\n\n` +
    `Доходы: ${summary.totalIncome}\n` +
    `Расходы: ${summary.totalExpenses}\n` +
    `Итог: ${summary.profit}\n\n` +
    `Главный расход: ${summary.expenseCount ? summary.topExpenseCategory : 'пока нет'}\n` +
    `Главный доход: ${summary.incomeCount ? summary.topIncomeCategory : 'пока нет'}\n\n` +
    buildAdvisorFocus(summary)
  );
}

async function getActualTotals(project, bounds) {
  const [expensesRes, incomesRes] = await Promise.all([
    supabase
      .from('expenses')
      .select('amount, transfer_id')
      .eq('project_id', project.id)
      .gte('expense_date', dateOnly(bounds.start))
      .lte('expense_date', dateOnly(bounds.end)),
    supabase
      .from('incomes')
      .select('amount, transfer_id')
      .eq('project_id', project.id)
      .gte('income_date', dateOnly(bounds.start))
      .lte('income_date', dateOnly(bounds.end))
  ]);

  if (expensesRes.error) throw expensesRes.error;
  if (incomesRes.error) throw incomesRes.error;

  const expenses = (expensesRes.data || []).filter((row) => !row.transfer_id);
  const incomes = (incomesRes.data || []).filter((row) => !row.transfer_id);
  const totalExpenses = expenses.reduce((sum, row) => sum + Math.abs(parseFloat(row.amount || 0)), 0);
  const totalIncome = incomes.reduce((sum, row) => sum + parseFloat(row.amount || 0), 0);
  return { totalIncome, totalExpenses, balance: totalIncome - totalExpenses };
}

function formatBounds(bounds) {
  return `${formatDateRu(bounds.start)}-${formatDateRu(bounds.end)}`;
}

function itemsThisWeek(items, now, weekBounds) {
  return sortByUpcoming(items, now, 50)
    .filter((item) => item.nextDate >= weekBounds.start && item.nextDate <= weekBounds.end);
}

function formatPlanItems(items, currency) {
  if (!items.length) return '• ничего по плану';
  return items
    .map((item) => `• ${item.title} — ${formatMoney(item.amount, currency)}, ${formatDateRu(item.nextDate)}`)
    .join('\n');
}

async function buildWeeklySummary(project, now) {
  const currency = project.budget_currency || 'RUB';
  const previousBounds = previousWeekBounds(now);
  const weekBounds = currentWeekBounds(now);
  const [actual, reality] = await Promise.all([
    getActualTotals(project, previousBounds),
    getMonthReality(project, now)
  ]);

  const plannedIncomeThisWeek = itemsThisWeek(reality.incomes, now, weekBounds);
  const plannedPaymentsThisWeek = itemsThisWeek(reality.payments, now, weekBounds);

  const planBalance = reality.totalWithFloating;
  const planLine = planBalance >= 0
    ? `По месячному плану после обязательных платежей остаётся ${formatMoney(planBalance, currency)}.`
    : `По месячному плану пока не хватает ${formatMoney(Math.abs(planBalance), currency)}.`;
  const weeklyGuidesBlock = formatWeeklyGuidesBlock(reality.weeklyGuides);

  return (
    `📊 *Старт недели*\n\n` +
    `*Факт прошлой недели (${formatBounds(previousBounds)}):*\n` +
    `📥 Доходы: *${formatMoney(actual.totalIncome, currency)}*\n` +
    `📤 Расходы: *${formatMoney(actual.totalExpenses, currency)}*\n` +
    `${actual.balance >= 0 ? '✅' : '⚠️'} Итог: *${formatMoney(actual.balance, currency)}*\n\n` +
    `*На этой неделе по плану (${formatBounds(weekBounds)}):*\n` +
    `📥 Доходы:\n${formatPlanItems(plannedIncomeThisWeek, currency)}\n\n` +
    `📤 Обязательные платежи:\n${formatPlanItems(plannedPaymentsThisWeek, currency)}\n\n` +
    `${weeklyGuidesBlock ? `${weeklyGuidesBlock}\n\n` : ''}` +
    `${planLine}\n` +
    `Спокойная неделя начинается с видимой картины. Дальше просто отмечаем, что пришло и что оплачено.`
  );
}

async function buildPeriodSummary(project, bounds, label) {
  const currency = project.budget_currency || 'RUB';
  const [actual, reality] = await Promise.all([
    getActualTotals(project, bounds),
    getMonthReality(project)
  ]);

  return (
    `📊 *${label}*\n\n` +
    `📥 Доходы: *${formatMoney(actual.totalIncome, currency)}*\n` +
    `📤 Расходы: *${formatMoney(actual.totalExpenses, currency)}*\n` +
    `${actual.balance >= 0 ? '✅' : '⚠️'} Итог: *${formatMoney(actual.balance, currency)}*\n\n` +
    `План месяца: ожидаемые доходы ${formatMoney(reality.plannedIncome, currency)}, уже пришло ${formatMoney(reality.actualIncomeTotal, currency)}, обязательные платежи ${formatMoney(reality.plannedExpenses, currency)}.\n\n` +
    pickEncouragement(actual.balance)
  );
}

async function sendWeeklySummary(bot, ctx) {
  if (ctx.hour !== SUMMARY_HOUR) return;
  if (ctx.weekday !== 'Mon') return;
  if (ctx.user.last_weekly_summary_sent_date === ctx.localDate) return;

  const family = await ctx.readyFamily();
  if (!family) return;

  const text = await buildWeeklySummary(family, ctx.now);
  await bot.sendMessage(ctx.user.id, text, {
    parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: [[{ text: '📊 Реальность месяца', callback_data: 'fb:reality' }]] }
  });
  await userService.update(ctx.user.id, { last_weekly_summary_sent_date: ctx.localDate });
  ctx.user.last_weekly_summary_sent_date = ctx.localDate;
}

async function sendMonthlySummary(bot, ctx) {
  if (ctx.dayOfMonth !== 1) return;
  if (ctx.hour !== SUMMARY_HOUR) return;
  if (ctx.user.last_monthly_summary_sent_month === ctx.monthKey) return;

  const family = await ctx.readyFamily();
  if (!family) return;

  const text = await buildPeriodSummary(family, previousMonthBounds(ctx.now), 'Сводка за прошлый месяц');
  await bot.sendMessage(ctx.user.id, text, {
    parse_mode: 'Markdown',
    reply_markup: monthlyReviewKeyboard()
  });
  await userService.update(ctx.user.id, { last_monthly_summary_sent_month: ctx.monthKey });
  ctx.user.last_monthly_summary_sent_month = ctx.monthKey;
}

async function sendMorningGreeting(bot, ctx) {
  if (ctx.hour !== MORNING_HOUR) return;
  if (ctx.user.last_morning_sent_date === ctx.localDate) return;

  const family = await ctx.readyFamily();
  if (!family) return;

  if (ctx.dayOfMonth <= MONTHLY_PLAN_DAY_MAX) {
    const state = await familyMemberStateService.get(family.id, ctx.user.id);
    if (state?.last_monthly_prompt_month === ctx.monthKey) return;
  }

  await bot.sendMessage(
    ctx.user.id,
    'Доброе утро! ☀️ Новый день — посмотрим, как дела с деньгами?',
    {
      reply_markup: {
        inline_keyboard: [[{ text: '📊 Реальность месяца', callback_data: 'fb:reality' }]]
      }
    }
  );
  await userService.update(ctx.user.id, { last_morning_sent_date: ctx.localDate });
  ctx.user.last_morning_sent_date = ctx.localDate;
}

async function sendMonthlyPlanPrompt(bot, ctx) {
  if (ctx.dayOfMonth > MONTHLY_PLAN_DAY_MAX) return;
  if (ctx.hour !== MONTHLY_PLAN_HOUR) return;

  const family = await ctx.readyFamily();
  if (!family) return;

  const should = await familyMemberStateService.shouldSendMonthlyPrompt(family.id, ctx.user.id);
  if (!should) return;

  const monthLabel = formatPlanMonthLabel(ctx.monthKey);

  await familyMemberStateService.markMonthlyPromptSent(family.id, ctx.user.id);
  await bot.sendMessage(
    ctx.user.id,
    `📅 *Начало месяца — ${monthLabel}*\n\n` +
      `Простройте план на месяц вместе с партнёром: платежи, доходы, долги.\n\n` +
      `Нажмите кнопку ниже — пройдёте опросник или отредактируете текущие списки. ` +
      `Когда закончите, партнёр увидит ваши цифры.`,
    { parse_mode: 'Markdown', reply_markup: monthlyReviewKeyboard() }
  );
}

async function sendDailyInsight(bot, ctx) {
  if (process.env.ENABLE_DAILY_INSIGHT === 'false') return;
  if (ctx.hour !== INSIGHT_HOUR) return;
  if (ctx.user.last_insight_sent_date === ctx.localDate) return;

  const family = await ctx.family();
  if (!family || !family.onboarding_completed) return;

  const text = await generateDailyInsightText(family);
  if (!text) return;

  await bot.sendMessage(ctx.user.id, `💡 ${text}`, {
    reply_markup: {
      inline_keyboard: [[{ text: '📊 Реальность месяца', callback_data: 'fb:reality' }]]
    }
  });
  await userService.update(ctx.user.id, { last_insight_sent_date: ctx.localDate });
  ctx.user.last_insight_sent_date = ctx.localDate;
}

async function sendAdvisorDaily(bot, ctx) {
  if (!isAdvisorLoopEnabled()) return;
  if (ctx.hour !== INSIGHT_HOUR) return;
  if (ctx.user.last_insight_sent_date === ctx.localDate) return;
  if (await ctx.readyFamily()) return;

  const text = await buildAdvisorSummaryText(ctx.user.id, 'this_month', '💡 Финансовый чек-ин');
  if (!text) return;

  await bot.sendMessage(ctx.user.id, text);
  await userService.update(ctx.user.id, { last_insight_sent_date: ctx.localDate });
  ctx.user.last_insight_sent_date = ctx.localDate;
}

async function sendAdvisorWeekly(bot, ctx) {
  if (!isAdvisorLoopEnabled()) return;
  if (ctx.hour !== SUMMARY_HOUR) return;
  if (ctx.weekday !== 'Mon') return;
  if (ctx.user.last_weekly_summary_sent_date === ctx.localDate) return;
  if (await ctx.readyFamily()) return;

  const text = await buildAdvisorSummaryText(ctx.user.id, 'last_week', '📊 Итоги прошлой недели');
  if (!text) return;

  await bot.sendMessage(ctx.user.id, text);
  await userService.update(ctx.user.id, { last_weekly_summary_sent_date: ctx.localDate });
  ctx.user.last_weekly_summary_sent_date = ctx.localDate;
}

async function sendAdvisorMonthly(bot, ctx) {
  if (!isAdvisorLoopEnabled()) return;
  if (ctx.dayOfMonth !== 1) return;
  if (ctx.hour !== SUMMARY_HOUR) return;
  if (ctx.user.last_monthly_summary_sent_month === ctx.monthKey) return;
  if (await ctx.readyFamily()) return;

  const text = await buildAdvisorSummaryText(ctx.user.id, 'last_month', '📊 Итоги прошлого месяца');
  if (!text) return;

  await bot.sendMessage(ctx.user.id, text);
  await userService.update(ctx.user.id, { last_monthly_summary_sent_month: ctx.monthKey });
  ctx.user.last_monthly_summary_sent_month = ctx.monthKey;
}

async function runTick(bot) {
  const users = await getUsersForScheduler();
  const now = new Date();
  for (const user of users) {
    const ctx = buildUserContext(user, now);
    await runSchedulerJob('monthly_plan_prompt', ctx, () => sendMonthlyPlanPrompt(bot, ctx));
    await runSchedulerJob('planned_item_reminders', ctx, () => sendPlannedItemReminders(bot, ctx));
    await runSchedulerJob('morning_greeting', ctx, () => sendMorningGreeting(bot, ctx));
    await runSchedulerJob('daily_insight', ctx, () => sendDailyInsight(bot, ctx));
    await runSchedulerJob('advisor_daily', ctx, () => sendAdvisorDaily(bot, ctx));
    await runSchedulerJob('weekly_summary', ctx, () => sendWeeklySummary(bot, ctx));
    await runSchedulerJob('advisor_weekly', ctx, () => sendAdvisorWeekly(bot, ctx));
    await runSchedulerJob('monthly_summary', ctx, () => sendMonthlySummary(bot, ctx));
    await runSchedulerJob('advisor_monthly', ctx, () => sendAdvisorMonthly(bot, ctx));
  }
}

function startScheduler(bot) {
  logger.info(
    `Family budget scheduler started (tick ${Math.round(TICK_MS / 1000)}s; monthly plan/reminders 09:00, insight 10:00, summaries 11:00 local)`
  );
  setInterval(async () => {
    try {
      await runTick(bot);
    } catch (e) {
      logger.error('scheduler tick error:', e);
    }
  }, TICK_MS);
}

module.exports = {
  startScheduler,
  buildUserContext,
  sendMorningGreeting,
  sendMonthlyPlanPrompt,
  sendDailyInsight,
  sendAdvisorDaily,
  sendAdvisorWeekly,
  sendAdvisorMonthly,
  sendPlannedItemReminders,
  sendWeeklySummary,
  sendMonthlySummary
};
