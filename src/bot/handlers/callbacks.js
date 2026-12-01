const { userService, projectService, projectSheetService, projectMemberService, expenseService, customCategoryService, incomeService, transactionService, supabase } = require('../../services/supabase');
const googleSheetsService = require('../../services/googleSheets');
const analyticsService = require('../../services/analytics');
// Import temp storage from messages handler
const messagesHandler = require('./messages');
// Access temp storage
const { tempExpenses, tempIncomes } = messagesHandler;
const {
  getCategorySelectionKeyboard,
  getIncomeCategorySelectionKeyboard,
  getIncomeProjectSelectionKeyboard,
  getIncomeConfirmationKeyboard,
  getAmountSelectionKeyboard,
  getExpenseConfirmationKeyboard,
  getProjectSelectionKeyboardForExpense,
  getProjectSelectionForTransactionKeyboard,
  getExportFormatKeyboard,
  getExportPeriodKeyboard,
  getSettingsKeyboard,
  getCurrencySelectionKeyboard,
  getTransactionEditKeyboard,
  getRecentTransactionsKeyboard
} = require('../keyboards/inline');
const { getBot } = require('../../utils/bot');
const { stateManager, STATE_TYPES } = require('../../utils/stateManager');
const {
  CSV_MIME_TYPE,
  XLSX_MIME_TYPE,
  buildTransactionRows,
  generateCsvBuffer,
  generateXlsxBuffer
} = require('../../utils/export');
const logger = require('../../utils/logger');
const learningService = require('../../services/learning');
const { handleFamilyCallback } = require('./familyBudget');
const { notifyPartners, partnerLabel, weeklyCategoryGuideService } = require('../../services/familyBudget');
const { formatWeeklyGuidesBlock } = require('../../services/monthReality');
const { handleTransferCallback } = require('./transfer');
const { handleProjectsSummaryCallback } = require('./projectsSummary');

function stripCategoryEmoji(category) {
  const parts = String(category || '').trim().split(/\s+/);
  return parts.length > 1 ? parts.slice(1).join(' ') : String(category || '').trim();
}

async function userCanEditTransaction(transaction, user) {
  if (!transaction || !user?.id) return false;
  if (transaction.user_id === user.id) return true;
  if (!transaction.project_id) return false;
  try {
    const access = await projectService.hasAccess(transaction.project_id, user.id);
    return !!access.access;
  } catch (error) {
    logger.warn('Could not verify transaction project access:', error.message);
    return false;
  }
}

async function updateTransactionAndSheet(transactionType, transactionId, updates) {
  const service = transactionType === 'expense' ? expenseService : incomeService;
  const updated = await service.update(transactionId, updates);
  try {
    if (updated?.project_id) {
      await googleSheetsService.updateTransactionInSheet(updated, updated.project_id, transactionType);
    }
  } catch (sheetsError) {
    logger.warn('Failed to update transaction in Google Sheets:', sheetsError.message);
  }
  return updated;
}

async function findTransactionByType(transactionType, transactionId) {
  if (transactionType === 'expense') return expenseService.findById(transactionId);
  if (transactionType === 'income') return incomeService.findById(transactionId);
  throw new Error('Invalid transaction type');
}

async function handleCallback(callbackQuery) {
  // Inter-project transfer wizard handles its own fb_xfer:* callbacks.
  if (callbackQuery.data && callbackQuery.data.startsWith('fb_xfer:')) {
    try { await handleTransferCallback(callbackQuery); } catch (e) { logger.error('transfer cb error:', e); }
    return;
  }
  // Per-project summary period switcher.
  if (callbackQuery.data && callbackQuery.data.startsWith('psum:')) {
    try { await handleProjectsSummaryCallback(callbackQuery); } catch (e) { logger.error('psum cb error:', e); }
    return;
  }
  const chatId = callbackQuery.message.chat.id;
  const messageId = callbackQuery.message.message_id;
  const data = callbackQuery.data;
  const user = callbackQuery.user; // Should be set by withUserCallback middleware
  const bot = getBot();

  // Debug logging
  logger.info(`🔘 Callback received: ${data} from user ${user?.id}`);
  logger.info(`🔘 DEBUG: Starting callback processing for: ${data}`);

  if (data.startsWith('fb:')) {
    try {
      await handleFamilyCallback(callbackQuery);
    } catch (error) {
      logger.error('Family budget callback handling error:', error);
      try {
        await bot.answerCallbackQuery(callbackQuery.id, {
          text: 'Не удалось выполнить действие. Попробуйте ещё раз.',
          show_alert: false
        });
      } catch (_) {}
      await bot.sendMessage(chatId, '❌ Не удалось выполнить действие. Попробуйте ещё раз.');
    }
    return;
  }

  // Debug user data
  if (!user || !user.id) {
    logger.error('User data missing in callback:', { 
      hasUser: !!callbackQuery.user, 
      hasFrom: !!callbackQuery.from,
      fromId: callbackQuery.from?.id 
    });
    await bot.answerCallbackQuery(callbackQuery.id, { 
      text: '❌ Ошибка данных пользователя', 
      show_alert: true 
    });
    return;
  }

  try {
    await bot.answerCallbackQuery(callbackQuery.id);

    // Route callback to appropriate handler
    if (data.startsWith('analytics_project:')) {
      await handleAnalyticsProject(chatId, messageId, data, user);
    } else if (data.startsWith('set_currency_')) {
      await handleSetCurrency(chatId, messageId, data, callbackQuery.user);
    } else if (data.startsWith('change_currency_')) {
      await handleChangeCurrency(chatId, messageId, data, callbackQuery.user);
    } else if (data === 'back_to_settings') {
      await handleBackToSettings(chatId, messageId, callbackQuery.user);
    } else if (data.startsWith('save_expense:')) {
      await handleSaveExpense(chatId, messageId, data, user);
    } else if (data.startsWith('edit_category:') && data.split(':').length === 3) {
      await handleEditTransactionCategory(chatId, messageId, data, user);
    } else if (data.startsWith('edit_category:')) {
      await handleEditCategory(chatId, messageId, data, user);
    } else if (data.startsWith('edit_currency:')) {
      await handleEditCurrency(chatId, messageId, data, user);
    } else if (data.startsWith('edit_income_currency:')) {
      await handleEditIncomeCurrency(chatId, messageId, data, user);
    } else if (data.startsWith('set_currency:')) {
      await handleSetTransactionCurrency(chatId, messageId, data, user);
    } else if (data.startsWith('edit_transaction:')) {
      await handleEditTransaction(chatId, messageId, data, user);
    } else if (data === 'cancel_edit') {
      await handleCancelEdit(chatId, messageId, user);
    } else if (data.startsWith('edit_amount:') && data.split(':').length === 2) {
      await handleEditAmount(chatId, messageId, data, user);
    } else if (data.startsWith('edit_amount:') && data.split(':').length === 3) {
      await handleEditTransactionAmount(chatId, messageId, data, user);
    } else if (data.startsWith('edit_description:') && data.split(':').length === 2) {
      await handleEditDescription(chatId, messageId, data, user);
    } else if (data.startsWith('edit_description:') && data.split(':').length === 3) {
      await handleEditTransactionDescription(chatId, messageId, data, user);
    } else if (data.startsWith('edit_category:') && data.split(':').length === 3) {
      await handleEditTransactionCategory(chatId, messageId, data, user);
    } else if (data.startsWith('edit_project:') && data.split(':').length === 3) {
      await handleEditTransactionProject(chatId, messageId, data, user);
    } else if (data.startsWith('import_')) {
      await require('./documents').handleImportCallback(chatId, messageId, data, user);
    } else if (data.startsWith('edit_date:')) {
      await handleEditTransactionDate(chatId, messageId, data, user);
    } else if (data.startsWith('fix_transaction:')) {
      await handleFixTransaction(chatId, messageId, data, user);
    } else if (data.startsWith('delete_transaction:')) {
      await handleDeleteTransaction(chatId, messageId, data, user);
    } else if (data.startsWith('confirm_delete:')) {
      await handleConfirmDelete(chatId, messageId, data, user);
    } else if (data.startsWith('edit_project:')) {
      logger.info(`🔧 FIRST handleEditProject called for transaction editing: ${data}`);
      await handleEditProject(chatId, messageId, data, user);
    } else if (data.startsWith('set_project:')) {
      await handleSetProject(chatId, messageId, data, user);
    } else if (data.startsWith('set_category:')) {
      await handleSetCategory(chatId, messageId, data, user);
    } else if (data.startsWith('set_income_category:')) {
      await handleSetIncomeCategory(chatId, messageId, data, user);
    } else if (data.startsWith('set_income_project:')) {
      await handleSetIncomeProject(chatId, messageId, data, user);
    } else if (data.startsWith('back_to_income_confirmation:')) {
      await handleBackToIncomeConfirmation(chatId, messageId, data, user);
    } else if (data.startsWith('save_income:')) {
      await handleSaveIncome(chatId, messageId, data, user);
    } else if (data.startsWith('edit_income_category:')) {
      await handleEditIncomeCategory(chatId, messageId, data, user);
    } else if (data.startsWith('edit_income_amount:')) {
      await handleEditIncomeAmount(chatId, messageId, data, user);
    } else if (data.startsWith('edit_income_description:')) {
      await handleEditIncomeDescription(chatId, messageId, data, user);
    } else if (data.startsWith('edit_income_project:')) {
      await handleEditIncomeProject(chatId, messageId, data, user);
    } else if (data.startsWith('cancel_income:')) {
      await handleCancelIncome(chatId, messageId, data);
    } else if (data.startsWith('cancel_expense:')) {
      await handleCancelExpense(chatId, messageId, data);
    } else if (data.startsWith('back_to_confirmation:')) {
      await handleBackToConfirmation(chatId, messageId, data, user);
    } else if (data === 'create_project_existing_sheet') {
      logger.info(`🔘 DEBUG: About to enter create_project_existing_sheet block`);
      logger.info(`🔘 MATCH: create_project_existing_sheet - about to execute`);
      logger.info(`🔘 User ${user.id} clicked: create_project_existing_sheet`);
      logger.info(`🔘 About to call handleCreateProjectWithExistingSheet with chatId=${chatId}, messageId=${messageId}`);
      try {
        await handleCreateProjectWithExistingSheet(chatId, messageId, user);
        logger.info(`🔘 handleCreateProjectWithExistingSheet completed successfully`);
      } catch (error) {
        logger.error(`🔘 Error in handleCreateProjectWithExistingSheet:`, error);
        logger.error(`🔘 Error stack:`, error.stack);
      }
    } else if (data === 'create_project_new_sheet') {
      logger.info(`🔘 MATCH: create_project_new_sheet - about to execute`);
      logger.info(`🔘 User ${user.id} clicked: create_project_new_sheet`);
      logger.info(`🔘 About to call handleCreateProjectWithNewSheet`);
      try {
        await handleCreateProjectWithNewSheet(chatId, messageId, user);
        logger.info(`🔘 handleCreateProjectWithNewSheet completed`);
      } catch (error) {
        logger.error(`🔘 Error in handleCreateProjectWithNewSheet:`, error);
      }
    } else if (data === 'cancel_project_creation') {
      logger.info(`🔘 User ${user.id} clicked: cancel_project_creation`);
      await handleCancelProjectCreation(chatId, messageId, user);
    } else if (data.startsWith('custom_category:')) {
      await handleCustomCategory(chatId, messageId, data, user);
    } else if (data.startsWith('custom_amount:')) {
      await handleCustomAmount(chatId, messageId, data, user);
    } else if (data === 'add_custom_category') {
      await handleAddCustomCategory(chatId, messageId, user);
    } else if (data === 'manage_categories') {
      await handleManageCategories(chatId, messageId, user);
    } else if (data.startsWith('edit_custom_category:')) {
      await handleEditCustomCategory(chatId, messageId, data, user);
    } else if (data.startsWith('delete_category:')) {
      await handleDeleteCategory(chatId, messageId, data, user);
    } else if (data.startsWith('confirm_delete_category:')) {
      await handleConfirmDeleteCategory(chatId, messageId, data, user);
    } else if (data.startsWith('edit_cat_name:')) {
      await handleEditCategoryName(chatId, messageId, data, user);
    } else if (data.startsWith('edit_cat_emoji:')) {
      await handleEditCategoryEmoji(chatId, messageId, data, user);
    } else if (data.startsWith('edit_cat_keywords:')) {
      await handleEditCategoryKeywords(chatId, messageId, data, user);
    } else if (data.startsWith('remove_emoji:')) {
      await handleRemoveEmoji(chatId, messageId, data, user);
    } else if (data === 'skip_emoji') {
      await handleSkipEmoji(chatId, messageId, user);
    } else if (data === 'categories') {
      await handleCategoriesCallback(chatId, messageId, user);
    } else if (data.startsWith('proj_sel:')) {
      await handleProjectSelectionForTransaction(callbackQuery, data);
    } else if (data.startsWith('tx_project:')) {
      await handleProjectSelectionForSavedTransaction(chatId, messageId, data, user);
    } else if (data.startsWith('cancel_trans:')) {
      await handleCancelTransaction(chatId, messageId, data);
    } else if (data.startsWith('export_format:')) {
      await handleExportFormat(chatId, messageId, data, user);
    } else if (data.startsWith('export_period:')) {
      await handleExportPeriod(chatId, messageId, data, user);
    } else if (data === 'confirm_clear_data') {
      await handleConfirmClearData(chatId, messageId, user);
    } else if (data.startsWith('set_default_project:')) {
      await handleSetDefaultProject(chatId, messageId, data, user);
    } else if (data.startsWith('project_info:')) {
      await handleProjectInfo(chatId, messageId, data, user);
    } else if (data.startsWith('export_project:')) {
      await handleExportProject(chatId, messageId, data, user);
    } else if (data.startsWith('project_transactions:')) {
      await handleProjectTransactions(chatId, messageId, data, user);
    } else if (data.startsWith('edit_project_transactions:')) {
      await handleEditProjectTransactions(chatId, messageId, data, user);
    } else if (data.startsWith('project_settings:')) {
      await handleProjectSettings(chatId, messageId, data, user);
    } else if (data.startsWith('export_format:')) {
      await handleExportFormat(chatId, messageId, data, user);
    } else if (data === 'cancel_clear_data') {
      await handleCancelClearData(chatId, messageId, user);
    } else if (data.startsWith('sync_project:')) {
      await handleSyncProject(chatId, messageId, data, user);
    } else if (data.startsWith('gs:')) {
      await handleGoogleSheetsSettings(chatId, messageId, data, user);
    } else if (data.startsWith('gsc:')) {
      await handleSelectProjectForConnect(chatId, messageId, data.replace('gsc:', 'select_project_for_connect:'), user);
    } else if (data.startsWith('gss:')) {
      await handleShareSheetWithMembers(chatId, messageId, data, user);
    } else if (data.startsWith('gsr:')) {
      await handleRepairGoogleSheet(chatId, messageId, data, user);
    } else if (data.startsWith('gsd:')) {
      await handleDisconnectGoogleSheet(chatId, messageId, data, user);
    } else if (data.startsWith('sme:')) {
      await handleSetMemberGoogleEmail(chatId, messageId, data, user);
    } else if (data === 'cancel_sync') {
      await handleCancelSync(chatId, messageId);
    } else if (data.startsWith('connect_sheet_to_project:')) {
      await handleSelectProjectForConnect(chatId, messageId, data, user);
    } else if (data === 'cancel_connect_sheet') {
      await handleCancelConnectSheet(chatId, messageId);
    } else if (data.startsWith('select_project_for_connect:')) {
      await handleSelectProjectForConnect(chatId, messageId, data, user);
    } else if (data === 'cancel_connect') {
      await handleCancelConnect(chatId, messageId);
    } else if (data.startsWith('sync_sheets_yes:')) {
      const projectId = data.split(':')[1];
      const { handleSheetsSyncChoice } = require('./messages');
      await handleSheetsSyncChoice(chatId, messageId, projectId, user.id, true);
    } else if (data.startsWith('sync_sheets_skip:')) {
      const projectId = data.split(':')[1];
      const { handleSheetsSyncChoice } = require('./messages');
      await handleSheetsSyncChoice(chatId, messageId, projectId, user.id, false);
    } else if (data === 'noop') {
      // Pagination placeholder - answer callback query to remove loading state
      await bot.answerCallbackQuery(callbackQuery.id, { text: '' });
      return;
    } else if (data.startsWith('create_project')) {
      await handleCreateProject(chatId, user);
    } else if (data.startsWith('settings:')) {
      await handleSettingsAction(chatId, messageId, data, user);
    } else if (data.startsWith('switch_project:')) {
      await handleSwitchProject(chatId, messageId, data, user);
    } else if (data.startsWith('delete_project:')) {
      await handleDeleteProject(chatId, messageId, data, user);
    } else if (data.startsWith('manage_project:')) {
      logger.info(`🔧 SECOND handleManageProject called for project management: ${data}`);
      await handleManageProject(chatId, messageId, data, user);
    } else if (data.startsWith('edit_project_name:')) {
      await handleEditProjectName(chatId, messageId, data, user);
    } else if (data.startsWith('edit_project_keywords:')) {
      await handleEditProjectKeywords(chatId, messageId, data, user);
    } else if (data.startsWith('confirm_delete_project:')) {
      await handleConfirmDeleteProject(chatId, messageId, data, user);
    } else if (data === 'back_to_projects') {
      await handleBackToProjects(chatId, messageId, user);
    } else if (data.startsWith('manage_team:')) {
      await handleManageTeam(chatId, messageId, data, user);
    } else if (data === 'make_collaborative') {
      await handleMakeCollaborative(chatId, messageId, user);
    } else if (data === 'invite_member') {
      await handleInviteMember(chatId, messageId, user);
    } else if (data === 'manage_members') {
      await handleManageMembers(chatId, messageId, user);
    } else if (data.startsWith('make_collab:')) {
      await handleMakeProjectCollaborative(chatId, messageId, data, user);
    } else if (data.startsWith('invite_to:')) {
      await handleInviteToProject(chatId, messageId, data, user);
    } else if (data.startsWith('generate_invite:')) {
      await handleGenerateInvite(chatId, messageId, data, user);
    } else if (data.startsWith('show_members:')) {
      await handleShowMembers(chatId, messageId, data, user);
    } else if (data.startsWith('kick_member:')) {
      await handleKickMember(chatId, messageId, data, user);
    } else if (data === 'back_to_team') {
      await handleBackToTeam(chatId, messageId, user);
    } else if (data.startsWith('edit_transaction:')) {
      await handleEditTransaction(chatId, messageId, data, user);
    } else if (data.startsWith('edit_amount:') && data.split(':').length === 2) {
      await handleEditAmount(chatId, messageId, data, user);
    } else if (data.startsWith('edit_amount:') && data.split(':').length === 3) {
      await handleEditTransactionAmount(chatId, messageId, data, user);
    } else if (data.startsWith('edit_description:') && data.split(':').length === 2) {
      await handleEditDescription(chatId, messageId, data, user);
    } else if (data.startsWith('edit_description:') && data.split(':').length === 3) {
      await handleEditTransactionDescription(chatId, messageId, data, user);
    } else if (data.startsWith('edit_category:')) {
      await handleEditTransactionCategory(chatId, messageId, data, user);
    } else if (data.startsWith('edit_project:')) {
      await handleEditTransactionProject(chatId, messageId, data, user);
    } else if (data.startsWith('delete_transaction:')) {
      await handleDeleteTransaction(chatId, messageId, data, user);
    } else if (data.startsWith('confirm_delete:')) {
      await handleConfirmDelete(chatId, messageId, data, user);
    } else if (data === 'cancel_edit') {
      await handleCancelEdit(chatId, messageId, user);
    } else if (data.startsWith('edit_from_analytics:')) {
      await handleEditFromAnalytics(chatId, messageId, data, user);
    } else {
      logger.warn('Unknown callback data:', data);
    }
    
    logger.info(`🔘 Callback handling completed for: ${data}`);
  } catch (error) {
    logger.error('Callback handling error:', error);
    await bot.sendMessage(chatId, '❌ Произошла ошибка. Попробуйте еще раз.');
  }
}

