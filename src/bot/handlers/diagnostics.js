/**
 * /diag — состояние запущенного бота одной командой.
 *
 * Нужна, чтобы отвечать на вопрос «а задеплоилось ли вообще» из чата, а не из
 * логов хоста: видно версию кода, включён ли агент, какая модель и живы ли
 * таблицы обучения. Ничего не меняет и никогда не падает.
 */

const logger = require('../../utils/logger');
const { getBot } = require('../../utils/bot');
const { isAgentEnabled } = require('../../agent');
const learningService = require('../../services/learning');
const openaiService = require('../../services/openai');
const { formatDateHuman } = require('../../utils/dateHint');

/** Хостинги кладут хеш коммита в разные переменные. */
function deployedCommit() {
  const sha = process.env.RAILWAY_GIT_COMMIT_SHA
    || process.env.RENDER_GIT_COMMIT
    || process.env.SOURCE_VERSION
    || process.env.VERCEL_GIT_COMMIT_SHA
    || process.env.GIT_COMMIT
    || process.env.HEROKU_SLUG_COMMIT
    || null;
  return sha ? String(sha).slice(0, 7) : null;
}

function moduleAvailable(name) {
  try {
    require.resolve(name);
    return true;
  } catch (error) {
    return false;
  }
}

function humanUptime(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return days + ' дн ' + hours + ' ч';
  if (hours > 0) return hours + ' ч ' + minutes + ' мин';
  return minutes + ' мин';
}

async function handleDiag(msg) {
  const bot = getBot();
  const chatId = msg.chat.id;

  try {
    const commit = deployedCommit();
    const agentOn = isAgentEnabled();
    const models = openaiService.MODELS || {};
    const startedAt = new Date(Date.now() - process.uptime() * 1000);
    const today = new Date().toISOString().slice(0, 10);

    const lines = [
      '🔍 Состояние бота',
      '',
      '📦 Версия кода: ' + (commit || 'хост не сообщает'),
      '⏱ Запущен: ' + startedAt.toLocaleString('ru-RU') + ' (работает ' + humanUptime(process.uptime()) + ')',
      '📅 Сегодня по часам сервера: ' + formatDateHuman(today),
      '',
      '🤖 Агент записи: ' + (agentOn ? '✅ включён' : '❌ выключен'),
      '🧠 Модель разбора: ' + (models.parse || 'не задана'),
      '📊 Модель аналитики: ' + (models.analytics || 'не задана')
    ];

    if (!agentOn) {
      lines.push('   Чтобы включить: переменная USE_AGENT_PARSER=true и перезапуск.');
    }

    lines.push('');
    // isEnabled() отражает флаг, а не живую проверку: сервис отключает себя сам
    // при первом обращении, если таблиц нет. Поэтому формулировка осторожная.
    lines.push('📝 Обучение на правках: ' + (learningService.isEnabled()
      ? '✅ включено'
      : '❌ отключено: ' + (learningService.disabledReason() || 'причина неизвестна')));

    const excel = moduleAvailable('exceljs');
    const pdf = moduleAvailable('pdf-parse');
    lines.push('📄 Загрузка файлов: CSV ✅, Excel ' + (excel ? '✅' : '❌')
      + ', PDF ' + (pdf ? '✅' : '❌'));

    if (!excel || !pdf) {
      lines.push('   Не хватает библиотек — нужен деплой с npm install.');
    }

    await bot.sendMessage(chatId, lines.join('\n'));
  } catch (error) {
    logger.error('Diag command error:', error);
    await bot.sendMessage(chatId, '❌ Не смогла собрать состояние: ' + error.message);
  }
}

module.exports = {
  handleDiag,
  deployedCommit
};
