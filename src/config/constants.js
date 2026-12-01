const DEFAULT_CATEGORIES = [
  '🍕 Еда и рестораны',
  '🚗 Транспорт', 
  '🏠 Дом и быт',
  '👕 Одежда и красота',
  '🎬 Развлечения',
  '💊 Здоровье',
  '📚 Образование',
  '💳 Финансы',
  '❓ Прочее'
];

const INCOME_CATEGORIES = [
  '💰 Зарплата',
  '💼 Фриланс',
  '🛒 Продажи', 
  '🎁 Подарки',
  '💸 Прочие доходы'
];

const SUPPORTED_CURRENCIES = ['RUB', 'USD', 'EUR', 'GBP', 'JPY', 'CNY', 'KZT', 'UAH'];

const EXPENSE_PARSING_PROMPT = `
Проанализируй сообщение пользователя о трате и извлеки информацию.

Сообщение: "{{userInput}}"

Верни ТОЛЬКО JSON в формате:
{
  "amount": число (обязательно),
  "currency": "код валюты (RUB, USD, EUR) или null",
  "description": "краткое описание траты",
  "category": "одна из категорий или null"
}

Доступные категории: Еда и рестораны, Транспорт, Дом и быт, Одежда и красота, Развлечения, Здоровье, Образование, Финансы, Прочее

Примеры:
"кофе 15€" → {"amount": 15, "currency": "EUR", "description": "кофе", "category": "Еда и рестораны"}
"такси до дома 15 евро" → {"amount": 15, "currency": "EUR", "description": "такси до дома", "category": "Транспорт"}
`;

const ANALYTICS_PROMPT = `
Ты AI-аналитик личных финансов. Пользователь спрашивает: "{{userQuestion}}"

Данные трат пользователя:
{{expenseData}}

Дай краткий, полезный ответ с конкретными цифрами. Используй эмодзи для категорий.
Если данных недостаточно, скажи об этом. Избегай длинных списков.
Фокусируйся на ключевых инсайтах и паттернах.

Пример хорошего ответа:
"🍕 На еду в августе: 1,540€ (32% от всех трат)
📈 Рост на 230€ к июлю
🥪 Больше всего: рестораны (890€), продукты (650€)"
`;

const LUMIK_UPDATE_MESSAGE = `🎉 Loomiq обновился — вести семейный бюджет стало проще!

Что нового:
1. «Реальность месяца» — сходится ли месяц: доходы, расходы и итог.
2. Опросник при старте — несколько вопросов, и бот соберёт картину.
3. Стабильный и плавающий доход разделены.
4. Счётчик долга — пополнение и общая сумма.

Бюджет удобно вести вдвоём. Создать семейный бюджет?`;

const PLANNED_PAYMENT_CATEGORIES = [
  'Жильё', 'Коммуналка', 'Связь и интернет', 'Кредиты', 'Налоги',
  'Страховки', 'Транспорт', 'Подписки', 'Другое'
];

const PLANNED_INCOME_CATEGORIES = [
  'Зарплата', 'Аренда', 'Пенсия/пособия', 'Договор', 'Другое'
];

const BOT_COMMANDS = [
  { command: 'start', description: 'Начать работу с ботом' },
  { command: 'help', description: 'Справка и список команд' },
  { command: 'projects', description: 'Проекты: выбрать, дефолтный, ключевые слова' },
  { command: 'ask', description: 'AI-аналитика: вопрос о тратах' },
  { command: 'categories', description: 'Категории и ключевые слова' },
  { command: 'team', description: 'Командные и семейные проекты' },
  { command: 'edit', description: 'Редактировать последние записи' },
  { command: 'connect', description: 'Подключить Google таблицу' },
  { command: 'sync', description: 'Синхронизация с Google Sheets' },
  { command: 'settings', description: 'Настройки' },
  { command: 'diag', description: 'Что сейчас запущено: версия, агент, модели' }
];

module.exports = {
  DEFAULT_CATEGORIES,
  INCOME_CATEGORIES,
  SUPPORTED_CURRENCIES,
  EXPENSE_PARSING_PROMPT,
  ANALYTICS_PROMPT,
  BOT_COMMANDS,
  LUMIK_UPDATE_MESSAGE,
  PLANNED_PAYMENT_CATEGORIES,
  PLANNED_INCOME_CATEGORIES
};