async function handleSaveExpense(chatId, messageId, data, user) {
  const tempId = data.split(':')[1];
  logger.info(`💾 handleSaveExpense called with data: ${data}, extracted tempId: ${tempId}`);
  logger.info(`💾 Available tempExpenses keys: ${Array.from(tempExpenses.keys()).join(', ')}`);

  const expenseData = tempExpenses.get(tempId);
  logger.info(`💾 Found expenseData: ${expenseData ? 'YES' : 'NO'}`);

  if (!expenseData) {
    logger.error(`💾 No expenseData found for tempId: ${tempId}`);
    await bot.editMessageText('❌ Данные расхода устарели. Попробуйте еще раз.', {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  try {
    // Keep the guard for older deployments that may still enforce limits.
    const canCreate = await userService.checkMonthlyRecordsLimit(user.id);
    if (!canCreate) {
      await bot.editMessageText(
        '⛔ Лимит записей исчерпан. Напишите в поддержку @loomiq_support.',
        {
          chat_id: chatId,
          message_id: messageId
        }
      );
      return;
    }

    learningService.markSaved(tempId);

    // Create a copy without project_name (which is only for display, not database storage)
    const { project_name, ...dbExpenseData } = expenseData;

    // Save expense to database
    logger.info(`💾 Saving expense to database: ${dbExpenseData.description} - ${dbExpenseData.amount} ${dbExpenseData.currency}`);
    const savedExpense = await expenseService.create(dbExpenseData);
    logger.info(`✅ Expense saved with ID: ${savedExpense.id}`);

    // Get project name for confirmation
    const project = await projectService.findById(expenseData.project_id);

    // Co-participants get notified by the service layer (notifyProjectMembers
    // in supabase.js → expenseService.create) for every is_collaborative
    // project, which includes family budgets the moment a partner joins.
    // No extra notification needed here.

    // Try to add to Google Sheets only if project has google_sheet_id
    let sheetsSuccess = false;
    if (project.google_sheet_id) {
      logger.info(`🔄 Starting Google Sheets sync for project: ${expenseData.project_id}`);
      try {
        await googleSheetsService.addExpenseToSheet(savedExpense, expenseData.project_id);
        sheetsSuccess = true;
        logger.info(`✅ Google Sheets sync successful`);
      } catch (sheetsError) {
        logger.warn('Google Sheets sync failed but expense saved:', sheetsError.message);
        logger.error('Google Sheets sync error details:', sheetsError);
      }
    }

    let weeklyGuideText = '';
    if (project?.is_family_budget) {
      try {
        const matchingGuides = await weeklyCategoryGuideService.findMatchingGuides(project.id, savedExpense.category);
        if (matchingGuides.length > 0) {
          const progress = await weeklyCategoryGuideService.getProgress(project, new Date(`${savedExpense.expense_date}T00:00:00`));
          weeklyGuideText = formatWeeklyGuidesBlock(progress, {
            guideIds: matchingGuides.map((guide) => guide.id),
            markdown: false,
            compact: true
          });
        }
      } catch (guideError) {
        logger.warn('Weekly guide progress failed:', guideError.message);
      }
    }

    const successText = `✅ Расход сохранён!

💰 ${expenseData.description}: -${expenseData.amount} ${expenseData.currency}
📂 Категория: ${expenseData.category}
📋 Проект: ${project.name}
${project.google_sheet_id ? (sheetsSuccess ? '📊 Добавлено в Google Sheets' : '📊 Синхронизация с Google Sheets: ошибка (данные сохранены)') : ''}${weeklyGuideText ? `\n\n${weeklyGuideText}` : ''}`;

    const successKeyboard = { inline_keyboard: [[{ text: '📋 Проекты', callback_data: 'back_to_projects' }]] };

    try {
      await bot.editMessageText(successText, {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: successKeyboard
      });
      logger.info('✅ Success message sent to user');
    } catch (telegramError) {
      const errDesc = telegramError.response?.body?.description || '';
      if (errDesc.includes('message is not modified')) {
        logger.info('Message not modified (Telegram API) - expense already saved');
      } else {
        logger.warn('editMessageText failed, sending new message:', errDesc || telegramError.message);
        try {
          await bot.sendMessage(chatId, successText, { reply_markup: successKeyboard });
          logger.info('✅ Fallback success message sent');
        } catch (fallbackError) {
          logger.error('Failed to send fallback message:', fallbackError);
        }
      }
    }

    // Remove temp data
    tempExpenses.delete(tempId);

    return savedExpense;

  } catch (error) {
    logger.error('Save expense error:', error);
    await bot.editMessageText('❌ Ошибка сохранения расхода. Попробуйте позже.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}


async function handleEditAmount(chatId, messageId, data, user) {
  const bot = getBot();
  const tempId = data.split(':')[1];
  const expenseData = tempExpenses.get(tempId);

  if (!expenseData) {
    await bot.editMessageText('❌ Данные расхода устарели.', {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  await bot.editMessageText('💰 Выберите сумму или введите свою:', {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: getAmountSelectionKeyboard(tempId)
  });
}

async function handleEditDescription(chatId, messageId, data, user) {
  const tempId = data.split(':')[1];
  const bot = getBot();
  
  // Set state to wait for description input
  stateManager.setState(chatId, STATE_TYPES.WAITING_EXPENSE_DESCRIPTION, { 
    tempId,
    messageId 
  });
  
  await bot.editMessageText('📝 Отправьте новое описание расхода:', {
    chat_id: chatId,
    message_id: messageId
  });
}

async function handleEditCategory(chatId, messageId, data, user) {
  const tempId = data.split(':')[1];
  const expenseData = tempExpenses.get(tempId);
  const bot = getBot();

  if (!expenseData) {
    await bot.editMessageText('❌ Данные расхода устарели.', {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  try {
    let customCategories = [];
    try {
      customCategories = await customCategoryService.findByUserId(user.id);
    } catch (error) {
      logger.error('Error loading custom categories:', error);
    }

    await bot.editMessageText('📂 Выберите категорию:', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: getCategorySelectionKeyboard(tempId, customCategories)
    });
  } catch (error) {
    logger.error('Error loading categories for expense:', error);
    await bot.editMessageText('❌ Ошибка загрузки категорий.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleEditProject(chatId, messageId, data, user) {
  const tempId = data.split(':')[1];
  logger.info(`🔧 handleEditProject called with tempId: ${tempId}`);
  logger.info(`💾 tempExpenses has keys: ${Array.from(tempExpenses.keys()).join(', ')}`);

  const expenseData = tempExpenses.get(tempId);
  logger.info(`💾 Found expenseData: ${expenseData ? 'YES' : 'NO'}`);

  const bot = getBot();

  if (!expenseData) {
    logger.info(`❌ No expenseData found for tempId: ${tempId}`);
    await bot.editMessageText('❌ Данные расхода устарели.', {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  try {
    // Get user's projects
    logger.info(`User object:`, JSON.stringify(user, null, 2));
    logger.info(`Getting projects for user: ${user.id}`);
    const projects = await projectService.findByUserId(user.id);
    logger.info(`Found ${projects?.length || 0} projects for user ${user.id}`);
    
    if (!projects || projects.length === 0) {
      await bot.editMessageText('❌ У вас нет проектов для выбора.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    await bot.editMessageText('📋 Выберите проект:', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: getProjectSelectionKeyboardForExpense(tempId, projects, expenseData.project_id)
    });
  } catch (error) {
    logger.error('Error loading projects for expense:', error);
    await bot.editMessageText('❌ Ошибка загрузки проектов.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleSetProject(chatId, messageId, data, user) {
  const parts = data.split(':');
  const tempId = parts[1];
  const projectIndex = parseInt(parts[2]);
  const expenseData = tempExpenses.get(tempId);
  const bot = getBot();

  if (!expenseData) {
    await bot.editMessageText('❌ Данные расхода устарели.', {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  try {
    // Get all user's projects to find by index
    const projects = await projectService.findByUserId(user.id);
    const project = projects[projectIndex];
    
    if (!project) {
      throw new Error('Project not found');
    }

    // Update expense data
    const previousProject = projects.find(p => p.id === expenseData.project_id);
    learningService.recordCorrection({
      userId: user.id,
      field: 'project',
      oldValue: previousProject?.name,
      newValue: project.name,
      tempId,
      transactionType: 'expense'
    });
    expenseData.project_id = project.id;
    tempExpenses.set(tempId, expenseData);

    // Show updated confirmation
    const confirmationText = `💰 Подтвердите расход:

📝 Описание: ${expenseData.description}
💵 Сумма: ${expenseData.amount} ${expenseData.currency}  
📂 Категория: ${expenseData.category}
📅 Дата: ${new Date().toLocaleDateString('ru-RU')}
📋 Проект: ${project.name}

✅ Проект обновлен!`;

    await bot.editMessageText(confirmationText, {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: getExpenseConfirmationKeyboard(tempId)
    });
  } catch (error) {
    logger.error('Error setting project for expense:', error);
    await bot.editMessageText('❌ Ошибка обновления проекта.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleSetCategory(chatId, messageId, data, user) {
  const bot = getBot();
  const parts = data.split(':');
  const tempId = parts[1];
  const categoryIndex = parseInt(parts[2]);
  const activeState = stateManager.getState(chatId);
  const expenseData = tempExpenses.get(tempId);

  if (activeState?.type === STATE_TYPES.EDITING_TRANSACTION_CATEGORY) {
    const { transactionType, transactionId } = activeState.data;
    if (transactionType === 'expense' && transactionId === tempId) {
      try {
        let customCategories = [];
        try {
          customCategories = await customCategoryService.findByUserId(user.id);
        } catch (customError) {
          logger.error('Error getting custom categories:', customError);
        }

        const { DEFAULT_CATEGORIES } = require('../../config/constants');
        const categories = [...DEFAULT_CATEGORIES, ...customCategories.map(c => `${c.emoji} ${c.name}`)];
        const selectedCategory = categories[categoryIndex];
        if (!selectedCategory) throw new Error('Invalid category index');

        const transaction = await expenseService.findById(transactionId);
        if (!(await userCanEditTransaction(transaction, user))) {
          await bot.editMessageText('❌ Транзакция не найдена или недоступна.', {
            chat_id: chatId,
            message_id: messageId
          });
          return;
        }

        const category = stripCategoryEmoji(selectedCategory);
        await updateTransactionAndSheet('expense', transactionId, { category });
        learningService.recordCorrection({
          userId: user.id,
          field: 'category',
          oldValue: transaction.category,
          newValue: category,
          stage: 'after_save',
          rawText: transaction.source_text || transaction.description,
          transactionType: 'expense',
          transactionId
        });
        stateManager.clearState(chatId);
        await bot.editMessageText(`✅ Категория расхода обновлена: ${category}`, {
          chat_id: chatId,
          message_id: messageId
        });
      } catch (error) {
        logger.error('Error updating saved expense category:', error);
        stateManager.clearState(chatId);
        await bot.editMessageText('❌ Ошибка обновления категории.', {
          chat_id: chatId,
          message_id: messageId
        });
      }
      return;
    }
  }

  if (!expenseData) {
    await bot.editMessageText('❌ Данные расхода устарели.', {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  try {
    logger.info(`Setting category for expense ${tempId}, categoryIndex: ${categoryIndex}`);

    let customCategories = [];
    try {
      customCategories = await customCategoryService.findByUserId(user.id);
      logger.info(`Found ${customCategories.length} custom categories`);
    } catch (customError) {
      logger.error('Error getting custom categories:', customError);
      customCategories = [];
    }
    
    const { DEFAULT_CATEGORIES } = require('../../config/constants');
    const categories = [...DEFAULT_CATEGORIES, ...customCategories.map(c => `${c.emoji} ${c.name}`)];
    logger.info(`Total categories: ${categories.length}, categoryIndex: ${categoryIndex}`);
    logger.info(`Available categories: ${JSON.stringify(categories)}`);
    
    const selectedCategory = categories[categoryIndex];
    
    if (!selectedCategory) {
      throw new Error('Invalid category index');
    }

    // Extract category name without emoji
    const categoryName = stripCategoryEmoji(selectedCategory);
    learningService.recordCorrection({
      userId: user.id,
      field: 'category',
      oldValue: expenseData.category,
      newValue: categoryName,
      tempId,
      transactionType: 'expense'
    });
    expenseData.category = categoryName;
    tempExpenses.set(tempId, expenseData);

    await handleBackToConfirmation(chatId, messageId, `back_to_confirmation:${tempId}`, user);
  } catch (error) {
    logger.error('Error setting category:', error);
    await bot.editMessageText('❌ Ошибка выбора категории.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}


async function handleBackToConfirmation(chatId, messageId, data, user) {
  const bot = getBot();
  const tempId = data.split(':')[1];
  const expenseData = tempExpenses.get(tempId);

  if (!expenseData) {
    await bot.editMessageText('❌ Данные расхода устарели.', {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  // Get project name
  const project = await projectService.findById(expenseData.project_id);

  const confirmationText = `💰 Подтвердите расход:

📝 Описание: ${expenseData.description}
💵 Сумма: ${expenseData.amount} ${expenseData.currency}
📂 Категория: ${expenseData.category}
📅 Дата: ${new Date().toLocaleDateString('ru-RU')}
📋 Проект: ${project.name}

Всё верно?`;

  await bot.editMessageText(confirmationText, {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: getExpenseConfirmationKeyboard(tempId)
  });
}

async function handleCancelExpense(chatId, messageId, data) {
  const tempId = data.split(':')[1];
  tempExpenses.delete(tempId);

  // Clear any active states
  stateManager.clearState(chatId);

  await bot.editMessageText('❌ Расход отменён.', {
    chat_id: chatId,
    message_id: messageId
  });
}

async function handleCreateProject(chatId, user) {
  const bot = getBot();
  
  try {
    const userProjects = await projectService.findByUserId(user.id);

    // For first project, redirect to currency selection
    if (userProjects.length === 0) {
      const { getCurrencySelectionKeyboard } = require('../keyboards/inline');

      await bot.sendMessage(chatId,
        `💱 Для создания первого проекта сначала выберите валюту:`,
        { reply_markup: getCurrencySelectionKeyboard('initial', 'onboarding') }
      );
      return;
    } else {
      const projectsWithSheets = userProjects.filter(p => p.google_sheet_id);

      if (projectsWithSheets.length > 0) {
        await bot.sendMessage(chatId,
          '📋 Создание нового проекта\n\n' +
          '📊 У вас уже есть подключенные Google таблицы. Выберите опцию:\n\n' +
          '💡 Новый лист - создаст лист в существующей таблице\n' +
          '📄 Отдельная таблица - создаст новую Google таблицу для проекта',
          {
            parse_mode: 'Markdown',
            reply_markup: {
              inline_keyboard: [
                [
                  { text: '📄 Новый лист в таблице', callback_data: 'create_project_existing_sheet' },
                  { text: '📊 Отдельная таблица', callback_data: 'create_project_new_sheet' }
                ],
                [
                  { text: '❌ Отмена', callback_data: 'cancel_project_creation' }
                ]
              ]
            }
          }
        );
      } else {
        stateManager.clearState(chatId);
        stateManager.setState(chatId, STATE_TYPES.WAITING_PROJECT_NAME_SIMPLE, {});

        await bot.sendMessage(chatId,
          '📋 Создание нового проекта\n\nОтправьте название проекта:\n\n📝 Пример: "Отпуск в Турции" или "Рабочие расходы"'
        );
      }
    }
  } catch (error) {
    logger.error('Create project error:', error);
    await bot.sendMessage(chatId, '❌ Ошибка создания проекта. Попробуйте позже.');
  }
}

// Settings handlers
async function handleSettingsAction(chatId, messageId, data, user) {
  const bot = getBot();
  const action = data.split(':')[1];
  
  try {
    switch (action) {
      case 'currency':
        const currencyKeyboard = {
          inline_keyboard: [
            [
              { text: '🇷🇺 Рубль (RUB)', callback_data: 'change_currency_RUB' },
              { text: '🇺🇸 Доллар (USD)', callback_data: 'change_currency_USD' }
            ],
            [
              { text: '🇪🇺 Евро (EUR)', callback_data: 'change_currency_EUR' },
              { text: '🇬🇧 Фунт (GBP)', callback_data: 'change_currency_GBP' }
            ],
            [
              { text: '🇰🇿 Тенге (KZT)', callback_data: 'change_currency_KZT' },
              { text: '🇺🇦 Гривна (UAH)', callback_data: 'change_currency_UAH' }
            ],
            [
              { text: '← Назад', callback_data: 'back_to_settings' }
            ]
          ]
        };
        
        await bot.editMessageText(
          `💱 Смена валюты по умолчанию\n\nТекущая валюта: ${user.primary_currency || 'USD'}\n\nВыберите новую валюту:`, 
          { chat_id: chatId, message_id: messageId, reply_markup: currencyKeyboard }
        );
        break;
        
      case 'export':
        await bot.editMessageText('📊 Экспорт данных\n\nВыберите формат экспорта:', {
          chat_id: chatId,
          message_id: messageId,
          reply_markup: getExportFormatKeyboard()
        });
        break;
        
      case 'categories':
        try {
          const categories = await customCategoryService.findByUserId(user.id);

          let message = '📂 Ваши категории:\n\n';
          if (categories.length === 0) {
            message += '❌ У вас пока нет своих категорий.\n\n💡 Создайте их при добавлении расходов через кнопку "➕ Своя категория"';
          } else {
            categories.forEach((cat, index) => {
              message += `${index + 1}. ${cat.emoji} ${cat.name}\n`;
            });
            message += `\n📊 Всего: ${categories.length}/50`;
          }

          const keyboard = [[
            { text: '➕ Создать категорию', callback_data: 'add_custom_category' }
          ]];

          if (categories.length > 0) {
            keyboard.push([
              { text: '📝 Управлять', callback_data: 'manage_categories' }
            ]);
          }

          keyboard.push([
            { text: '⬅️ Назад к настройкам', callback_data: 'settings:main' }
          ]);

          await bot.editMessageText(message, {
            chat_id: chatId,
            message_id: messageId,
            reply_markup: { inline_keyboard: keyboard }
          });
        } catch (error) {
          logger.error('Error loading categories:', error);
          await bot.editMessageText('❌ Ошибка загрузки категорий.', {
            chat_id: chatId,
            message_id: messageId,
            reply_markup: {
              inline_keyboard: [[
                { text: '⬅️ Назад к настройкам', callback_data: 'settings:main' }
              ]]
            }
          });
        }
        break;
        
      case 'main':
        await bot.editMessageText('⚙️ Настройки', {
          chat_id: chatId,
          message_id: messageId,
          reply_markup: getSettingsKeyboard()
        });
        break;
        
      case 'clear_data':
        await handleClearDataConfirmation(chatId, messageId, user);
        break;
    }
  } catch (error) {
    logger.error('Settings action error:', error);
    await bot.editMessageText('❌ Ошибка настроек.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

// Project switching
async function handleSwitchProject(chatId, messageId, data, user) {
  const bot = getBot();
  const projectId = data.split(':')[1];
  
  try {
    // Deactivate all user's projects
    const projects = await projectService.findByUserId(user.id);
    for (const project of projects) {
      if (project.is_active) {
        await projectService.update(project.id, { is_active: false });
      }
    }
    
    // Activate selected project
    const selectedProject = await projectService.update(projectId, { is_active: true });
    
    await bot.editMessageText(`✅ Переключились на проект "${selectedProject.name}"!\n\nТеперь все новые расходы будут сохраняться в этот проект.`, {
      chat_id: chatId,
      message_id: messageId
    });
  } catch (error) {
    logger.error('Switch project error:', error);
    await bot.editMessageText('❌ Ошибка переключения проекта.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

// Custom category
async function handleCustomCategory(chatId, messageId, data, user) {
  const bot = getBot();
  const tempId = data.split(':')[1];

  const categoryCount = await customCategoryService.getCountByUserId(user.id);
  const maxCategories = 50;

  if (categoryCount >= maxCategories) {
    await bot.editMessageText(`📂 Достигнут лимит категорий (${maxCategories})\n\nУдалите старые категории, чтобы добавить новую.`, {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }
  
  // Set state to wait for category name input
  stateManager.setState(chatId, STATE_TYPES.WAITING_CUSTOM_CATEGORY, { 
    tempId,
    messageId 
  });
  
  await bot.editMessageText('➕ Создание кастомной категории\n\nОтправьте название категории с эмодзи:\n\n📝 Пример: "🎮 Игры" или "🏥 Медицина"\n\n💡 Формат: эмодзи + пробел + название', {
    chat_id: chatId,
    message_id: messageId
  });
}

// Custom amount input
async function handleCustomAmount(chatId, messageId, data, user) {
  const bot = getBot();
  const tempId = data.split(':')[1];
  
  // Set state to wait for custom amount input
  stateManager.setState(chatId, STATE_TYPES.WAITING_CUSTOM_AMOUNT, { 
    tempId,
    messageId 
  });
  
  await bot.editMessageText('💰 Введите сумму:\n\n📝 Примеры: 250, 1500.50, 50', {
    chat_id: chatId,
    message_id: messageId
  });
}


async function handleSetCurrency(chatId, messageId, data, user) {
  const bot = getBot();
  
  try {
    const currency = data.replace('set_currency_', '');
    
    // Update user's primary currency
    await userService.update(user.id, { primary_currency: currency });
    user.primary_currency = currency;

    try {
      const projects = await projectService.findByUserId(user.id);
      const familyProjects = (projects || []).filter(project => project.is_family_budget);
      await Promise.all(
        familyProjects.map(project => projectService.update(project.id, { budget_currency: currency }))
      );
    } catch (projectCurrencyError) {
      logger.warn('Could not update family budget currency:', projectCurrencyError.message);
    }
    
    const currencyNames = {
      'RUB': 'Рубль',
      'USD': 'Доллар',
      'EUR': 'Евро', 
      'GBP': 'Фунт',
      'KZT': 'Тенге',
      'UAH': 'Гривна'
    };
    
    // Check if user already has projects
    const userProjects = await projectService.findByUserId(user.id);

    if (userProjects.length === 0) {
      await bot.editMessageText(
        `✅ Валюта установлена: ${currencyNames[currency]} (${currency})\n\n✨ Создаю ваш первый проект...`,
        { chat_id: chatId, message_id: messageId }
      );

      // Create first project automatically
      const project = await projectService.create({
        owner_id: user.id,
        name: 'Личные траты',
        description: 'Проект для отслеживания расходов',
        is_active: true
      });

      const { getMainMenuKeyboard } = require('../keyboards/reply');
      await bot.sendMessage(chatId,
        `✅ Проект "Личные траты" создан!

✨ Теперь попробуйте добавить трату:
• Голосом: "Потратил 15 евро на кофе"
• Текстом: "кофе 15€"

📊 Для подключения Google таблицы используйте команду: /connect`,
        { reply_markup: getMainMenuKeyboard() }
      );
    } else {
      await bot.editMessageText(
        `✅ Валюта установлена: ${currencyNames[currency]} (${currency})`,
        { chat_id: chatId, message_id: messageId }
      );

      const { getMainMenuKeyboard } = require('../keyboards/reply');
      await bot.sendMessage(chatId,
        `💎 Валюта обновлена!`,
        { reply_markup: getMainMenuKeyboard() }
      );
    }
    
  } catch (error) {
    logger.error('Set currency error:', error);
    await bot.editMessageText(
      '❌ Ошибка при установке валюты. Попробуйте еще раз.',
      { chat_id: chatId, message_id: messageId }
    );
  }
}

async function handleChangeCurrency(chatId, messageId, data, user) {
  const bot = getBot();
  
  try {
    const currency = data.replace('change_currency_', '');
    
    // Update user's primary currency
    await userService.update(user.id, { primary_currency: currency });
    user.primary_currency = currency;

    try {
      const projects = await projectService.findByUserId(user.id);
      const familyProjects = (projects || []).filter(project => project.is_family_budget);
      await Promise.all(
        familyProjects.map(project => projectService.update(project.id, { budget_currency: currency }))
      );
    } catch (projectCurrencyError) {
      logger.warn('Could not update family budget currency:', projectCurrencyError.message);
    }
    
    const currencyNames = {
      'RUB': 'Рубль',
      'USD': 'Доллар',
      'EUR': 'Евро', 
      'GBP': 'Фунт',
      'KZT': 'Тенге',
      'UAH': 'Гривна'
    };
    
    await bot.editMessageText(
      `✅ Валюта изменена на: ${currencyNames[currency]} (${currency})\n\nТеперь новые расходы будут использовать эту валюту по умолчанию.`,
      { chat_id: chatId, message_id: messageId, reply_markup: { 
        inline_keyboard: [[{ text: '← Назад к настройкам', callback_data: 'back_to_settings' }]]
      }}
    );
    
  } catch (error) {
    logger.error('Change currency error:', error);
    await bot.editMessageText(
      '❌ Ошибка при смене валюты. Попробуйте еще раз.',
      { chat_id: chatId, message_id: messageId }
    );
  }
}

async function handleBackToSettings(chatId, messageId, user) {
  const bot = getBot();
  const { getSettingsKeyboard } = require('../keyboards/inline');
  
  try {
    const settingsText = `⚙️ Настройки

👤 Пользователь: ${user.first_name} ${user.username ? `(@${user.username})` : ''}
💱 Основная валюта: ${user.primary_currency || 'USD'}
🌐 Язык: ${user.language_code === 'ru' ? 'Русский' : 'English'}
🌐 Язык: ${user.language_code === 'ru' ? 'Русский' : 'English'}`;

    await bot.editMessageText(settingsText, {
      chat_id: chatId, 
      message_id: messageId,
      reply_markup: getSettingsKeyboard()
    });
  } catch (error) {
    logger.error('Back to settings error:', error);
  }
}

// Custom category management functions
async function handleAddCustomCategory(chatId, messageId, user) {
  const bot = getBot();
  const { stateManager, STATE_TYPES } = require('../../utils/stateManager');

  try {
    const categoryCount = await customCategoryService.getCountByUserId(user.id);
    if (categoryCount >= 50) {
      await bot.editMessageText('❌ Достигнут лимит категорий (50/50)', {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: [[{ text: '🔙 Назад', callback_data: 'manage_categories' }]] }
      });
      return;
    }

    stateManager.setState(chatId, STATE_TYPES.WAITING_CATEGORY_NAME, { messageId });
    
    await bot.editMessageText(`➕ Создание новой категории

📝 Отправьте название категории (максимум 50 символов).

💡 Примеры:
• Собака
• Ремонт дома  
• Фитнес

🎨 Эмодзи можно добавить на следующем шаге.`, {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: [[{ text: '❌ Отмена', callback_data: 'manage_categories' }]] }
    });
  } catch (error) {
    logger.error('Error in handleAddCustomCategory:', error);
    await bot.editMessageText('❌ Ошибка. Попробуйте позже.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleManageCategories(chatId, messageId, user) {
  const bot = getBot();

  try {
    const customCategories = await customCategoryService.findByUserId(user.id);
    
    if (customCategories.length === 0) {
      await bot.editMessageText(`📝 Управление категориями

У вас пока нет кастомных категорий.`, {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { 
          inline_keyboard: [
            [{ text: '➕ Добавить первую категорию', callback_data: 'add_custom_category' }],
            [{ text: '🔙 Назад', callback_data: 'categories' }]
          ]
        }
      });
      return;
    }

    let message = `📝 Управление категориями (${customCategories.length}/50)\n\nВыберите категорию для редактирования:`;
    
    const keyboard = customCategories.map(cat => ([
      { text: `${cat.emoji || '📁'} ${cat.name}`, callback_data: `edit_custom_category:${cat.id}` }
    ]));
    
    keyboard.push([{ text: '➕ Добавить новую', callback_data: 'add_custom_category' }]);
    keyboard.push([{ text: '🔙 Назад', callback_data: 'categories' }]);

    await bot.editMessageText(message, {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: keyboard }
    });
  } catch (error) {
    logger.error('Error in handleManageCategories:', error);
    await bot.editMessageText('❌ Ошибка загрузки категорий.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleEditCustomCategory(chatId, messageId, data, user) {
  const bot = getBot();
  const categoryId = data.split(':')[1];

  try {
    const categories = await customCategoryService.findByUserId(user.id);
    const category = categories.find(cat => cat.id === categoryId);
    
    if (!category) {
      await bot.editMessageText('❌ Категория не найдена.', {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: [[{ text: '🔙 Назад', callback_data: 'manage_categories' }]] }
      });
      return;
    }

    // Show keywords if they exist
    const keywordsText = category.keywords
      ? `🔍 Ключевые слова: \`${category.keywords}\``
      : '🔍 Ключевые слова: _не заданы_';

    const message = `✏️ Редактирование категории

${category.emoji || '📁'} **${category.name}${keywordsText}

Выберите действие:`;

    await bot.editMessageText(message, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [{ text: '✏️ Изменить название', callback_data: `edit_cat_name:${categoryId}` }],
          [{ text: '🎨 Изменить эмодзи', callback_data: `edit_cat_emoji:${categoryId}` }],
          [{ text: '🔍 Изменить ключевые слова', callback_data: `edit_cat_keywords:${categoryId}` }],
          [{ text: '🗑️ Удалить', callback_data: `delete_category:${categoryId}` }],
          [{ text: '🔙 Назад', callback_data: 'manage_categories' }]
        ]
      }
    });
  } catch (error) {
    logger.error('Error in handleEditCategory:', error);
    await bot.editMessageText('❌ Ошибка загрузки категории.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleDeleteCategory(chatId, messageId, data, user) {
  const bot = getBot();
  const categoryId = data.split(':')[1];

  try {
    const categories = await customCategoryService.findByUserId(user.id);
    const category = categories.find(cat => cat.id === categoryId);
    
    if (!category) {
      await bot.editMessageText('❌ Категория не найдена.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    await bot.editMessageText(`🗑️ Удаление категории

Вы уверены, что хотите удалить категорию "${category.emoji || '📁'} ${category.name}"?

⚠️ Это действие нельзя отменить!`, {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: {
        inline_keyboard: [
          [{ text: '✅ Да, удалить', callback_data: `confirm_delete_category:${categoryId}` }],
          [{ text: '❌ Отмена', callback_data: `edit_custom_category:${categoryId}` }]
        ]
      }
    });
  } catch (error) {
    logger.error('Error in handleDeleteCategory:', error);
    await bot.editMessageText('❌ Ошибка.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleConfirmDeleteCategory(chatId, messageId, data, user) {
  const bot = getBot();
  const categoryId = data.split(':')[1];

  try {
    await customCategoryService.delete(categoryId);
    
    await bot.editMessageText('✅ Категория успешно удалена!', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: {
        inline_keyboard: [[{ text: '🔙 К управлению категориями', callback_data: 'manage_categories' }]]
      }
    });
  } catch (error) {
    logger.error('Error deleting category:', error);
    await bot.editMessageText('❌ Ошибка удаления категории.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleEditCategoryName(chatId, messageId, data, user) {
  const bot = getBot();
  const { stateManager, STATE_TYPES } = require('../../utils/stateManager');
  const categoryId = data.split(':')[1];

  try {
    const categories = await customCategoryService.findByUserId(user.id);
    const category = categories.find(cat => cat.id === categoryId);
    
    if (!category) {
      await bot.editMessageText('❌ Категория не найдена.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    stateManager.setState(chatId, STATE_TYPES.WAITING_CATEGORY_NAME_EDIT, { 
      messageId,
      categoryId,
      currentName: category.name
    });
    
    await bot.editMessageText(`✏️ Изменение названия категории

Текущее название: **${category.name}
📝 Отправьте новое название категории (максимум 50 символов):`, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'Markdown',
      reply_markup: { 
        inline_keyboard: [[{ text: '❌ Отмена', callback_data: `edit_category:${categoryId}` }]]
      }
    });
  } catch (error) {
    logger.error('Error in handleEditCategoryName:', error);
    await bot.editMessageText('❌ Ошибка.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleEditCategoryEmoji(chatId, messageId, data, user) {
  const bot = getBot();
  const { stateManager, STATE_TYPES } = require('../../utils/stateManager');
  const categoryId = data.split(':')[1];

  try {
    const categories = await customCategoryService.findByUserId(user.id);
    const category = categories.find(cat => cat.id === categoryId);
    
    if (!category) {
      await bot.editMessageText('❌ Категория не найдена.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    stateManager.setState(chatId, STATE_TYPES.WAITING_CATEGORY_EMOJI_EDIT, { 
      messageId,
      categoryId,
      currentEmoji: category.emoji
    });
    
    await bot.editMessageText(`🎨 Изменение эмодзи категории

Категория: **${category.name}Текущий эмодзи: ${category.emoji || '📁 (по умолчанию)'}

🎯 Отправьте новый эмодзи (один символ):

💡 Примеры: 🐕 🏠 🚗 🍔 💊 🎬 ✈️`, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'Markdown',
      reply_markup: { 
        inline_keyboard: [
          [{ text: '🗑️ Убрать эмодзи', callback_data: `remove_emoji:${categoryId}` }],
          [{ text: '❌ Отмена', callback_data: `edit_custom_category:${categoryId}` }]
        ]
      }
    });
  } catch (error) {
    logger.error('Error in handleEditCategoryEmoji:', error);
    await bot.editMessageText('❌ Ошибка.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleRemoveEmoji(chatId, messageId, data, user) {
  const bot = getBot();
  const categoryId = data.split(':')[1];

  try {
    await customCategoryService.update(categoryId, { emoji: null });
    
    await bot.editMessageText('✅ Эмодзи удален!', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: {
        inline_keyboard: [[{ text: '🔙 Назад к категории', callback_data: `edit_custom_category:${categoryId}` }]]
      }
    });
  } catch (error) {
    logger.error('Error removing emoji:', error);
    await bot.editMessageText('❌ Ошибка удаления эмодзи.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleSkipEmoji(chatId, messageId, user) {
  const bot = getBot();
  const { stateManager } = require('../../utils/stateManager');
  
  try {
    const state = stateManager.getState(chatId);
    if (!state || !state.data || !state.data.categoryName) {
      await bot.editMessageText('❌ Данные сессии устарели.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    const { categoryName } = state.data;
    
    // Create category without emoji
    const category = await customCategoryService.create({
      user_id: user.id,
      name: categoryName,
      emoji: null
    });

    await bot.editMessageText(`✅ Категория создана!

📁 **${categoryName}
Теперь эта категория доступна при записи расходов.`, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [[{ text: '🔙 К управлению категориями', callback_data: 'manage_categories' }]]
      }
    });

    stateManager.clearState(chatId);
  } catch (error) {
    logger.error('Error creating category without emoji:', error);
    await bot.editMessageText('❌ Ошибка создания категории.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleEditCategoryKeywords(chatId, messageId, data, user) {
  const bot = getBot();
  const { stateManager, STATE_TYPES } = require('../../utils/stateManager');
  const categoryId = data.split(':')[1];

  try {
    const categories = await customCategoryService.findByUserId(user.id);
    const category = categories.find(cat => cat.id === categoryId);

    if (!category) {
      await bot.editMessageText('❌ Категория не найдена.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    stateManager.setState(chatId, STATE_TYPES.WAITING_CATEGORY_KEYWORDS_EDIT, {
      categoryId,
      currentKeywords: category.keywords
    });

    const currentKeywords = category.keywords ? `\`${category.keywords}\`` : '_не заданы_';

    await bot.sendMessage(chatId, `🔍 Изменение ключевых слов категории

${category.emoji || '📁'} **${category.name}Текущие ключевые слова: ${currentKeywords}

📝 Отправьте новые ключевые слова через запятую:

💡 Примеры:
• собака, пес, корм, ветеринар
• кафе, ресторан, еда, пицца
• бензин, заправка, топливо

Отправьте "-" чтобы удалить ключевые слова`, {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [{ text: '❌ Отмена', callback_data: `edit_custom_category:${categoryId}` }]
        ]
      }
    });
  } catch (error) {
    logger.error('Error in handleEditCategoryKeywords:', error);
    await bot.sendMessage(chatId, '❌ Ошибка при загрузке категории.');
  }
}

async function handleCategoriesCallback(chatId, messageId, user) {
  const { handleCategories } = require('./commands');
  const bot = getBot();
  
  try {
    // Create a fake message object for handleCategories function
    const fakeMsg = {
      chat: { id: chatId },
      user: user
    };
    
    // Delete the callback message first
    try {
      await bot.deleteMessage(chatId, messageId);
    } catch (e) {
      // Ignore if message can't be deleted
    }
    
    // Call the categories command handler
    await handleCategories(fakeMsg);
  } catch (error) {
    logger.error('Error handling categories callback:', error);
    await bot.editMessageText('❌ Ошибка загрузки категорий.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

// Export handlers
async function handleExportFormat(chatId, messageId, data, user) {
  const bot = getBot();
  const format = data.split(':')[1]; // xlsx or csv
  
  await bot.editMessageText('📅 Выберите период для экспорта:', {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: getExportPeriodKeyboard(format)
  });
}

async function handleExportPeriod(chatId, messageId, data, user) {
  const bot = getBot();
  const parts = data.split(':');

  // Check if this is project-specific export (format:projectId:period) or general export (format:period)
  let format, period, projectId;

  if (parts.length === 4) {
    // Project-specific: export_period:format:projectId:period
    format = parts[1];
    projectId = parts[2];
    period = parts[3];
  } else {
    // General export: export_period:format:period
    format = parts[1];
    period = parts[2];
    projectId = null;
  }

  if (period === 'custom') {
    // Set state for custom date range input
    stateManager.setState(chatId, 'WAITING_CUSTOM_EXPORT_DATES', {
      format,
      projectId,
      messageId
    });

    await bot.editMessageText('📅 Укажите период экспорта:\n\n📝 Формат: ДД.ММ.ГГГГ - ДД.ММ.ГГГГ\n\n✅ Пример: 01.12.2024 - 31.12.2024', {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  try {
    // Calculate date range
    const { startDate, endDate } = getDateRange(period);

    // Generate export (with optional projectId)
    await generateExport(chatId, messageId, user, format, startDate, endDate, projectId);

  } catch (error) {
    logger.error('Export error:', error);
    await bot.editMessageText('❌ Ошибка создания экспорта. Попробуйте позже.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

function getDateRange(period) {
  const today = new Date();
  let startDate, endDate;
  
  switch (period) {
    case 'today':
      startDate = new Date(today.getFullYear(), today.getMonth(), today.getDate());
      endDate = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 23, 59, 59);
      break;
    case 'week':
      startDate = new Date(today.getTime() - 7 * 24 * 60 * 60 * 1000);
      endDate = today;
      break;
    case 'month':
      startDate = new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000);
      endDate = today;
      break;
    default:
      throw new Error('Unknown period');
  }
  
  return { startDate, endDate };
}

async function generateExport(chatId, messageId, user, format, startDate, endDate, projectId = null) {
  const bot = getBot();

  // Show processing message
  const processingText = projectId ? '⏳ Генерируем экспорт проекта...' : '⏳ Генерируем экспорт...';
  await bot.editMessageText(processingText, {
    chat_id: chatId,
    message_id: messageId
  });

  try {
    let expenses, incomes, projectName = '';

    if (projectId) {
      const access = await projectService.hasAccess(projectId, user.id);
      if (!access.access) {
        await bot.editMessageText('❌ У вас нет доступа к этому проекту.', {
          chat_id: chatId,
          message_id: messageId
        });
        return;
      }

      // Get project data
      const project = await projectService.findById(projectId);
      if (!project) {
        await bot.editMessageText('❌ Проект не найден.', {
          chat_id: chatId,
          message_id: messageId
        });
        return;
      }
      projectName = project.name;

      // Get project-specific expenses and incomes for the period
      [expenses, incomes] = await Promise.all([
        expenseService.getExpensesForExportByProject(projectId, startDate, endDate),
        incomeService.getIncomesForExportByProject(projectId, startDate, endDate)
      ]);
    } else {
      // Get all user's expenses and incomes for the period
      [expenses, incomes] = await Promise.all([
        expenseService.getExpensesForExport(user.id, startDate, endDate),
        incomeService.getIncomesForExport(user.id, startDate, endDate)
      ]);
    }

    if (expenses.length === 0 && incomes.length === 0) {
      const noDataText = projectId
        ? `📊 Нет данных за выбранный период для проекта "${projectName}".`
        : '📊 Нет данных за выбранный период для экспорта.';

      const keyboard = projectId
        ? [[{ text: '🔙 Назад к проекту', callback_data: `project_info:${projectId}` }]]
        : [[{ text: '🔙 Назад к настройкам', callback_data: 'settings:main' }]];

      await bot.editMessageText(noDataText, {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: keyboard }
      });
      return;
    }

    let fileContent, fileName, mimeType;

    const filePrefix = projectId ? `${projectName}_transactions` : 'transactions';
    const rows = buildTransactionRows(expenses, incomes);

    if (format === 'csv') {
      fileContent = generateCsvBuffer(rows);
      fileName = `${filePrefix}_${formatDate(startDate)}_${formatDate(endDate)}.csv`;
      mimeType = CSV_MIME_TYPE;
    } else {
      fileContent = generateXlsxBuffer(rows, 'Transactions');
      fileName = `${filePrefix}_${formatDate(startDate)}_${formatDate(endDate)}.xlsx`;
      mimeType = XLSX_MIME_TYPE;
    }

    // Send file
    await bot.sendDocument(chatId, fileContent, {}, {
      filename: fileName,
      contentType: mimeType
    });

    // Update message
    const totalRecords = expenses.length + incomes.length;
    const successText = projectId
      ? `✅ Экспорт проекта "${projectName}" готов!\n\n📊 Экспортировано: ${totalRecords} записей (${expenses.length} расходов, ${incomes.length} доходов)\n📅 Период: ${formatDate(startDate)} - ${formatDate(endDate)}`
      : `✅ Экспорт готов!\n\n📊 Экспортировано: ${totalRecords} записей (${expenses.length} расходов, ${incomes.length} доходов)\n📅 Период: ${formatDate(startDate)} - ${formatDate(endDate)}`;

    await bot.editMessageText(successText, {
      chat_id: chatId,
      message_id: messageId
    });

  } catch (error) {
    logger.error('Export generation error:', error);
    await bot.editMessageText('❌ Ошибка генерации файла экспорта.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

function formatDate(date) {
  return date.toISOString().split('T')[0].replace(/-/g, '.');
}

// Clear data handlers
async function handleClearDataConfirmation(chatId, messageId, user) {
  const bot = getBot();
  
  const warningText = `⚠️ ВНИМАНИЕ! Полная очистка данных
  
🗑️ Будут УДАЛЕНЫ:
• Все расходы
• Все проекты  
• Все кастомные категории
• История и статистика

❌ ВОССТАНОВИТЬ данные будет НЕВОЗМОЖНО!

Вы уверены, что хотите продолжить?`;

  await bot.editMessageText(warningText, {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: {
      inline_keyboard: [
        [
          { text: '❌ ДА, УДАЛИТЬ ВСЁ', callback_data: 'confirm_clear_data' }
        ],
        [
          { text: '✅ Отмена', callback_data: 'cancel_clear_data' }
        ]
      ]
    }
  });
}

async function handleConfirmClearData(chatId, messageId, user) {
  const bot = getBot();
  
  try {
    // Show processing message
    await bot.editMessageText('🗑️ Удаляем данные...', {
      chat_id: chatId,
      message_id: messageId
    });
    
    // Delete all user data
    await clearAllUserData(user.id);
    
    await bot.editMessageText(`✅ Все данные удалены!
    
📊 Ваш аккаунт очищен:
• Удалены все расходы
• Удалены все проекты
• Удалены кастомные категории
• Очищена история

💡 Можете начать заново с создания проекта.`, {
      chat_id: chatId,
      message_id: messageId
    });
    
  } catch (error) {
    logger.error('Error clearing user data:', error);
    await bot.editMessageText('❌ Ошибка удаления данных. Попробуйте позже.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleCancelClearData(chatId, messageId, user) {
  const bot = getBot();
  
  await bot.editMessageText('⚙️ Настройки', {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: getSettingsKeyboard()
  });
}

async function clearAllUserData(userId) {
  // Delete in order due to foreign key constraints
  
  // 1. Delete expenses first
  await supabase
    .from('expenses')
    .delete()
    .eq('user_id', userId);
  
  // 2. Delete custom categories
  await supabase
    .from('custom_categories')
    .delete()
    .eq('user_id', userId);
  
  // 3. Delete projects
  await supabase
    .from('projects')
    .delete()
    .eq('owner_id', userId);
  
  // 4. Reset user settings (keep user record but reset data)
  await supabase
    .from('users')
    .update({
      primary_currency: 'RUB', // Reset to default
      google_sheets_url: null,
      settings: null
    })
    .eq('id', userId);
    
  logger.info(`All data cleared for user ${userId}`);
}

// Income handlers

async function handleSaveIncome(chatId, messageId, data, user) {
  const bot = getBot();
  const tempId = data.split(':')[1];
  const incomeData = tempIncomes.get(tempId);

  if (!incomeData) {
    await bot.editMessageText('❌ Данные дохода устарели. Попробуйте еще раз.', {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  try {
    // Keep the guard for older deployments that may still enforce limits.
    const canCreate = await userService.checkMonthlyRecordsLimit(user.id);
    if (!canCreate) {
      await bot.editMessageText(
        '⛔ Лимит записей исчерпан. Напишите в поддержку @loomiq_support.',
        {
          chat_id: chatId,
          message_id: messageId
        }
      );
      return;
    }

    learningService.markSaved(tempId);

    // Create a copy without project_name (which is only for display, not database storage)
    const { project_name, ...dbIncomeData } = incomeData;

    // Save income to database
    const savedIncome = await incomeService.create(dbIncomeData);

    // Get project name for confirmation
    const project = await projectService.findById(incomeData.project_id);

    // Co-participants get notified by the service layer (see expense
    // handler above for full explanation).

    // Try to add to Google Sheets only if project has google_sheet_id
    let sheetsSuccess = false;
    if (project.google_sheet_id) {
      try {
        await googleSheetsService.addIncomeToSheet(savedIncome, incomeData.project_id);
        sheetsSuccess = true;
      } catch (sheetsError) {
        logger.warn('Google Sheets sync failed but income saved:', sheetsError.message);
      }
    }

    const successText = `✅ Доход сохранён!

💰 ${incomeData.description}: +${incomeData.amount} ${incomeData.currency}
📂 Категория: ${incomeData.category}
📋 Проект: ${project.name}
${project.google_sheet_id ? (sheetsSuccess ? '📊 Добавлено в Google Sheets' : '📊 Синхронизация с Google Sheets: ошибка (данные сохранены)') : ''}`;

    try {
      await bot.editMessageText(successText, {
        chat_id: chatId,
        message_id: messageId
      });
    } catch (telegramError) {
      // Ignore "message not modified" errors - data is already saved
      if (telegramError.code === 'ETELEGRAM' &&
          telegramError.response?.body?.description?.includes('message is not modified')) {
        logger.info('Message not modified (Telegram API) - income already saved successfully');
      } else {
        logger.error('Telegram API error while updating message:', telegramError);
        // Try to send new message as fallback
        try {
          await bot.sendMessage(chatId, successText);
        } catch (fallbackError) {
          logger.error('Failed to send fallback message:', fallbackError);
        }
      }
    }

    // Clean up temp data
    tempIncomes.delete(tempId);

    return savedIncome;

  } catch (error) {
    logger.error('Save income error:', error);
    await bot.editMessageText('❌ Ошибка при сохранении дохода. Попробуйте позже.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleCancelIncome(chatId, messageId, data) {
  const bot = getBot();
  const tempId = data.split(':')[1];

  // Clean up temp data
  tempIncomes.delete(tempId);

  // Clear any active states
  stateManager.clearState(chatId);

  await bot.editMessageText('❌ Добавление дохода отменено.', {
    chat_id: chatId,
    message_id: messageId
  });
}

async function handleEditIncomeCategory(chatId, messageId, data, user) {
  const bot = getBot();
  const tempId = data.split(':')[1];
  const incomeData = tempIncomes.get(tempId);

  if (!incomeData) {
    await bot.editMessageText('❌ Данные дохода устарели. Попробуйте еще раз.', {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  await bot.editMessageText('📂 Выберите категорию дохода:', {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: getIncomeCategorySelectionKeyboard(tempId)
  });
}

async function handleEditIncomeAmount(chatId, messageId, data, user) {
  const bot = getBot();
  const tempId = data.split(':')[1];
  const incomeData = tempIncomes.get(tempId);

  if (!incomeData) {
    await bot.editMessageText('❌ Данные дохода устарели. Попробуйте еще раз.', {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  await bot.editMessageText('💰 Введите новую сумму дохода:', {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: {
      inline_keyboard: [[{ text: '🔙 Назад', callback_data: `back_to_income_confirmation:${tempId}` }]]
    }
  });

  stateManager.setState(chatId, STATE_TYPES.EDITING_INCOME_AMOUNT, { tempId });
}

async function handleEditIncomeDescription(chatId, messageId, data, user) {
  const bot = getBot();
  const tempId = data.split(':')[1];
  const incomeData = tempIncomes.get(tempId);

  if (!incomeData) {
    await bot.editMessageText('❌ Данные дохода устарели. Попробуйте еще раз.', {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  await bot.editMessageText('📝 Введите новое описание дохода:', {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: {
      inline_keyboard: [[{ text: '🔙 Назад', callback_data: `back_to_income_confirmation:${tempId}` }]]
    }
  });

  stateManager.setState(chatId, STATE_TYPES.EDITING_INCOME_DESCRIPTION, { tempId });
}

async function handleEditIncomeProject(chatId, messageId, data, user) {
  const bot = getBot();
  const tempId = data.split(':')[1];
  const incomeData = tempIncomes.get(tempId);

  if (!incomeData) {
    await bot.editMessageText('❌ Данные дохода устарели. Попробуйте еще раз.', {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  try {
    const projects = await projectService.findByUserId(user.id);
    if (projects.length === 0) {
      await bot.editMessageText('📋 У вас нет проектов. Создайте проект в настройках.', {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: {
          inline_keyboard: [[{ text: '🔙 Назад', callback_data: `back_to_income_confirmation:${tempId}` }]]
        }
      });
      return;
    }

    await bot.editMessageText('📋 Выберите проект для дохода:', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: getIncomeProjectSelectionKeyboard(tempId, projects, incomeData.project_id)
    });

  } catch (error) {
    logger.error('Error loading projects for income:', error);
    await bot.editMessageText('❌ Ошибка при загрузке проектов.', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: {
        inline_keyboard: [[{ text: '🔙 Назад', callback_data: `back_to_income_confirmation:${tempId}` }]]
      }
    });
  }
}

async function handleSetIncomeCategory(chatId, messageId, data, user) {
  const bot = getBot();
  
  try {
    const [, tempId, categoryIndexStr] = data.split(':');
    const categoryIndex = parseInt(categoryIndexStr);
    const activeState = stateManager.getState(chatId);

    if (activeState?.type === STATE_TYPES.EDITING_TRANSACTION_CATEGORY) {
      const { transactionType, transactionId } = activeState.data;
      if (transactionType === 'income' && transactionId === tempId) {
        const { INCOME_CATEGORIES } = require('../../config/constants');
        const selectedCategory = INCOME_CATEGORIES[categoryIndex];
        if (!selectedCategory) throw new Error('Invalid category index');

        const transaction = await incomeService.findById(transactionId);
        if (!(await userCanEditTransaction(transaction, user))) {
          await bot.editMessageText('❌ Транзакция не найдена или недоступна.', {
            chat_id: chatId,
            message_id: messageId
          });
          return;
        }

        const category = stripCategoryEmoji(selectedCategory);
        await updateTransactionAndSheet('income', transactionId, { category });
        learningService.recordCorrection({
          userId: user.id,
          field: 'category',
          oldValue: transaction.category,
          newValue: category,
          stage: 'after_save',
          rawText: transaction.source_text || transaction.description,
          transactionType: 'income',
          transactionId
        });
        stateManager.clearState(chatId);
        await bot.editMessageText(`✅ Категория дохода обновлена: ${category}`, {
          chat_id: chatId,
          message_id: messageId
        });
        return;
      }
    }

    const incomeData = tempIncomes.get(tempId);

    if (!incomeData) {
      await bot.editMessageText('❌ Данные дохода устарели. Попробуйте еще раз.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Get category by index from INCOME_CATEGORIES
    const { INCOME_CATEGORIES } = require('../../config/constants');
    const selectedCategory = INCOME_CATEGORIES[categoryIndex];
    
    if (!selectedCategory) {
      throw new Error('Invalid category index');
    }

    // Extract category name without emoji
    const categoryName = stripCategoryEmoji(selectedCategory);
    learningService.recordCorrection({
      userId: user.id,
      field: 'category',
      oldValue: incomeData.category,
      newValue: categoryName,
      tempId,
      transactionType: 'income'
    });
    incomeData.category = categoryName;
    tempIncomes.set(tempId, incomeData);

    // Show updated confirmation
    const project = await projectService.findById(incomeData.project_id);
    
    const confirmationText = `💰 Подтвердите доход:

📝 Описание: ${incomeData.description}
💵 Сумма: ${incomeData.amount} ${incomeData.currency}
📂 Категория: ${incomeData.category}
📅 Дата: ${new Date().toLocaleDateString('ru-RU')}
📋 Проект: ${project.name}

Всё верно?`;

    await bot.editMessageText(confirmationText, {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: getIncomeConfirmationKeyboard(tempId)
    });
  } catch (error) {
    logger.error('Error setting income category:', error);
    await bot.editMessageText('❌ Ошибка выбора категории.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleSetIncomeProject(chatId, messageId, data, user) {
  const bot = getBot();
  const [, tempId, projectIndexStr] = data.split(':');
  const projectIndex = parseInt(projectIndexStr);
  const incomeData = tempIncomes.get(tempId);

  if (!incomeData) {
    await bot.editMessageText('❌ Данные дохода устарели. Попробуйте еще раз.', {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  try {
    // Get all user's projects to find by index
    const projects = await projectService.findByUserId(user.id);
    const project = projects[projectIndex];
    
    if (!project) {
      await bot.editMessageText('❌ Проект не найден.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    const previousProject = projects.find(p => p.id === incomeData.project_id);
    learningService.recordCorrection({
      userId: user.id,
      field: 'project',
      oldValue: previousProject?.name,
      newValue: project.name,
      tempId,
      transactionType: 'income'
    });
    incomeData.project_id = project.id;
    tempIncomes.set(tempId, incomeData);

    // Show updated confirmation
    const confirmationText = `💰 Подтвердите доход:

📝 Описание: ${incomeData.description}
💵 Сумма: ${incomeData.amount} ${incomeData.currency}
📂 Категория: ${incomeData.category}
📅 Дата: ${new Date().toLocaleDateString('ru-RU')}
📋 Проект: ${project.name}

Всё верно?`;

    await bot.editMessageText(confirmationText, {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: getIncomeConfirmationKeyboard(tempId)
    });

  } catch (error) {
    logger.error('Error setting income project:', error);
    await bot.editMessageText('❌ Ошибка при выборе проекта.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleBackToIncomeConfirmation(chatId, messageId, data, user) {
  const bot = getBot();
  const tempId = data.split(':')[1];
  const incomeData = tempIncomes.get(tempId);

  if (!incomeData) {
    await bot.editMessageText('❌ Данные дохода устарели. Попробуйте еще раз.', {
      chat_id: chatId,
      message_id: messageId
    });
    return;
  }

  try {
    const project = await projectService.findById(incomeData.project_id);
    
    const confirmationText = `💰 Подтвердите доход:

📝 Описание: ${incomeData.description}
💵 Сумма: ${incomeData.amount} ${incomeData.currency}
📂 Категория: ${incomeData.category}
📅 Дата: ${new Date().toLocaleDateString('ru-RU')}
📋 Проект: ${project.name}

Всё верно?`;

    await bot.editMessageText(confirmationText, {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: getIncomeConfirmationKeyboard(tempId)
    });

  } catch (error) {
    logger.error('Error showing income confirmation:', error);
    await bot.editMessageText('❌ Ошибка при отображении подтверждения.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

// Project management handlers
async function handleDeleteProject(chatId, messageId, data, user) {
  const bot = getBot();
  const projectId = data.split(':')[1];
  
  try {
    // Get project info first
    const project = await projectService.findById(projectId);
    if (!project) {
      await bot.editMessageText('❌ Проект не найден.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Check ownership
    if (project.owner_id !== user.id) {
      await bot.editMessageText('❌ Вы можете удалять только свои проекты.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Check if it's the last project
    const userProjects = await projectService.findByUserId(user.id);
    if (userProjects.length <= 1) {
      await bot.editMessageText('❌ Нельзя удалить единственный проект. Создайте другой проект сначала.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Show confirmation
    await bot.editMessageText(
      `⚠️ Удаление проекта "${project.name}"\n\n` +
      `❗ ВНИМАНИЕ: Будут безвозвратно удалены:\n` +
      `• ВСЕ расходы проекта\n` +
      `• ВСЕ доходы проекта\n` +
      `• Участники проекта (если есть)\n` +
      `• Связь с Google таблицей\n\n` +
      `⚠️ Это действие НЕЛЬЗЯ отменить!`,
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: {
          inline_keyboard: [
            [
              { text: '🗑️ Да, удалить', callback_data: `confirm_delete_project:${projectId}` },
              { text: '❌ Отмена', callback_data: 'back_to_projects' }
            ]
          ]
        }
      }
    );
  } catch (error) {
    logger.error('Delete project error:', error);
    await bot.editMessageText('❌ Ошибка при удалении проекта.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleConfirmDeleteProject(chatId, messageId, data, user) {
  const bot = getBot();
  const projectId = data.split(':')[1];
  
  try {
    const project = await projectService.findById(projectId);
    if (!project) {
      await bot.editMessageText('❌ Проект не найден.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Check ownership
    if (project.owner_id !== user.id) {
      await bot.editMessageText('❌ Недостаточно прав.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Delete the project and all related data (expenses, incomes, members)
    await projectService.delete(projectId, user.id);

    // If deleted project was active, activate another one
    if (project.is_active) {
      const remainingProjects = await projectService.findByUserId(user.id);
      if (remainingProjects.length > 0) {
        await projectService.update(remainingProjects[0].id, { is_active: true });
      }
    }

    await bot.editMessageText(
      `✅ Проект "${project.name}" успешно удален!\n\n` +
      `🗑️ Удалены:\n` +
      `• Проект\n` +
      `• Все расходы и доходы\n` +
      `• Все связанные данные`,
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: {
          inline_keyboard: [[
            { text: '📋 К управлению проектами', callback_data: 'back_to_projects' }
          ]]
        }
      }
    );
  } catch (error) {
    logger.error('Confirm delete project error:', error);
    
    let errorMessage = '❌ Ошибка при удалении проекта.';
    
    if (error.message.includes('foreign key constraint')) {
      errorMessage = '❌ Не удалось удалить проект из-за связанных данных. Обратитесь к администратору.';
    } else if (error.message.includes('Failed to delete project')) {
      errorMessage = `❌ ${error.message}`;
    }
    
    await bot.editMessageText(errorMessage, {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: {
        inline_keyboard: [[
          { text: '📋 К управлению проектами', callback_data: 'back_to_projects' }
        ]]
      }
    });
  }
}

async function handleManageProject(chatId, messageId, data, user) {
  const bot = getBot();
  const projectId = data.split(':')[1];

  try {
    const project = await projectService.findById(projectId);
    if (!project) {
      await bot.editMessageText('❌ Проект не найден.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Check ownership
    if (project.owner_id !== user.id) {
      await bot.editMessageText('❌ Вы можете редактировать только свои проекты.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Show keywords if they exist
    const keywordsText = project.keywords
      ? `🔍 Ключевые слова: \`${project.keywords}\``
      : '🔍 Ключевые слова: _не заданы_';

    const message = `✏️ Редактирование проекта

📁 **${project.name}${keywordsText}

Выберите что редактировать:`;

    await bot.editMessageText(message, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [{ text: '✏️ Изменить название', callback_data: `edit_project_name:${projectId}` }],
          [{ text: '🔍 Изменить ключевые слова', callback_data: `edit_project_keywords:${projectId}` }],
          [{ text: '🔙 Назад к проектам', callback_data: 'back_to_projects' }]
        ]
      }
    });

  } catch (error) {
    logger.error('Error in handleEditProject:', error);
    await bot.editMessageText('❌ Ошибка при загрузке проекта.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleEditProjectKeywords(chatId, messageId, data, user) {
  const bot = getBot();
  const projectId = data.split(':')[1];

  try {
    const project = await projectService.findById(projectId);
    if (!project) {
      await bot.editMessageText('❌ Проект не найден.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Check ownership
    if (project.owner_id !== user.id) {
      await bot.editMessageText('❌ Вы можете редактировать только свои проекты.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    stateManager.setState(chatId, STATE_TYPES.WAITING_PROJECT_KEYWORDS_EDIT, {
      projectId,
      currentKeywords: project.keywords
    });

    const currentKeywords = project.keywords ? `\`${project.keywords}\`` : '_не заданы_';

    await bot.sendMessage(chatId, `🔍 Изменение ключевых слов проекта

📁 **${project.name}Текущие ключевые слова: ${currentKeywords}

📝 Отправьте новые ключевые слова через запятую:

💡 Примеры:
• отпуск, отдых, путешествие, гостиница
• магазин, продукты, еда, супермаркет
• кафе, ресторан, обед, ужин

Отправьте "-" чтобы удалить ключевые слова`, {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [{ text: '❌ Отмена', callback_data: `manage_project:${projectId}` }]
        ]
      }
    });
  } catch (error) {
    logger.error('Error in handleEditProjectKeywords:', error);
    await bot.sendMessage(chatId, '❌ Ошибка при загрузке проекта.');
  }
}

async function handleEditProjectName(chatId, messageId, data, user) {
  const bot = getBot();
  const projectId = data.split(':')[1];
  
  try {
    const project = await projectService.findById(projectId);
    if (!project) {
      await bot.editMessageText('❌ Проект не найден.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Check ownership
    if (project.owner_id !== user.id) {
      await bot.editMessageText('❌ Вы можете редактировать только свои проекты.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Clear any existing state and set state for name editing
    stateManager.clearState(chatId);
    stateManager.setState(chatId, STATE_TYPES.WAITING_PROJECT_NAME_EDIT, { 
      projectId,
      messageId,
      currentName: project.name 
    });

    await bot.editMessageText(
      `✏️ Редактирование проекта\n\n` +
      `Текущее название: "${project.name}"\n\n` +
      `📝 Отправьте новое название проекта:`,
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: {
          inline_keyboard: [[
            { text: '❌ Отмена', callback_data: 'back_to_projects' }
          ]]
        }
      }
    );
  } catch (error) {
    logger.error('Edit project name error:', error);
    await bot.editMessageText('❌ Ошибка при редактировании проекта.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleBackToProjects(chatId, messageId, user) {
  const { handleProjects } = require('./commands');
  const bot = getBot();
  
  try {
    // Create a fake message object for handleProjects function
    const fakeMsg = {
      chat: { id: chatId },
      user: user
    };
    
    // Delete the callback message first
    try {
      await bot.deleteMessage(chatId, messageId);
    } catch (e) {
      // Ignore if message can't be deleted
    }
    
    // Call the projects command handler
    await handleProjects(fakeMsg);
  } catch (error) {
    logger.error('Error handling back to projects:', error);
    await bot.editMessageText('❌ Ошибка загрузки проектов.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

// Project creation handlers for different Google Sheets options
async function handleCreateProjectWithExistingSheet(chatId, messageId, user) {
  logger.info(`🚀 FUNCTION START: handleCreateProjectWithExistingSheet called!`);
  logger.info(`🚀 Parameters: chatId=${chatId}, messageId=${messageId}, user=${user?.id}`);

  const bot = getBot();

  try {
    logger.info(`📝 Starting handleCreateProjectWithExistingSheet for user ${user.id}`);
    logger.info(`📝 ChatId: ${chatId}, MessageId: ${messageId}`);
    
    // Clear any existing state first
    stateManager.clearState(chatId);
    logger.info(`🔧 Setting state for user ${user.id}: WAITING_PROJECT_NAME_EXISTING_SHEET`);
    stateManager.setState(chatId, STATE_TYPES.WAITING_PROJECT_NAME_EXISTING_SHEET, { messageId });
    logger.info(`🔧 State set successfully for user ${user.id}`);
    
    await bot.editMessageText(
      '📋 Создание проекта с дополнительным листом\n\n' +
      '📊 Проект будет создан как новый лист в существующей Google таблице.\n\n' +
      '📝 Отправьте название проекта:\n\n' +
      '💡 Пример: "Отпуск в Турции" или "Рабочие расходы"',
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: {
          inline_keyboard: [[
            { text: '❌ Отмена', callback_data: 'cancel_project_creation' }
          ]]
        }
      }
    );
    
    logger.info(`✅ Successfully updated message for existing sheet option`);
  } catch (error) {
    logger.error('Error handling create project with existing sheet:', error);
    await bot.editMessageText('❌ Ошибка создания проекта.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleCreateProjectWithNewSheet(chatId, messageId, user) {
  const bot = getBot();
  
  try {
    logger.info(`📝 Starting handleCreateProjectWithNewSheet for user ${user.id}`);
    logger.info(`📝 ChatId: ${chatId}, MessageId: ${messageId}`);
    
    // Clear any existing state first
    stateManager.clearState(chatId);
    stateManager.setState(chatId, STATE_TYPES.WAITING_PROJECT_NAME_NEW_SHEET, { messageId });
    
    await bot.editMessageText(
      '📋 Создание проекта с отдельной таблицей\n\n' +
      '📊 Для проекта будет создана отдельная Google таблица.\n\n' +
      '📝 Отправьте название проекта:\n\n' +
      '💡 Пример: "Отпуск в Турции" или "Рабочие расходы"',
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: {
          inline_keyboard: [[
            { text: '❌ Отмена', callback_data: 'cancel_project_creation' }
          ]]
        }
      }
    );
  } catch (error) {
    logger.error('Error handling create project with new sheet:', error);
    await bot.editMessageText('❌ Ошибка создания проекта.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleCancelProjectCreation(chatId, messageId, user) {
  const bot = getBot();
  
  try {
    stateManager.clearState(chatId);
    
    await bot.editMessageText(
      '❌ Создание проекта отменено.',
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: {
          inline_keyboard: [[
            { text: '📋 К управлению проектами', callback_data: 'back_to_projects' }
          ]]
        }
      }
    );
  } catch (error) {
    logger.error('Error cancelling project creation:', error);
    await bot.editMessageText('❌ Ошибка отмены создания проекта.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleEditCurrency(chatId, messageId, data, user) {
  const bot = getBot();
  const expenseId = data.split(':')[1];

  try {
    await bot.editMessageText(
      '💱 Выберите валюту:',
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: getCurrencySelectionKeyboard(expenseId, 'expense')
      }
    );
  } catch (error) {
    logger.error('Error handling edit currency:', error);
  }
}

async function handleEditIncomeCurrency(chatId, messageId, data, user) {
  const bot = getBot();
  const incomeId = data.split(':')[1];

  try {
    await bot.editMessageText(
      '💱 Выберите валюту:',
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: getCurrencySelectionKeyboard(incomeId, 'income')
      }
    );
  } catch (error) {
    logger.error('Error handling edit income currency:', error);
  }
}

async function handleSetTransactionCurrency(chatId, messageId, data, user) {
  const bot = getBot();
  const [, expenseId, currency, type] = data.split(':');

  try {
    if (type === 'income') {
      const incomeData = tempIncomes.get(expenseId);
      if (incomeData) {
        incomeData.currency = currency;
        tempIncomes.set(expenseId, incomeData);
        await handleBackToIncomeConfirmation(chatId, messageId, `back_to_income_confirmation:${expenseId}`, user);
        return;
      }
    } else {
      const expenseData = tempExpenses.get(expenseId);
      if (expenseData) {
        expenseData.currency = currency;
        tempExpenses.set(expenseId, expenseData);
        await handleBackToConfirmation(chatId, messageId, `back_to_confirmation:${expenseId}`, user);
        return;
      }
    }
  } catch (error) {
    logger.error('Error handling set currency:', error);
  }
}

function formatSheetStatus(sheet) {
  if (!sheet?.google_sheet_id) return 'не подключено';
  if (sheet.status === 'broken') return 'нужна проверка';
  if (sheet.status === 'revoked') return 'отключено';
  return 'подключено';
}

async function loadProjectForOwnerAction(projectId, user) {
  const project = await projectService.findById(projectId);
  if (!project) {
    throw new Error('Проект не найден.');
  }
  if (project.owner_id !== user.id) {
    throw new Error('Только владелец проекта может менять Google Sheets.');
  }
  return project;
}

async function handleGoogleSheetsSettings(chatId, messageId, data, user) {
  const bot = getBot();
  const projectId = data.split(':')[1];

  try {
    const project = await loadProjectForOwnerAction(projectId, user);
    const sheet = await projectSheetService.findActiveByProject(projectId);
    const serviceEmail = googleSheetsService.getServiceAccountEmail();

    const connected = Boolean(sheet?.google_sheet_id);
    const lines = [
      `Google Sheets для проекта "${project.name}"`,
      '',
      `Статус: ${formatSheetStatus(sheet)}`,
      connected ? `Таблица: ${sheet.google_sheet_url || sheet.google_sheet_id}` : 'Таблица ещё не подключена.',
      sheet?.last_sync_at ? `Последняя синхронизация: ${new Date(sheet.last_sync_at).toLocaleString('ru-RU')}` : null,
      sheet?.last_sync_error ? `Последняя ошибка: ${sheet.last_sync_error}` : null,
      serviceEmail ? `Сервисный аккаунт: ${serviceEmail}` : 'Сервисный аккаунт не настроен.'
    ].filter(Boolean);

    const keyboard = [];
    if (connected) {
      if (sheet.google_sheet_url) {
        keyboard.push([{ text: 'Открыть таблицу', url: sheet.google_sheet_url }]);
      }
      keyboard.push([{ text: 'Синхронизировать', callback_data: `sync_project:${projectId}` }]);
      keyboard.push([{ text: 'Проверить и починить', callback_data: `gsr:${projectId}` }]);
      keyboard.push([{ text: 'Дать доступ участникам', callback_data: `gss:${projectId}` }]);
      keyboard.push([{ text: 'Отключить таблицу', callback_data: `gsd:${projectId}` }]);
    } else {
      keyboard.push([{ text: 'Подключить таблицу', callback_data: `gsc:${projectId}` }]);
    }
    keyboard.push([{ text: 'Назад к настройкам', callback_data: `project_settings:${projectId}` }]);

    await bot.editMessageText(lines.join('\n'), {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: keyboard },
      disable_web_page_preview: true
    });
  } catch (error) {
    logger.error('Google Sheets settings error:', error);
    await bot.editMessageText(`❌ ${error.message}`, { chat_id: chatId, message_id: messageId });
  }
}

async function handleShareSheetWithMembers(chatId, messageId, data, user) {
  const bot = getBot();
  const projectId = data.split(':')[1];

  try {
    const project = await loadProjectForOwnerAction(projectId, user);
    const sheet = await projectSheetService.findActiveByProject(projectId);
    if (!sheet?.google_sheet_id) {
      await bot.editMessageText('❌ Сначала подключите Google таблицу к проекту.', {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: [[{ text: 'Назад', callback_data: `gs:${projectId}` }]] }
      });
      return;
    }

    const members = await projectService.getMembers(projectId);
    const memberUsers = members.map(member => member.user).filter(Boolean);
    if (memberUsers.length === 0) {
      await bot.editMessageText('В проекте пока нет участников, которым нужно выдать доступ.', {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: [[{ text: 'Назад', callback_data: `gs:${projectId}` }]] }
      });
      return;
    }

    const resultLines = [`Доступ к таблице "${project.name}"`];
    const missingEmailButtons = [];

    for (const member of memberUsers) {
      const label = member.username ? `@${member.username}` : (member.first_name || member.id);
      if (!member.email) {
        resultLines.push(`• ${label}: нужен Google email`);
        missingEmailButtons.push([{ text: `Email для ${label}`, callback_data: `sme:${projectId}:${member.id}` }]);
        await projectSheetService.upsertMemberAccess(projectId, member.id, null, 'no_email', 'Email не указан');
        continue;
      }

      const shareResult = await googleSheetsService.shareSheetWithUserDetailed(
        sheet.google_sheet_id,
        member.email,
        member.first_name || member.username
      );

      if (shareResult.success) {
        resultLines.push(`• ${label}: доступ выдан на ${member.email}`);
        await projectSheetService.upsertMemberAccess(projectId, member.id, member.email, 'shared');
      } else {
        resultLines.push(`• ${label}: ошибка - ${shareResult.error}`);
        await projectSheetService.upsertMemberAccess(projectId, member.id, member.email, 'failed', shareResult.error);
      }
    }

    const keyboard = [
      ...missingEmailButtons,
      [{ text: 'Проверить ещё раз', callback_data: `gss:${projectId}` }],
      [{ text: 'Назад', callback_data: `gs:${projectId}` }]
    ];

    await bot.editMessageText(resultLines.join('\n'), {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: keyboard }
    });
  } catch (error) {
    logger.error('Share sheet with members error:', error);
    await bot.editMessageText(`❌ ${error.message}`, { chat_id: chatId, message_id: messageId });
  }
}

async function handleSetMemberGoogleEmail(chatId, messageId, data, user) {
  const bot = getBot();
  const [, projectId, memberUserId] = data.split(':');

  try {
    await loadProjectForOwnerAction(projectId, user);
    stateManager.setState(chatId, STATE_TYPES.WAITING_MEMBER_GOOGLE_EMAIL, {
      projectId,
      memberUserId: Number(memberUserId),
      messageId
    });

    await bot.editMessageText('Отправьте Google email участника одним сообщением. На него бот выдаст доступ к таблице проекта.', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: [[{ text: 'Отмена', callback_data: `gss:${projectId}` }]] }
    });
  } catch (error) {
    logger.error('Set member email state error:', error);
    await bot.editMessageText(`❌ ${error.message}`, { chat_id: chatId, message_id: messageId });
  }
}

async function handleRepairGoogleSheet(chatId, messageId, data, user) {
  const bot = getBot();
  const projectId = data.split(':')[1];

  try {
    const project = await loadProjectForOwnerAction(projectId, user);
    const sheet = await projectSheetService.findActiveByProject(projectId);
    if (!sheet?.google_sheet_id) {
      await bot.editMessageText('❌ Таблица не подключена.', { chat_id: chatId, message_id: messageId });
      return;
    }

    await bot.editMessageText('Проверяю доступ и структуру Google таблицы...', {
      chat_id: chatId,
      message_id: messageId
    });

    const result = await googleSheetsService.checkProjectSheet(sheet.google_sheet_id, project.name);
    await projectSheetService.markHealthResult(projectId, {
      success: result.success,
      errorMessage: result.success ? null : result.error
    });

    const text = result.success
      ? `✅ Таблица "${project.name}" в порядке: доступ есть, лист проекта и заголовки проверены.`
      : `❌ Нужно поправить подключение: ${result.error}`;

    await bot.editMessageText(text, {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: [[{ text: 'Назад', callback_data: `gs:${projectId}` }]] }
    });
  } catch (error) {
    logger.error('Repair Google Sheet error:', error);
    await projectSheetService.markHealthResult(projectId, { success: false, errorMessage: error.message });
    await bot.editMessageText(`❌ ${error.message}`, { chat_id: chatId, message_id: messageId });
  }
}

async function handleDisconnectGoogleSheet(chatId, messageId, data, user) {
  const bot = getBot();
  const projectId = data.split(':')[1];

  try {
    await loadProjectForOwnerAction(projectId, user);
    await projectSheetService.disconnect(projectId);
    await bot.editMessageText('✅ Google таблица отключена от проекта. Данные в самой таблице не удалялись.', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: [[{ text: 'Назад к проекту', callback_data: `project_info:${projectId}` }]] }
    });
  } catch (error) {
    logger.error('Disconnect Google Sheet error:', error);
    await bot.editMessageText(`❌ ${error.message}`, { chat_id: chatId, message_id: messageId });
  }
}

async function handleSyncProject(chatId, messageId, data, user) {
  const bot = getBot();
  const projectId = data.split(':')[1];

  try {
    // Get project info
    const project = await projectService.findById(projectId);
    if (!project) {
      await bot.editMessageText('❌ Проект не найден', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    const access = await projectService.hasAccess(projectId, user.id);
    if (!access.access) {
      await bot.editMessageText('❌ У вас нет доступа к этому проекту.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    const projectSheet = await projectSheetService.findActiveByProject(projectId);
    if (!projectSheet?.google_sheet_id) {
      await bot.editMessageText('❌ Проект не подключен к Google Sheets', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Show loading message
    await bot.editMessageText(
      `🔄 Синхронизация проекта "${project.name}"...\n\nПодождите, загружаем данные из Google Sheets.`,
      {
        chat_id: chatId,
        message_id: messageId
      }
    );

    // Perform sync
    const googleSheetsService = require('../../services/googleSheets');
    const result = await googleSheetsService.syncFromGoogleSheets(user.id, projectId);

    // Show result
    let resultText = `✅ Синхронизация завершена!\n\n`;
    resultText += `📋 Проект: ${project.name}\n`;
    resultText += `📊 Загружено записей: ${result.imported}\n`;

    if (result.errors && result.errors.length > 0) {
      resultText += `⚠️ Ошибок: ${result.errors.length}\n\n`;
      if (result.errors.length <= 3) {
        resultText += `Ошибки:\n${result.errors.join('\n')}`;
      } else {
        resultText += `Первые ошибки:\n${result.errors.slice(0, 3).join('\n')}\n...и ещё ${result.errors.length - 3}`;
      }
    }

    await bot.editMessageText(resultText, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [[
          { text: '✅ Готово', callback_data: 'cancel_sync' }
        ]]
      }
    });

  } catch (error) {
    logger.error('Error in handleSyncProject:', error);
    await bot.editMessageText(
      `❌ Ошибка синхронизации\n\n${error.message || 'Неизвестная ошибка'}`,
      {
        chat_id: chatId,
        message_id: messageId,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [[
            { text: '❌ Закрыть', callback_data: 'cancel_sync' }
          ]]
        }
      }
    );
  }
}

async function handleCancelSync(chatId, messageId) {
  const bot = getBot();

  try {
    await bot.deleteMessage(chatId, messageId);
  } catch (error) {
    // If can't delete, just edit the message
    await bot.editMessageText('❌ Синхронизация отменена', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleConnectSheetToProject(chatId, messageId, data, user) {
  const bot = getBot();
  const parts = data.split(':');
  const projectId = parts[1];
  const sheetId = parts[2];

  try {
    if (!sheetId) {
      await handleSelectProjectForConnect(chatId, messageId, `select_project_for_connect:${projectId}`, user);
      return;
    }

    // Get project info
    const project = await projectService.findById(projectId);
    if (!project) {
      await bot.editMessageText('❌ Проект не найден', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    if (project.owner_id !== user.id) {
      await bot.editMessageText('❌ Только владелец проекта может подключать Google таблицу.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    const connectResult = await googleSheetsService.connectToUserSheet(sheetId, user.email);
    if (!connectResult.success) {
      await bot.editMessageText(`❌ ${connectResult.error}`, {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    const healthResult = await googleSheetsService.checkProjectSheet(sheetId, project.name);
    if (!healthResult.success) {
      await bot.editMessageText(`❌ Таблица открывается, но её не удалось подготовить: ${healthResult.error}`, {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    await projectSheetService.upsertConnection(projectId, {
      google_sheet_id: sheetId,
      google_sheet_url: connectResult.sheetUrl,
      connected_by_user_id: user.id,
      status: 'active'
    });

    // Delete the selection message
    try {
      await bot.deleteMessage(chatId, messageId);
    } catch (e) {
      // Ignore if can't delete
    }

    // Clear state and handle connection
    stateManager.clearState(chatId);

    // Import the handleGoogleSheetsConnected function
    const { handleGoogleSheetsConnected } = require('./messages');
    await handleGoogleSheetsConnected(chatId, user.id, project, sheetId);

  } catch (error) {
    logger.error('Error connecting sheet to project:', error);
    await bot.editMessageText(
      '❌ Ошибка подключения таблицы к проекту',
      {
        chat_id: chatId,
        message_id: messageId
      }
    );
  }
}

async function handleCancelConnectSheet(chatId, messageId) {
  const bot = getBot();

  try {
    stateManager.clearState(chatId);
    await bot.deleteMessage(chatId, messageId);
  } catch (error) {
    // If can't delete, just edit the message
    await bot.editMessageText('❌ Подключение отменено', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleSelectProjectForConnect(chatId, messageId, data, user) {
  const bot = getBot();
  const projectId = data.split(':')[1];

  try {
    // Get project info
    const project = await projectService.findById(projectId);
    if (!project) {
      await bot.editMessageText('❌ Проект не найден', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    if (project.owner_id !== user.id) {
      await bot.editMessageText('❌ Только владелец проекта может подключать Google таблицу.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Show instructions for this specific project
    const { stateManager, STATE_TYPES } = require('../../utils/stateManager');
    stateManager.setState(chatId, STATE_TYPES.WAITING_GOOGLE_SHEETS_LINK, { selectedProjectId: projectId });

    const serviceEmail = googleSheetsService.getServiceAccountEmail();
    const emailInstruction = serviceEmail
      ? `3️⃣ Добавьте email: ${serviceEmail}\n`
      : `3️⃣ Добавьте email сервисного аккаунта (см. настройки бота)\n`;

    await bot.editMessageText(
      `🔗 Подключение к проекту "${project.name}"\n\n` +
      `Пошаговая инструкция:\n\n` +
      `1️⃣ Создайте свою таблицу в Google Sheets (или откройте существующую)\n` +
      `2️⃣ Нажмите "Настроить доступ" → "Предоставить доступ"\n` +
      emailInstruction +
      `4️⃣ Установите права: "Редактор"\n` +
      `5️⃣ Скопируйте ссылку или ID таблицы и отправьте мне\n\n` +
      `⚠️ Таблицу проекта подключает владелец. Участникам нужно выдать доступ к этой же таблице.\n\n` +
      `📝 Можно отправить ссылку или только ID (часть после /d/ в ссылке)\n` +
      `Пример: 1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms\n\n` +
      `✨ Отправьте ссылку или ID следующим сообщением!`,
      {
        chat_id: chatId,
        message_id: messageId,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [[
            { text: '❌ Отмена', callback_data: 'cancel_connect' }
          ]]
        }
      }
    );

  } catch (error) {
    logger.error('Error in handleSelectProjectForConnect:', error);
    await bot.editMessageText('❌ Ошибка при выборе проекта', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleCancelConnect(chatId, messageId) {
  const bot = getBot();

  try {
    stateManager.clearState(chatId);
    await bot.deleteMessage(chatId, messageId);
  } catch (error) {
    // If can't delete, just edit the message
    await bot.editMessageText('❌ Подключение отменено', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

// Import shared transaction mapping
const { shortTransactionMap } = require('../../utils/transactionMap');

async function handleProjectSelectionForTransaction(callbackQuery, data) {
  const chatId = callbackQuery.message.chat.id;
  const messageId = callbackQuery.message.message_id;
  const user = callbackQuery.user;
  const bot = getBot();
  const [, projectIndex, shortTransactionId, transactionType] = data.split(':');

  try {
    logger.info(`Project selection: projectIndex=${projectIndex}, shortTransactionId=${shortTransactionId}, transactionType=${transactionType}`);
    logger.info(`Available mappings: ${Array.from(shortTransactionMap.keys()).join(', ')}`);

    // Get stored transaction data using full ID from mapping
    const mappedData = shortTransactionMap.get(shortTransactionId);
    if (!mappedData) {
      logger.error(`No mapping found for shortTransactionId: ${shortTransactionId}`);
      await bot.editMessageText('❌ Данные транзакции истекли. Попробуйте еще раз.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    const { fullTransactionId, projects } = mappedData;

    let transactionData;
    if (transactionType === 'income') {
      transactionData = tempIncomes.get(fullTransactionId);
    } else {
      transactionData = tempExpenses.get(fullTransactionId);
    }

    if (!transactionData) {
      await bot.editMessageText('❌ Данные транзакции истекли. Попробуйте еще раз.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Get selected project by index
    const project = projects[parseInt(projectIndex)];
    if (!project) {
      await bot.editMessageText('❌ Проект не найден.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Update transaction data with project
    transactionData.project_id = project.id;
    transactionData.project_name = project.name;
    logger.info(`📋 Updated transaction data with project: ${project.name} (ID: ${project.id})`);
    logger.info(`📋 Will use fullTransactionId for confirmation keyboard: ${fullTransactionId}`);

    // Clean up mapping
    shortTransactionMap.delete(shortTransactionId);

    // Show confirmation with all data
    const { getExpenseConfirmationKeyboard, getIncomeConfirmationKeyboard } = require('../keyboards/inline');

    if (transactionType === 'income') {
      const confirmationText = `💰 Подтвердите доход:

📝 Описание: ${transactionData.description}
💵 Сумма: ${transactionData.amount} ${transactionData.currency}
📂 Категория: ${transactionData.category}
📅 Дата: ${new Date().toLocaleDateString('ru-RU')}
📋 Проект: ${project.name}

Всё верно?`;

      await bot.editMessageText(confirmationText, {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: getIncomeConfirmationKeyboard(fullTransactionId)
      });
    } else {
      const confirmationText = `💰 Подтвердите расход:

📝 Описание: ${transactionData.description}
💵 Сумма: ${transactionData.amount} ${transactionData.currency}
📂 Категория: ${transactionData.category}
📅 Дата: ${new Date().toLocaleDateString('ru-RU')}
📋 Проект: ${project.name}

Всё верно?`;

      await bot.editMessageText(confirmationText, {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: getExpenseConfirmationKeyboard(fullTransactionId)
      });
    }

  } catch (error) {
    logger.error('Error selecting project for transaction:', error);
    await bot.editMessageText('❌ Ошибка выбора проекта.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleProjectSelectionForSavedTransaction(chatId, messageId, data, user) {
  const bot = getBot();
  const [, projectIndexStr, transactionType, transactionId] = data.split(':');

  try {
    const transaction = await findTransactionByType(transactionType, transactionId);
    if (!(await userCanEditTransaction(transaction, user))) {
      await bot.editMessageText('❌ Транзакция не найдена или недоступна.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    const projects = await projectService.findByUserId(user.id);
    const project = projects[parseInt(projectIndexStr, 10)];
    if (!project) {
      await bot.editMessageText('❌ Проект не найден.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    await updateTransactionAndSheet(transactionType, transactionId, { project_id: project.id });
    stateManager.clearState(chatId);
    await bot.editMessageText(`✅ Проект записи обновлён: ${project.name}`, {
      chat_id: chatId,
      message_id: messageId
    });
  } catch (error) {
    logger.error('Error updating saved transaction project:', error);
    stateManager.clearState(chatId);
    await bot.editMessageText('❌ Ошибка обновления проекта записи.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleCancelTransaction(chatId, messageId, data) {
  const bot = getBot();
  const shortTransactionId = data.split(':')[1];

  // Get full ID from mapping and clean up
  const mappedData = shortTransactionMap.get(shortTransactionId);
  if (mappedData) {
    const { fullTransactionId } = mappedData;
    // Clean up temporary data
    tempExpenses.delete(fullTransactionId);
    tempIncomes.delete(fullTransactionId);
    shortTransactionMap.delete(shortTransactionId);
  }

  await bot.editMessageText('❌ Транзакция отменена.', {
    chat_id: chatId,
    message_id: messageId
  });
}

// Team collaboration handlers
async function handleMakeCollaborative(chatId, messageId, user) {
  const bot = getBot();

  try {
    const projects = await projectService.findByUserId(user.id);
    const ownedProjects = projects.filter(p => p.user_role === 'owner' && !p.is_collaborative);

    if (ownedProjects.length === 0) {
      await bot.editMessageText(
        '📂 У вас нет проектов для превращения в командные.\n\n' +
        'Создайте проект или все ваши проекты уже командные.',
        {
          chat_id: chatId,
          message_id: messageId,
          reply_markup: {
            inline_keyboard: [[{ text: '🔙 Назад', callback_data: 'back_to_team' }]]
          }
        }
      );
      return;
    }

    const keyboard = ownedProjects.map(project => ([{
      text: `📁 ${project.name}`,
      callback_data: `make_collab:${project.id}`
    }]));

    keyboard.push([{ text: '🔙 Назад', callback_data: 'back_to_team' }]);

    await bot.editMessageText(
      'Выберите проект для превращения в командный:',
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: keyboard }
      }
    );
  } catch (error) {
    logger.error('Error in handleMakeCollaborative:', error);
    await bot.editMessageText('❌ Ошибка загрузки проектов', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleMakeProjectCollaborative(chatId, messageId, data, user) {
  const bot = getBot();
  const projectId = data.split(':')[1];

  try {
    const project = await projectService.makeCollaborative(projectId, user.id);

    await bot.editMessageText(
      `✅ Проект "${project.name}" теперь командный!\n\n` +
      '👤 Теперь вы можете приглашать участников в этот проект.',
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: {
          inline_keyboard: [
            [{ text: '👤 Пригласить участника', callback_data: 'invite_member' }],
            [{ text: '🔙 К командной работе', callback_data: 'back_to_team' }]
          ]
        }
      }
    );
  } catch (error) {
    logger.error('Error making project collaborative:', error);
    await bot.editMessageText(`❌ ${error.message}`, {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: {
        inline_keyboard: [[{ text: '🔙 Назад', callback_data: 'make_collaborative' }]]
      }
    });
  }
}

async function handleInviteMember(chatId, messageId, user) {
  const bot = getBot();

  try {
    const projects = await projectService.findByUserId(user.id);
    const collaborativeProjects = projects.filter(p => p.is_collaborative && p.user_role === 'owner');

    if (collaborativeProjects.length === 0) {
      await bot.editMessageText(
        '📂 У вас нет командных проектов.\n\n' +
        'Сначала сделайте проект командным.',
        {
          chat_id: chatId,
          message_id: messageId,
          reply_markup: {
            inline_keyboard: [[{ text: '🔙 Назад', callback_data: 'back_to_team' }]]
          }
        }
      );
      return;
    }

    const keyboard = collaborativeProjects.map(project => ([{
      text: `📁 ${project.name}`,
      callback_data: `invite_to:${project.id}`
    }]));

    keyboard.push([{ text: '🔙 Назад', callback_data: 'back_to_team' }]);

    await bot.editMessageText(
      'Выберите проект для приглашения участника:',
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: keyboard }
      }
    );
  } catch (error) {
    logger.error('Error in handleInviteMember:', error);
    await bot.editMessageText('❌ Ошибка загрузки проектов', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleInviteToProject(chatId, messageId, data, user) {
  const bot = getBot();
  const projectId = data.split(':')[1];

  try {
    const project = await projectService.findById(projectId);

    await bot.editMessageText(
      `👤 Приглашение в проект "${project.name}"\n\n` +
      '🔤 Отправьте username участника (без @)\n' +
      '📨 Или перешлите любое сообщение от этого пользователя\n\n' +
      '💡 Примеры:\n' +
      '• ivan_petrov\n' +
      '• @username (с @)\n' +
      '• Форвард сообщения',
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: {
          inline_keyboard: [
            [{ text: '🔗 Создать ссылку-приглашение', callback_data: `generate_invite:${projectId}` }],
            [{ text: '❌ Отмена', callback_data: 'invite_member' }]
          ]
        }
      }
    );

    // Set state for username input
    stateManager.setState(chatId, 'WAITING_INVITE_USERNAME', { projectId, messageId });

  } catch (error) {
    logger.error('Error in handleInviteToProject:', error);
    await bot.editMessageText(`❌ ${error.message}`, {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleGenerateInvite(chatId, messageId, data, user) {
  const bot = getBot();
  const projectId = data.split(':')[1];

  try {
    const { projectMemberService } = require('../../services/supabase');
    const token = await projectMemberService.generateInviteLink(projectId, user.id);
    const me = await bot.getMe();
    const botUsername = process.env.BOT_USERNAME || me.username;
    const inviteLink = `https://t.me/${botUsername}?start=${token}`;

    await bot.editMessageText(
      `🔗 Ссылка-приглашение создана!\n\n` +
      `Отправьте эту ссылку участнику:\n${inviteLink}\n\n` +
      `⏳ Ссылка действительна 7 дней.`,
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: {
          inline_keyboard: [[{ text: '🔙 Назад', callback_data: 'invite_member' }]]
        }
      }
    );

  } catch (error) {
    logger.error('Error generating invite:', error);
    await bot.editMessageText(`❌ ${error.message}`, {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleManageMembers(chatId, messageId, user) {
  const bot = getBot();

  try {
    const projects = await projectService.findByUserId(user.id);
    const collaborativeProjects = projects.filter(p => p.is_collaborative && p.user_role === 'owner');

    if (collaborativeProjects.length === 0) {
      await bot.editMessageText(
        '📂 У вас нет командных проектов.',
        {
          chat_id: chatId,
          message_id: messageId,
          reply_markup: {
            inline_keyboard: [[{ text: '🔙 Назад', callback_data: 'back_to_team' }]]
          }
        }
      );
      return;
    }

    const keyboard = collaborativeProjects.map(project => ([{
      text: `📁 ${project.name}`,
      callback_data: `show_members:${project.id}`
    }]));

    keyboard.push([{ text: '🔙 Назад', callback_data: 'back_to_team' }]);

    await bot.editMessageText(
      'Выберите проект для управления участниками:',
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: keyboard }
      }
    );
  } catch (error) {
    logger.error('Error in handleManageMembers:', error);
    await bot.editMessageText('❌ Ошибка загрузки проектов', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleShowMembers(chatId, messageId, data, user) {
  const bot = getBot();
  const projectId = data.split(':')[1];

  try {
    const project = await projectService.findById(projectId);
    const members = await projectService.getMembers(projectId);

    let message = `👥 Участники проекта "${project.name}"\n\n`;
    message += `👑 Владелец: @${user.username || user.first_name}\n\n`;

    if (members.length > 0) {
      message += 'Участники:\n';
      for (const member of members) {
        const username = member.user?.username ? `@${member.user.username}` : member.user?.first_name || 'Пользователь';
        message += `• ${username}\n`;
      }
    } else {
      message += 'Пока нет участников.';
    }

    const keyboard = [];

    // Add kick buttons for each member
    for (const member of members) {
      const username = member.user?.username || member.user?.first_name || 'Пользователь';
      keyboard.push([{
        text: `🚫 Исключить ${username}`,
        callback_data: `kick_member:${projectId}:${member.user_id}`
      }]);
    }

    keyboard.push([{ text: '🔙 Назад', callback_data: 'manage_members' }]);

    await bot.editMessageText(message, {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: keyboard }
    });

  } catch (error) {
    logger.error('Error in handleShowMembers:', error);
    await bot.editMessageText(`❌ ${error.message}`, {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleKickMember(chatId, messageId, data, user) {
  const bot = getBot();
  const [, projectId, userId] = data.split(':');

  try {
    await projectMemberService.kick(projectId, parseInt(userId), user.id);

    // Refresh the members list
    await handleShowMembers(chatId, messageId, `show_members:${projectId}`, user);

  } catch (error) {
    logger.error('Error in handleKickMember:', error);
    await bot.editMessageText(`❌ ${error.message}`, {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: {
        inline_keyboard: [[{ text: '🔙 Назад', callback_data: `show_members:${projectId}` }]]
      }
    });
  }
}

async function handleBackToTeam(chatId, messageId, user) {
  const commands = require('./commands');

  // Clear any existing state
  stateManager.clearState(chatId);

  // Call handleTeam with a mock message object
  const mockMsg = {
    chat: { id: chatId },
    user: user
  };

  await commands.handleTeam(mockMsg);

  // Delete the callback message
  const bot = getBot();
  try {
    await bot.deleteMessage(chatId, messageId);
  } catch (error) {
    // Ignore if can't delete
  }
}

// Handle team management for specific project
async function handleManageTeam(chatId, messageId, data, user) {
  const bot = getBot();
  const projectId = data.split(':')[1];

  try {
    const project = await projectService.findById(projectId);

    if (!project) {
      await bot.editMessageText('❌ Проект не найден', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Check if user is owner
    if (project.owner_id !== user.id) {
      await bot.editMessageText('❌ Только владелец проекта может управлять командой', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    const keyboard = [];

    if (project.is_collaborative) {
      // Project is already collaborative - show team management options
      keyboard.push([
        { text: '👤 Пригласить участника', callback_data: `invite_to:${projectId}` }
      ]);
      keyboard.push([
        { text: '👥 Управление участниками', callback_data: `show_members:${projectId}` }
      ]);
    } else {
      // Project is not collaborative - offer to make it collaborative
      keyboard.push([
        { text: '🔄 Сделать проект командным', callback_data: `make_collab:${projectId}` }
      ]);
    }

    keyboard.push([
      { text: '🔙 Назад к проектам', callback_data: 'back_to_projects' }
    ]);

    const statusText = project.is_collaborative ? 'командный' : 'личный';
    await bot.editMessageText(
      `👥 Управление командой\n\n` +
      `📁 Проект: ${project.name}\n` +
      `📊 Статус: ${statusText}\n\n` +
      `Выберите действие:`,
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: keyboard }
      }
    );

  } catch (error) {
    logger.error('Error in handleManageTeam:', error);
    await bot.editMessageText('❌ Ошибка управления командой', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

// Transaction editing handlers
async function handleEditTransaction(chatId, messageId, data, user) {
  const bot = getBot();

  try {
    // Parse callback data: edit_transaction:type:id
    const [, transactionType, transactionId] = data.split(':');

    // Get transaction details
    let transaction;
    if (transactionType === 'expense') {
      transaction = await expenseService.findById(transactionId);
    } else if (transactionType === 'income') {
      transaction = await incomeService.findById(transactionId);
    } else {
      throw new Error('Invalid transaction type');
    }

    if (!(await userCanEditTransaction(transaction, user))) {
      await bot.editMessageText('❌ Транзакция не найдена или недоступна.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Get project name
    const project = await projectService.findById(transaction.project_id);

    const emoji = transactionType === 'expense' ? '📤' : '📥';
    const dateField = transactionType === 'expense' ? transaction.expense_date : transaction.income_date;
    const date = new Date(dateField).toLocaleDateString('ru-RU');

    const editText = `${emoji} Редактирование транзакции

📝 Описание: ${transaction.description}
💵 Сумма: ${transaction.amount} ${transaction.currency}
🏷️ Категория: ${transaction.category}
📂 Проект: ${project?.name || 'Неизвестно'}
📅 Дата: ${date}

Что хотите изменить?`;

    await bot.editMessageText(editText, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'Markdown',
      reply_markup: getTransactionEditKeyboard(transactionId, transactionType)
    });

  } catch (error) {
    logger.error('Error in handleEditTransaction:', error);
    await bot.editMessageText('❌ Ошибка загрузки транзакции.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleCancelEdit(chatId, messageId, user) {
  const bot = getBot();

  try {
    await bot.editMessageText('✅ Редактирование отменено.', {
      chat_id: chatId,
      message_id: messageId
    });
  } catch (error) {
    logger.error('Error in handleCancelEdit:', error);
  }
}

// Edit transaction amount
async function handleEditTransactionAmount(chatId, messageId, data, user) {
  const bot = getBot();

  logger.info(`🔧 handleEditTransactionAmount called: chatId=${chatId}, data="${data}", messageId=${messageId}`);

  try {
    const [, transactionType, transactionId] = data.split(':');
    logger.info(`🔧 Parsed data: transactionType=${transactionType}, transactionId=${transactionId}`);

    const transaction = await findTransactionByType(transactionType, transactionId);
    if (!(await userCanEditTransaction(transaction, user))) {
      await bot.editMessageText('❌ Транзакция не найдена или недоступна.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Set state for editing amount
    logger.info(`🔧 Setting state EDITING_TRANSACTION_AMOUNT for chatId: ${chatId}, transactionId: ${transactionId}, type: ${transactionType}`);
    stateManager.setState(chatId, STATE_TYPES.EDITING_TRANSACTION_AMOUNT, {
      transactionType,
      transactionId,
      messageId
    });
    logger.info(`✅ State set successfully for chatId: ${chatId}`);

    await bot.editMessageText(
      '💵 Редактирование суммы\n\nВведите новую сумму (только число):',
      {
        chat_id: chatId,
        message_id: messageId,
        parse_mode: 'Markdown'
      }
    );

  } catch (error) {
    logger.error('Error in handleEditTransactionAmount:', error);
    await bot.editMessageText('❌ Ошибка редактирования суммы.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

// Edit transaction description
async function handleEditTransactionDescription(chatId, messageId, data, user) {
  const bot = getBot();

  try {
    const [, transactionType, transactionId] = data.split(':');

    const transaction = await findTransactionByType(transactionType, transactionId);
    if (!(await userCanEditTransaction(transaction, user))) {
      await bot.editMessageText('❌ Транзакция не найдена или недоступна.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    stateManager.setState(chatId, STATE_TYPES.EDITING_TRANSACTION_DESCRIPTION, {
      transactionType,
      transactionId,
      messageId
    });

    await bot.editMessageText(
      '📝 Редактирование описания\n\nВведите новое описание транзакции:',
      {
        chat_id: chatId,
        message_id: messageId,
        parse_mode: 'Markdown'
      }
    );

  } catch (error) {
    logger.error('Error in handleEditTransactionDescription:', error);
    await bot.editMessageText('❌ Ошибка редактирования описания.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

// Edit transaction category
async function handleEditTransactionCategory(chatId, messageId, data, user) {
  const bot = getBot();

  try {
    const [, transactionType, transactionId] = data.split(':');

    // Get current transaction to show category options
    let transaction;
    if (transactionType === 'expense') {
      transaction = await expenseService.findById(transactionId);
    } else {
      transaction = await incomeService.findById(transactionId);
    }

    if (!(await userCanEditTransaction(transaction, user))) {
      await bot.editMessageText('❌ Транзакция не найдена.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Set state for category editing
    stateManager.setState(chatId, STATE_TYPES.EDITING_TRANSACTION_CATEGORY, {
      transactionType,
      transactionId,
      messageId
    });

    let customCategories = [];
    if (transactionType === 'expense') {
      try {
        customCategories = await customCategoryService.findByUserId(user.id);
      } catch (error) {
        logger.error('Error loading custom categories:', error);
      }
    }

    let keyboard;
    if (transactionType === 'expense') {
      const { DEFAULT_CATEGORIES } = require('../../config/constants');
      const categories = [...DEFAULT_CATEGORIES, ...customCategories.map(c => `${c.emoji} ${c.name}`)];
      const rows = [];
      for (let i = 0; i < categories.length; i += 2) {
        const row = [{ text: categories[i], callback_data: `set_category:${transactionId}:${i}` }];
        if (categories[i + 1]) {
          row.push({ text: categories[i + 1], callback_data: `set_category:${transactionId}:${i + 1}` });
        }
        rows.push(row);
      }
      rows.push([{ text: '❌ Отмена', callback_data: 'cancel_edit' }]);
      keyboard = { inline_keyboard: rows };
    } else {
      const { INCOME_CATEGORIES } = require('../../config/constants');
      const rows = [];
      for (let i = 0; i < INCOME_CATEGORIES.length; i += 2) {
        const row = [{ text: INCOME_CATEGORIES[i], callback_data: `set_income_category:${transactionId}:${i}` }];
        if (INCOME_CATEGORIES[i + 1]) {
          row.push({ text: INCOME_CATEGORIES[i + 1], callback_data: `set_income_category:${transactionId}:${i + 1}` });
        }
        rows.push(row);
      }
      rows.push([{ text: '❌ Отмена', callback_data: 'cancel_edit' }]);
      keyboard = { inline_keyboard: rows };
    }

    await bot.editMessageText(
      '🏷️ Выберите новую категорию:',
      {
        chat_id: chatId,
        message_id: messageId,
        parse_mode: 'Markdown',
        reply_markup: keyboard
      }
    );

  } catch (error) {
    logger.error('Error in handleEditTransactionCategory:', error);
    await bot.editMessageText('❌ Ошибка редактирования категории.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

// Edit transaction project
async function handleEditTransactionProject(chatId, messageId, data, user) {
  const bot = getBot();

  try {
    const [, transactionType, transactionId] = data.split(':');

    const transaction = await findTransactionByType(transactionType, transactionId);
    if (!(await userCanEditTransaction(transaction, user))) {
      await bot.editMessageText('❌ Транзакция не найдена или недоступна.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Get user's projects
    const projects = await projectService.findByUserId(user.id);

    if (projects.length === 0) {
      await bot.editMessageText('❌ У вас нет проектов для перемещения транзакции.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Set state for project editing
    stateManager.setState(chatId, STATE_TYPES.EDITING_TRANSACTION_PROJECT, {
      transactionType,
      transactionId,
      messageId
    });

    const rows = projects.map((project, index) => ([{
      text: `📋 ${project.name}`,
      callback_data: `tx_project:${index}:${transactionType}:${transactionId}`
    }]));
    rows.push([{ text: '❌ Отмена', callback_data: 'cancel_edit' }]);
    const keyboard = { inline_keyboard: rows };

    await bot.editMessageText(
      '📂 Выберите новый проект:',
      {
        chat_id: chatId,
        message_id: messageId,
        parse_mode: 'Markdown',
        reply_markup: keyboard
      }
    );

  } catch (error) {
    logger.error('Error in handleEditTransactionProject:', error);
    await bot.editMessageText('❌ Ошибка редактирования проекта.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

// Delete transaction
/** Кнопка «📅 Дата»: просим написать дату и ждём её текстом. */
async function handleEditTransactionDate(chatId, messageId, data, user) {
  const bot = getBot();

  try {
    const [, transactionType, transactionId] = data.split(':');
    const transaction = await findTransactionByType(transactionType, transactionId);

    if (!(await userCanEditTransaction(transaction, user))) {
      await bot.editMessageText('❌ Запись не найдена или недоступна.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    stateManager.setState(chatId, STATE_TYPES.EDITING_TRANSACTION_DATE, {
      transactionType,
      transactionId
    }, 15);

    const currentDate = transactionType === 'expense' ? transaction.expense_date : transaction.income_date;
    await bot.editMessageText([
      `📅 Текущая дата: ${currentDate}`,
      '',
      'Напишите новую: «28 ноября», «28.11», «вчера» или «2026-11-28».'
    ].join('\n'), {
      chat_id: chatId,
      message_id: messageId
    });
  } catch (error) {
    logger.error('Error starting date edit:', error);
  }
}

/**
 * «✏️ Исправить» под автосохранённой записью агента: раскрывает обычное меню
 * правки сохранённой транзакции. Своей логики правки не содержит — только
 * показывает существующую клавиатуру, поэтому править нечего в двух местах.
 */
async function handleFixTransaction(chatId, messageId, data, user) {
  const bot = getBot();

  try {
    const [, transactionType, transactionId] = data.split(':');
    const transaction = await findTransactionByType(transactionType, transactionId);

    if (!(await userCanEditTransaction(transaction, user))) {
      await bot.editMessageText('❌ Запись не найдена или недоступна.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    await bot.editMessageReplyMarkup(
      getTransactionEditKeyboard(transactionId, transactionType),
      { chat_id: chatId, message_id: messageId }
    );
  } catch (error) {
    logger.error('Error opening fix menu:', error);
  }
}

async function handleDeleteTransaction(chatId, messageId, data, user) {
  const bot = getBot();

  try {
    const [, transactionType, transactionId] = data.split(':');

    // Get transaction details for confirmation
    let transaction;
    if (transactionType === 'expense') {
      transaction = await expenseService.findById(transactionId);
    } else {
      transaction = await incomeService.findById(transactionId);
    }

    if (!(await userCanEditTransaction(transaction, user))) {
      await bot.editMessageText('❌ Транзакция не найдена.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Show confirmation
    const emoji = transactionType === 'expense' ? '📤' : '📥';
    const confirmText = `🗑️ Удаление транзакции

${emoji} ${transaction.description}
💵 ${transaction.amount} ${transaction.currency}
🏷️ ${transaction.category}

⚠️ Вы уверены, что хотите удалить эту транзакцию? Это действие нельзя отменить.`;

    const keyboard = {
      inline_keyboard: [
        [
          { text: '✅ Да, удалить', callback_data: `confirm_delete:${transactionType}:${transactionId}` },
          { text: '❌ Отмена', callback_data: 'cancel_edit' }
        ]
      ]
    };

    await bot.editMessageText(confirmText, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'Markdown',
      reply_markup: keyboard
    });

  } catch (error) {
    logger.error('Error in handleDeleteTransaction:', error);
    await bot.editMessageText('❌ Ошибка удаления транзакции.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

// Confirm delete transaction
async function handleConfirmDelete(chatId, messageId, data, user) {
  const bot = getBot();

  try {
    const [, transactionType, transactionId] = data.split(':');

    // Get transaction details
    let transaction;
    if (transactionType === 'expense') {
      transaction = await expenseService.findById(transactionId);
    } else {
      transaction = await incomeService.findById(transactionId);
    }

    if (!(await userCanEditTransaction(transaction, user))) {
      await bot.editMessageText('❌ Транзакция не найдена.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Delete from database
    if (transactionType === 'expense') {
      await expenseService.delete(transactionId, user.id);
    } else {
      await incomeService.delete(transactionId, user.id);
    }

    // Update Google Sheets if connected
    try {
      if (transaction.project_id) {
        await googleSheetsService.deleteTransactionFromSheet(transaction, transaction.project_id, transactionType);
      }
    } catch (sheetsError) {
      logger.warn('Failed to delete from Google Sheets:', sheetsError);
    }

    const emoji = transactionType === 'expense' ? '📤' : '📥';
    await bot.editMessageText(
      `✅ Транзакция удалена\n\n${emoji} ${transaction.description}\n💵 ${transaction.amount} ${transaction.currency}`,
      {
        chat_id: chatId,
        message_id: messageId
      }
    );

  } catch (error) {
    logger.error('Error in handleConfirmDelete:', error);
    await bot.editMessageText('❌ Ошибка удаления транзакции.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

// Handle edit from analytics button
async function handleEditFromAnalytics(chatId, messageId, data, user) {
  const bot = getBot();

  try {
    // Extract limit from callback data: edit_from_analytics:15
    const [, limit] = data.split(':');
    const numLimit = parseInt(limit) || 3;

    // Clear any active states
    stateManager.clearState(chatId);

    const editLimit = 20;
    const actualLimit = Math.min(numLimit, editLimit);

    // Get recent transactions
    const recentTransactions = await transactionService.getRecentTransactions(user.id, actualLimit);

    if (recentTransactions.length === 0) {
      await bot.editMessageText(
        '📝 У вас пока нет транзакций для редактирования.\n\n💡 Добавьте несколько трат или доходов, чтобы потом их можно было изменить.',
        {
          chat_id: chatId,
          message_id: messageId
        }
      );
      return;
    }

    const keyboard = getRecentTransactionsKeyboard(recentTransactions);

    let message = `✏️ Редактирование транзакций\n\nПоказано последних записей: ${recentTransactions.length}`;

    message += '\n\nВыберите транзакцию для редактирования:';

    await bot.editMessageText(message, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'Markdown',
      reply_markup: keyboard
    });

  } catch (error) {
    logger.error('Error in handleEditFromAnalytics:', error);
    await bot.editMessageText('❌ Ошибка загрузки транзакций. Попробуйте позже.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

// Show detailed project information and management options
// Set the user's default project. Transactions whose text matches no project
// keyword land here instead of always defaulting to "Личные траты".
async function handleSetDefaultProject(chatId, messageId, data, user) {
  const bot = getBot();

  try {
    const projectId = data.split(':')[1];
    const project = await projectService.findById(projectId);

    if (!project) {
      await bot.editMessageText('❌ Проект не найден.', { chat_id: chatId, message_id: messageId });
      return;
    }

    // Verify the user has access to this project.
    let hasAccess = project.owner_id === user.id;
    if (!hasAccess) {
      const member = await projectMemberService.findByProjectAndUser(projectId, user.id);
      hasAccess = !!member;
    }
    if (!hasAccess) {
      await bot.editMessageText('❌ У вас нет доступа к этому проекту.', { chat_id: chatId, message_id: messageId });
      return;
    }

    await userService.setDefaultProject(user.id, projectId);
    // Keep the in-memory user object in sync so the refreshed card is correct.
    user.default_project_id = projectId;

    await bot.editMessageText(
      `⭐ Проект "${project.name}" теперь по умолчанию.\n\n` +
      `Все траты без совпадения по ключевым словам будут попадать сюда.`,
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: [[
          { text: '🔙 Назад к проекту', callback_data: `project_info:${projectId}` }
        ]] }
      }
    );
  } catch (error) {
    logger.error('Error setting default project:', error);
    await bot.editMessageText('❌ Не удалось установить проект по умолчанию.', { chat_id: chatId, message_id: messageId });
  }
}

async function handleProjectInfo(chatId, messageId, data, user) {
  const bot = getBot();

  try {
    const projectId = data.split(':')[1];
    const project = await projectService.findById(projectId);

    if (!project) {
      await bot.editMessageText('❌ Проект не найден.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Check if user has access to this project
    if (project.owner_id !== user.id) {
      const isMember = await projectMemberService.findByProjectAndUser(projectId, user.id);
      if (!isMember) {
        await bot.editMessageText('❌ У вас нет доступа к этому проекту.', {
          chat_id: chatId,
          message_id: messageId
        });
        return;
      }
    }

    // Get project statistics
    const [expenseStats, incomeStats, memberCount] = await Promise.all([
      expenseService.getProjectStats(projectId),
      incomeService.getProjectStats(projectId),
      projectMemberService.getMemberCount(projectId)
    ]);

    const totalExpenses = expenseStats.total || 0;
    const totalIncomes = incomeStats.total || 0;
    const expenseCount = expenseStats.count || 0;
    const incomeCount = incomeStats.count || 0;
    const balance = totalIncomes - totalExpenses;

    const balanceEmoji = balance >= 0 ? '📈' : '📉';
    const balanceText = balance >= 0 ? `+${balance.toFixed(2)}` : balance.toFixed(2);

    const infoText = `📊 Проект: ${project.name}

📈 Статистика:
• 💸 Расходы: ${totalExpenses.toFixed(2)} (${expenseCount} записей)
• 💰 Доходы: ${totalIncomes.toFixed(2)} (${incomeCount} записей)
• ${balanceEmoji} Баланс: ${balanceText}

👥 Участники: ${memberCount} чел.
📅 Создан: ${new Date(project.created_at).toLocaleDateString('ru-RU')}

Выберите действие:`;

    const isOwner = project.owner_id === user.id;
    const isDefault = user.default_project_id === projectId;
    const keyboard = [
      [{ text: '📝 Последние записи', callback_data: `project_transactions:${projectId}` }]
    ];

    // Default-project toggle: transactions with no keyword match go here.
    keyboard.push([{
      text: isDefault ? '⭐ Проект по умолчанию (выбран)' : '⭐ Сделать проектом по умолчанию',
      callback_data: `set_default_project:${projectId}`
    }]);

    if (isOwner) {
      keyboard.push([{ text: '⚙️ Настройки проекта', callback_data: `project_settings:${projectId}` }]);
    }

    if (project.google_sheet_id) {
      keyboard.push([{ text: '🔄 Синхронизация с Sheets', callback_data: `sync_project:${projectId}` }]);
    }

    keyboard.push([{ text: '📤 Экспорт данных', callback_data: `export_project:${projectId}` }]);
    keyboard.push([{ text: '🔙 Назад', callback_data: 'back_to_projects' }]);

    await bot.editMessageText(infoText, {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: keyboard }
    });

  } catch (error) {
    logger.error('Error showing project info:', error);
    await bot.editMessageText('❌ Ошибка загрузки информации о проекте.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleExportProject(chatId, messageId, data, user) {
  const bot = getBot();

  try {
    const projectId = data.split(':')[1];
    const project = await projectService.findById(projectId);

    if (!project) {
      await bot.editMessageText('❌ Проект не найден.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Check if user has access to this project
    if (project.owner_id !== user.id) {
      const isMember = await projectMemberService.findByProjectAndUser(projectId, user.id);
      if (!isMember) {
        await bot.editMessageText('❌ У вас нет доступа к этому проекту.', {
          chat_id: chatId,
          message_id: messageId
        });
        return;
      }
    }

    // Show export format selection
    const keyboard = [
      [
        { text: '📊 Excel (.xlsx)', callback_data: `export_format:xlsx:${projectId}` },
        { text: '📄 CSV', callback_data: `export_format:csv:${projectId}` }
      ],
      [
        { text: '🔙 Назад к проекту', callback_data: `project_info:${projectId}` }
      ]
    ];

    await bot.editMessageText(
      `📤 Экспорт данных проекта "${project.name}"\n\nВыберите формат файла:`,
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: keyboard }
      }
    );

  } catch (error) {
    logger.error('Error in handleExportProject:', error);
    await bot.editMessageText('❌ Ошибка при экспорте данных.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleProjectTransactions(chatId, messageId, data, user) {
  const bot = getBot();

  try {
    const projectId = data.split(':')[1];
    const project = await projectService.findById(projectId);

    if (!project) {
      await bot.editMessageText('❌ Проект не найден.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Check if user has access to this project
    if (project.owner_id !== user.id) {
      const isMember = await projectMemberService.findByProjectAndUser(projectId, user.id);
      if (!isMember) {
        await bot.editMessageText('❌ У вас нет доступа к этому проекту.', {
          chat_id: chatId,
          message_id: messageId
        });
        return;
      }
    }

    // Get recent transactions for this project
    const [expenses, incomes] = await Promise.all([
      expenseService.findByProject(projectId, 10, 0),
      incomeService.findByProject(projectId, 10, 0)
    ]);

    // Combine and sort by date
    const allTransactions = [
      ...expenses.map(e => ({ ...e, type: 'expense', date: e.expense_date })),
      ...incomes.map(i => ({ ...i, type: 'income', date: i.income_date }))
    ].sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 10);

    if (allTransactions.length === 0) {
      await bot.editMessageText(
        `📝 Последние записи проекта "${project.name}"\n\n❌ Записи не найдены.`,
        {
          chat_id: chatId,
          message_id: messageId,
          reply_markup: {
            inline_keyboard: [[{ text: '🔙 Назад к проекту', callback_data: `project_info:${projectId}` }]]
          }
        }
      );
      return;
    }

    let message = `📝 Последние записи проекта "${project.name}":\n\n`;

    allTransactions.forEach((transaction, index) => {
      const emoji = transaction.type === 'expense' ? '📤' : '📥';
      const date = new Date(transaction.date).toLocaleDateString('ru-RU');
      message += `${index + 1}. ${emoji} ${transaction.description}\n`;
      message += `   💰 ${transaction.amount} ${transaction.currency}\n`;
      message += `   📅 ${date}\n\n`;
    });

    const keyboard = [
      [{ text: '✏️ Редактировать записи', callback_data: `edit_project_transactions:${projectId}` }],
      [{ text: '🔙 Назад к проекту', callback_data: `project_info:${projectId}` }]
    ];

    await bot.editMessageText(message, {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: keyboard }
    });

  } catch (error) {
    logger.error('Error in handleProjectTransactions:', error);
    await bot.editMessageText('❌ Ошибка загрузки записей проекта.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleEditProjectTransactions(chatId, messageId, data, user) {
  const bot = getBot();

  try {
    const projectId = data.split(':')[1];
    const access = await projectService.hasAccess(projectId, user.id);
    if (!access.access) {
      await bot.editMessageText('❌ У вас нет доступа к этому проекту.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Get project transactions
    const expenses = await expenseService.findByProject(projectId, 100, 0);
    const incomes = await incomeService.findByProject(projectId, 100, 0);

    // Combine and sort by date
    const allTransactions = [
      ...expenses.map(e => ({ ...e, type: 'expense', date: e.expense_date })),
      ...incomes.map(i => ({ ...i, type: 'income', date: i.income_date }))
    ].sort((a, b) => new Date(b.date) - new Date(a.date));

    const editLimit = 20;
    const limitedTransactions = allTransactions.slice(0, editLimit);

    if (limitedTransactions.length === 0) {
      await bot.editMessageText('📝 В этом проекте пока нет записей.', {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: {
          inline_keyboard: [[
            { text: '🔙 Назад к проекту', callback_data: `project_info:${projectId}` }
          ]]
        }
      });
      return;
    }

    const keyboard = getRecentTransactionsKeyboard(limitedTransactions);

    let message = `✏️ Редактирование записей проекта\n\nПоказано последних записей: ${limitedTransactions.length}`;

    message += '\n\nВыберите транзакцию для редактирования:';

    await bot.editMessageText(message, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'Markdown',
      reply_markup: keyboard
    });

  } catch (error) {
    logger.error('Error in handleEditProjectTransactions:', error);
    await bot.editMessageText('❌ Ошибка загрузки записей для редактирования.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleProjectSettings(chatId, messageId, data, user) {
  const bot = getBot();

  try {
    const projectId = data.split(':')[1];
    const project = await projectService.findById(projectId);

    if (!project) {
      await bot.editMessageText('❌ Проект не найден.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Check if user is owner
    if (project.owner_id !== user.id) {
      await bot.editMessageText('❌ Только владелец проекта может изменять настройки.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    const settingsText = `⚙️ Настройки проекта "${project.name}"\n\nВыберите действие:`;

    const keyboard = [
      [{ text: '✏️ Изменить название', callback_data: `edit_project_name:${projectId}` }],
      [{ text: '🔍 Ключевые слова', callback_data: `edit_project_keywords:${projectId}` }],
      [{ text: '👥 Управление командой', callback_data: `manage_team:${projectId}` }],
      [{ text: '🔗 Google Sheets', callback_data: `gs:${projectId}` }],
      [{ text: '🗑️ Удалить проект', callback_data: `delete_project:${projectId}` }],
      [{ text: '🔙 Назад к проекту', callback_data: `project_info:${projectId}` }]
    ];

    await bot.editMessageText(settingsText, {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: keyboard }
    });

  } catch (error) {
    logger.error('Error in handleProjectSettings:', error);
    await bot.editMessageText('❌ Ошибка загрузки настроек проекта.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleExportFormat(chatId, messageId, data, user) {
  const bot = getBot();

  try {
    const [, format, projectId] = data.split(':');
    const project = await projectService.findById(projectId);

    if (!project) {
      await bot.editMessageText('❌ Проект не найден.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    // Check if user has access to this project
    if (project.owner_id !== user.id) {
      const isMember = await projectMemberService.findByProjectAndUser(projectId, user.id);
      if (!isMember) {
        await bot.editMessageText('❌ У вас нет доступа к этому проекту.', {
          chat_id: chatId,
          message_id: messageId
        });
        return;
      }
    }

    // Show period selection
    const keyboard = [
      [{ text: '📅 Сегодня', callback_data: `export_period:${format}:${projectId}:today` }],
      [{ text: '📅 Последние 7 дней', callback_data: `export_period:${format}:${projectId}:week` }],
      [{ text: '📅 Последние 30 дней', callback_data: `export_period:${format}:${projectId}:month` }],
      [{ text: '📅 Указать период', callback_data: `export_period:${format}:${projectId}:custom` }],
      [{ text: '🔙 Назад к экспорту', callback_data: `export_project:${projectId}` }]
    ];

    const formatName = format === 'xlsx' ? 'Excel (.xlsx)' : 'CSV';
    await bot.editMessageText(
      `📊 Экспорт в формате ${formatName}\n\nВыберите период для экспорта:`,
      {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: keyboard }
      }
    );

  } catch (error) {
    logger.error('Error in handleExportFormat:', error);
    await bot.editMessageText('❌ Ошибка при выборе формата экспорта.', {
      chat_id: chatId,
      message_id: messageId
    });
  }
}

async function handleAnalyticsProject(chatId, messageId, data, user) {
  const bot = getBot();

  try {
    // Parse callback data: analytics_project:projectIndex|all:questionId
    const parts = data.split(':');
    const projectIndex = parts[1]; // 'all' or project index
    const questionId = parts[2];

    // Get cached data
    const { analyticsQuestionsCache } = require('./messages');
    const cachedData = analyticsQuestionsCache.get(questionId);

    if (!cachedData) {
      await bot.editMessageText('❌ Сессия истекла. Пожалуйста, задайте вопрос снова.', {
        chat_id: chatId,
        message_id: messageId
      });
      return;
    }

    const { question, projects } = cachedData;

    // Get actual project ID from cached projects array
    let projectId = null;
    if (projectIndex !== 'all') {
      const index = parseInt(projectIndex);
      if (projects[index]) {
        projectId = projects[index].id;
      }
    }

    // Delete the project selection message
    await bot.deleteMessage(chatId, messageId);

    // Show processing message
    await bot.sendMessage(chatId, '🧠 Анализирую ваши расходы...');

    // Call analytics service with project filter
    const analysis = await analyticsService.askAIAnalytics(user.id, question, projectId);

    // Check if this looks like a request for recent transactions list
    const isTransactionListRequest = /последние\s+\d+|показать?.*последние|список.*транзакций|все.*транзакции/i.test(question);

    if (isTransactionListRequest) {
      // Extract number from question for edit button
      const numberMatch = question.match(/(\d+)/);
      const limit = numberMatch ? Math.min(parseInt(numberMatch[1]), 20) : 3;

      const keyboard = {
        inline_keyboard: [[
          { text: '✏️ Редактировать эти записи', callback_data: `edit_from_analytics:${limit}` }
        ]]
      };

      await bot.sendMessage(chatId, analysis, { reply_markup: keyboard });
    } else {
      await bot.sendMessage(chatId, analysis);
    }

    // Clean up cache after successful use
    analyticsQuestionsCache.delete(questionId);

  } catch (error) {
    logger.error('Analytics project selection error:', error);
    await bot.sendMessage(chatId, `❌ ${error.message || 'Не удалось проанализировать расходы.'}`);
  }
}

module.exports = {
  handleCallback,
  // Экспортируются для пути агента: он переиспользует существующее сохранение
  // (Google Sheets, уведомления участникам, недельные ориентиры), а не повторяет его.
  handleSaveExpense,
  handleSaveIncome
};
