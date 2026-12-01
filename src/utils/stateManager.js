const logger = require('./logger');

class StateManager {
  constructor() {
    this.states = new Map(); // chatId -> { type, data, expires }
    this.cleanup();
  }

  // Set user state
  setState(chatId, type, data = {}, ttlMinutes = 10) {
    const expires = Date.now() + (ttlMinutes * 60 * 1000);
    this.states.set(chatId, {
      type,
      data,
      expires
    });
    logger.info(`State set: ${chatId} -> ${type}`);
  }

  // Get user state
  getState(chatId) {
    const state = this.states.get(chatId);
    if (!state) return null;
    
    if (Date.now() > state.expires) {
      this.states.delete(chatId);
      logger.info(`State expired: ${chatId}`);
      return null;
    }
    
    return state;
  }

  // Clear user state
  clearState(chatId) {
    const deleted = this.states.delete(chatId);
    if (deleted) {
      logger.info(`State cleared: ${chatId}`);
    }
    return deleted;
  }

  // Check if user has specific state
  hasState(chatId, type = null) {
    const state = this.getState(chatId);
    if (!state) return false;
    return type ? state.type === type : true;
  }

  // Update state data
  updateStateData(chatId, newData) {
    const state = this.getState(chatId);
    if (!state) return false;
    
    state.data = { ...state.data, ...newData };
    logger.info(`State updated: ${chatId}`);
    return true;
  }

  // Cleanup expired states every 5 minutes
  cleanup() {
    setInterval(() => {
      const now = Date.now();
      let cleanedCount = 0;
      
      for (const [chatId, state] of this.states.entries()) {
        if (now > state.expires) {
          this.states.delete(chatId);
          cleanedCount++;
        }
      }
      
      if (cleanedCount > 0) {
        logger.info(`Cleaned up ${cleanedCount} expired states`);
      }
    }, 5 * 60 * 1000); // 5 minutes
  }

  // Get stats
  getStats() {
    return {
      totalStates: this.states.size,
      stateTypes: Array.from(this.states.values()).reduce((acc, state) => {
        acc[state.type] = (acc[state.type] || 0) + 1;
        return acc;
      }, {})
    };
  }
}

// State types constants
const STATE_TYPES = {
  WAITING_EXPENSE_DESCRIPTION: 'WAITING_EXPENSE_DESCRIPTION',
  WAITING_CUSTOM_CATEGORY: 'WAITING_CUSTOM_CATEGORY',
  WAITING_PROJECT_NAME: 'WAITING_PROJECT_NAME',
  WAITING_PROJECT_NAME_SIMPLE: 'WAITING_PROJECT_NAME_SIMPLE',
  WAITING_PROJECT_NAME_EDIT: 'WAITING_PROJECT_NAME_EDIT',
  WAITING_PROJECT_NAME_EXISTING_SHEET: 'WAITING_PROJECT_NAME_EXISTING_SHEET',
  WAITING_PROJECT_NAME_NEW_SHEET: 'WAITING_PROJECT_NAME_NEW_SHEET',
  WAITING_CUSTOM_AMOUNT: 'WAITING_CUSTOM_AMOUNT',
  WAITING_PROJECT_KEYWORDS: 'WAITING_PROJECT_KEYWORDS',
  WAITING_PROJECT_KEYWORDS_EDIT: 'WAITING_PROJECT_KEYWORDS_EDIT',
  WAITING_GOOGLE_SHEETS_LINK: 'WAITING_GOOGLE_SHEETS_LINK',
  WAITING_CATEGORY_NAME: 'WAITING_CATEGORY_NAME',
  WAITING_CATEGORY_EMOJI: 'WAITING_CATEGORY_EMOJI',
  WAITING_CATEGORY_KEYWORDS: 'WAITING_CATEGORY_KEYWORDS',
  WAITING_CATEGORY_NAME_EDIT: 'WAITING_CATEGORY_NAME_EDIT',
  WAITING_CATEGORY_EMOJI_EDIT: 'WAITING_CATEGORY_EMOJI_EDIT',
  WAITING_CATEGORY_KEYWORDS_EDIT: 'WAITING_CATEGORY_KEYWORDS_EDIT',
  WAITING_CUSTOM_EXPORT_DATES: 'WAITING_CUSTOM_EXPORT_DATES',
  WAITING_PROJECT_SELECTION_FOR_SHEETS: 'WAITING_PROJECT_SELECTION_FOR_SHEETS',
  EDITING_INCOME_AMOUNT: 'EDITING_INCOME_AMOUNT',
  EDITING_INCOME_DESCRIPTION: 'EDITING_INCOME_DESCRIPTION',
  WAITING_INVITE_USERNAME: 'WAITING_INVITE_USERNAME',
  WAITING_MEMBER_GOOGLE_EMAIL: 'WAITING_MEMBER_GOOGLE_EMAIL',
  WAITING_MEMBER_PROJECT_KEYWORDS: 'WAITING_MEMBER_PROJECT_KEYWORDS',
  EDITING_TRANSACTION_AMOUNT: 'EDITING_TRANSACTION_AMOUNT',
  EDITING_TRANSACTION_DESCRIPTION: 'EDITING_TRANSACTION_DESCRIPTION',
  EDITING_TRANSACTION_CATEGORY: 'EDITING_TRANSACTION_CATEGORY',
  EDITING_TRANSACTION_PROJECT: 'EDITING_TRANSACTION_PROJECT',
  FB_ONBOARDING: 'FB_ONBOARDING',
  FB_LIST_ADD: 'FB_LIST_ADD',
  FB_LIST_EDIT: 'FB_LIST_EDIT',
  FB_FLOATING_AMOUNT: 'FB_FLOATING_AMOUNT',
  FB_POSTPONE_DATE: 'FB_POSTPONE_DATE',
  FB_DEBT_TOPUP: 'FB_DEBT_TOPUP',
  FB_WEEKLY_GUIDE_ADD: 'FB_WEEKLY_GUIDE_ADD',
  FB_WEEKLY_GUIDE_EDIT: 'FB_WEEKLY_GUIDE_EDIT',
  FB_CONFIRM_DELETE: 'FB_CONFIRM_DELETE',
  // Импорт операций из файла: ждём дату проведения.
  IMPORT_WAITING_DATE: 'IMPORT_WAITING_DATE',
  // Правка даты у сохранённой записи.
  EDITING_TRANSACTION_DATE: 'EDITING_TRANSACTION_DATE',
  // Inter-project transfer wizard.
  // Data carried: { sourceProjectId, targetProjectId, currency, sourceName, targetName, amount, comment }
  TRANSFER_PICK_SOURCE: 'TRANSFER_PICK_SOURCE',
  TRANSFER_PICK_TARGET: 'TRANSFER_PICK_TARGET',
  TRANSFER_AMOUNT: 'TRANSFER_AMOUNT',
  TRANSFER_COMMENT: 'TRANSFER_COMMENT'
};

const stateManager = new StateManager();

module.exports = {
  stateManager,
  STATE_TYPES
};
