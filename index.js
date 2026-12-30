import {
  saveMetadata,
  saveSettingsDebounced,
  saveChatConditional,
  updateMessageBlock,
  eventSource,
  event_types,
} from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import {
  world_names,
  loadWorldInfo,
  saveWorldInfo,
  createNewWorldInfo,
  createWorldInfoEntry,
  updateWorldInfoList,
  reloadEditor,
} from '../../../world-info.js';
import { callGenericPopup, POPUP_TYPE } from '../../../popup.js';

const MODULE_NAME = 'json_lore_paste';
const CHAT_LORE_METADATA_KEY = 'world_info';

const DEFAULT_SETTINGS = Object.freeze({
  autoCreateLorebook: true,
  autoExtractFromMessages: true,
  hideAllMessages: false,
  lorebookNameTemplate: 'LTM - {{char}} - {{chat}}',
  entryState: 'vectorized',
});

const processingMessages = new Set();

function getSettings() {
  if (!extension_settings[MODULE_NAME]) {
    extension_settings[MODULE_NAME] = structuredClone(DEFAULT_SETTINGS);
  }
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    if (extension_settings[MODULE_NAME][key] === undefined) {
      extension_settings[MODULE_NAME][key] = value;
    }
  }
  return extension_settings[MODULE_NAME];
}

function getContextSafe() {
  return SillyTavern.getContext();
}

function sanitizeBookName(rawName) {
  return String(rawName || '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '');
}

function getActiveCharName(context) {
  if (context.groupId) {
    const group = Array.isArray(context.groups)
      ? context.groups.find((g) => String(g.id) === String(context.groupId))
      : null;
    return group?.name || 'Group';
  }
  const charObj = context.characters?.[context.characterId];
  return charObj?.name || context.name2 || 'Character';
}

function getActiveChatIdentifier(context) {
  const chatId = typeof context.getCurrentChatId === 'function'
    ? context.getCurrentChatId()
    : context.chatId;
  return chatId ? String(chatId) : 'New Chat';
}

function hasActiveChat(context) {
  return Boolean(context.groupId || context.characterId !== undefined);
}

/**
 * Resolves the MemoryBooks-style naming template and appends a number if duplicate exists.
 */
function buildUniqueLorebookName(templateOverride = null) {
  const settings = getSettings();
  const context = getContextSafe();

  const template = (templateOverride ?? settings.lorebookNameTemplate ?? DEFAULT_SETTINGS.lorebookNameTemplate).trim()
    || DEFAULT_SETTINGS.lorebookNameTemplate;

  const charName = getActiveCharName(context);
  const userName = context.name1 || 'User';
  const chatName = getActiveChatIdentifier(context);

  const rendered = template
    .replace(/\{\{\s*char\s*\}\}/gi, charName)
    .replace(/\{\{\s*user\s*\}\}/gi, userName)
    .replace(/\{\{\s*chat\s*\}\}/gi, chatName);

  const baseName = sanitizeBookName(rendered) || `LTM - ${sanitizeBookName(charName) || 'Chat'}`;

  const existingLower = new Set(
    (Array.isArray(world_names) ? world_names : []).map((n) => String(n).toLowerCase()),
  );

  if (!existingLower.has(baseName.toLowerCase())) {
    return baseName;
  }

  let counter = 2;
  while (existingLower.has(`${baseName} ${counter}`.toLowerCase())) {
    counter += 1;
  }
  return `${baseName} ${counter}`;
}

function getBoundChatLorebook() {
  const context = getContextSafe();
  const boundName = context.chatMetadata?.[CHAT_LORE_METADATA_KEY];
  if (!boundName || typeof boundName !== 'string') {
    return null;
  }
  if (Array.isArray(world_names) && !world_names.includes(boundName)) {
    return null;
  }
  return boundName;
}

async function bindLorebookToCurrentChat(bookName) {
  const context = getContextSafe();
  if (!context.chatMetadata) {
    throw new Error('No active chat metadata available.');
  }

  context.chatMetadata[CHAT_LORE_METADATA_KEY] = bookName;

  if (typeof saveMetadata === 'function') {
    await saveMetadata();
  } else if (typeof context.saveMetadataDebounced === 'function') {
    context.saveMetadataDebounced();
  }

  $('.chat_lorebook_button').toggleClass('world_set', Boolean(bookName));
}

/**
 * Creates a new lorebook for the current chat using the naming convention and binds it.
 */
async function createAndBindChatLorebook() {
  const context = getContextSafe();
  if (!hasActiveChat(context)) {
    toastr.warning('Open a character or group chat first.');
    return null;
  }

  await updateWorldInfoList();

  const bookName = buildUniqueLorebookName();
  await createNewWorldInfo(bookName, { interactive: false });

  // Fallback check in case ST version returned early or didn't populate list
  if (Array.isArray(world_names) && !world_names.includes(bookName)) {
    await saveWorldInfo(bookName, { entries: {} }, true);
    await updateWorldInfoList();
  }

  await bindLorebookToCurrentChat(bookName);
  refreshStatusUI();
  toastr.success(`Created & bound lorebook: "${bookName}"`);
  return bookName;
}

/**
 * Returns the chat-bound lorebook, or auto-creates & binds one if enabled.
 */
async function ensureTargetLorebook() {
  const context = getContextSafe();
  if (!hasActiveChat(context)) {
    toastr.warning('Open a character or group chat first.');
    return null;
  }

  await updateWorldInfoList();

  const existingBound = getBoundChatLorebook();
  if (existingBound) {
    return existingBound;
  }

  const settings = getSettings();
  if (!settings.autoCreateLorebook) {
    toastr.warning('No lorebook is bound to this chat. Enable auto-create or click "Create & Bind Chat Lorebook".');
    return null;
  }

  return await createAndBindChatLorebook();
}

function stripCodeFences(rawText) {
  let text = String(rawText || '').trim();
  const fenceMatch = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  }
  return text;
}

function normalizeKeywords(rawKeywords) {
  if (Array.isArray(rawKeywords)) {
    return rawKeywords.map((k) => String(k).trim()).filter(Boolean);
  }
  if (typeof rawKeywords === 'string') {
    return rawKeywords.split(',').map((k) => k.trim()).filter(Boolean);
  }
  return [];
}

function parseEntryJsonInput(rawText) {
  const cleaned = stripCodeFences(rawText);
  if (!cleaned) {
    throw new Error('Paste JSON text before adding.');
  }

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`Invalid JSON: ${err.message}`);
  }

  const items = Array.isArray(parsed) ? parsed : [parsed];
  if (items.length === 0) {
    throw new Error('JSON array is empty.');
  }

  return items.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`Item #${idx + 1} must be a JSON object.`);
    }

    const title = typeof item.title === 'string' ? item.title.trim() : '';
    const content = typeof item.content === 'string' ? item.content.trim() : '';
    const keywords = normalizeKeywords(item.keywords);

    if (!content) {
      throw new Error(`Item #${idx + 1} is missing a non-empty "content" string.`);
    }

    return {
      title: title || keywords.join(', ').slice(0, 100) || 'Untitled Entry',
      content,
      keywords,
    };
  });
}

async function addEntriesToLorebook(entriesToAdd) {
  if (!Array.isArray(entriesToAdd) || entriesToAdd.length === 0) {
    return false;
  }

  const bookName = await ensureTargetLorebook();
  if (!bookName) {
    return false;
  }

  const worldData = await loadWorldInfo(bookName);
  if (!worldData || typeof worldData !== 'object') {
    toastr.error(`Could not load lorebook "${bookName}".`);
    return false;
  }
  if (!worldData.entries || typeof worldData.entries !== 'object') {
    worldData.entries = {};
  }

  const settings = getSettings();
  let createdCount = 0;

  for (const item of entriesToAdd) {
    const newEntry = createWorldInfoEntry(bookName, worldData);
    if (!newEntry) {
      toastr.error('Failed to allocate a new World Info entry.');
      return false;
    }

    const entryState = settings.entryState || 'vectorized';
    newEntry.comment = item.title;
    newEntry.content = item.content;
    newEntry.key = item.keywords;
    newEntry.constant = entryState === 'constant';
    newEntry.vectorized = entryState === 'vectorized';
    newEntry.disable = false;

    createdCount += 1;
  }

  await saveWorldInfo(bookName, worldData, true);
  reloadEditor(bookName, false);
  refreshStatusUI();

  toastr.success(`Added ${createdCount} ${createdCount === 1 ? 'entry' : 'entries'} to "${bookName}".`);
  return true;
}

async function importJsonToLorebook(rawText) {
  let entriesToAdd;
  try {
    entriesToAdd = parseEntryJsonInput(rawText);
  } catch (err) {
    toastr.error(err.message);
    return false;
  }

  return await addEntriesToLorebook(entriesToAdd);
}

function extractLoreBlocksFromText(text) {
  const source = String(text || '');
  const fenceRegex = /```json\b\s*([\s\S]*?)```/gi;
  const entries = [];
  const rangesToRemove = [];

  let match;
  while ((match = fenceRegex.exec(source)) !== null) {
    const inner = match[1].trim();
    if (!inner) {
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(inner);
    } catch {
      continue;
    }

    const items = Array.isArray(parsed) ? parsed : [parsed];
    if (items.length === 0) {
      continue;
    }

    const blockEntries = [];
    let allValid = true;
    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        allValid = false;
        break;
      }
      const hasLoreShape = 'title' in item || 'keywords' in item;
      const content = typeof item.content === 'string' ? item.content.trim() : '';
      if (!hasLoreShape || !content) {
        allValid = false;
        break;
      }
      const title = typeof item.title === 'string' ? item.title.trim() : '';
      const keywords = normalizeKeywords(item.keywords);
      blockEntries.push({
        title: title || keywords.join(', ').slice(0, 100) || 'Untitled Entry',
        content,
        keywords,
      });
    }

    if (allValid && blockEntries.length > 0) {
      entries.push(...blockEntries);
      rangesToRemove.push({
        start: match.index,
        end: match.index + match[0].length,
      });
    }
  }

  return { entries, rangesToRemove };
}

function stripRangesCleanly(text, rangesToRemove) {
  let result = String(text || '');

  for (let i = rangesToRemove.length - 1; i >= 0; i -= 1) {
    const { start, end } = rangesToRemove[i];

    let s = start;
    while (s > 0 && (result[s - 1] === ' ' || result[s - 1] === '\t')) {
      s -= 1;
    }
    if (s > 0 && result[s - 1] !== '\n' && result[s - 1] !== '\r') {
      s = start;
    }

    let e = end;
    while (e < result.length && (result[e] === ' ' || result[e] === '\t')) {
      e += 1;
    }
    if (e < result.length && result[e] === '\r') {
      e += 1;
    }
    if (e < result.length && result[e] === '\n') {
      e += 1;
    }

    const before = result.slice(0, s);
    let after = result.slice(e);

    const beforeMatch = before.match(/(?:\r?\n)+$/);
    const afterMatch = after.match(/^(?:\r?\n)+/);
    const nlBefore = beforeMatch ? (beforeMatch[0].match(/\r?\n/g) || []).length : 0;
    const nlAfter = afterMatch ? (afterMatch[0].match(/\r?\n/g) || []).length : 0;

    if (nlBefore + nlAfter > 2) {
      const toStrip = Math.min(nlAfter, nlBefore + nlAfter - 2);
      for (let k = 0; k < toStrip; k += 1) {
        after = after.replace(/^\r?\n/, '');
      }
    }

    result = before + after;
  }

  result = result.replace(/^(?:[ \t]*\r?\n)+/, '');
  result = result.replace(/(?:\r?\n[ \t]*)+$/, '');
  return result;
}

function getLastAiMessageId() {
  const { chat } = getContextSafe();
  if (!Array.isArray(chat)) {
    return -1;
  }
  for (let i = chat.length - 1; i >= 0; i -= 1) {
    const msg = chat[i];
    if (msg && !msg.is_user && !msg.is_system && typeof msg.mes === 'string') {
      return i;
    }
  }
  return -1;
}

async function hideMessagesBeforeLastAi({ silent = false, save = true } = {}) {
  const context = getContextSafe();
  const chat = context.chat;
  if (!Array.isArray(chat) || chat.length === 0) {
    if (!silent) {
      toastr.warning('No active chat messages found.');
    }
    return 0;
  }

  const hideAll = Boolean(getSettings().hideAllMessages);
  let endIndex = chat.length;

  if (!hideAll) {
    const lastAiId = getLastAiMessageId();
    if (lastAiId < 0) {
      if (!silent) {
        toastr.warning('No valid AI message found.');
      }
      return 0;
    }
    endIndex = lastAiId;
  }

  let hiddenCount = 0;
  for (let i = 0; i < endIndex; i += 1) {
    const msg = chat[i];
    if (!msg) {
      continue;
    }
    if (!msg.is_system) {
      msg.is_system = true;
      hiddenCount += 1;
    }
    const $block = $(`.mes[mesid="${i}"]`);
    if ($block.length) {
      $block.attr('is_system', 'true');
    }
  }

  if (hiddenCount === 0) {
    if (!silent) {
      toastr.info(
        hideAll
          ? 'All messages are already hidden.'
          : 'No unhidden messages before the last AI message.',
      );
    }
    return 0;
  }

  if (save && typeof saveChatConditional === 'function') {
    await saveChatConditional();
  }

  const noun = hiddenCount === 1 ? 'message' : 'messages';
  toastr.success(
    hideAll
      ? `Hid ${hiddenCount} ${noun} (all messages).`
      : `Hid ${hiddenCount} ${noun} before the last AI message.`,
  );
  return hiddenCount;
}

async function extractLoreFromMessage(messageId, { silentIfNone = false } = {}) {
  const context = getContextSafe();
  const chat = context.chat;
  if (!Array.isArray(chat) || messageId == null || messageId < 0 || messageId >= chat.length) {
    if (!silentIfNone) {
      toastr.warning('No valid AI message found to extract from.');
    }
    return false;
  }

  const message = chat[messageId];
  if (!message || message.is_user || message.is_system || typeof message.mes !== 'string') {
    if (!silentIfNone) {
      toastr.warning('No valid AI message found to extract from.');
    }
    return false;
  }

  const lockKey = `${getActiveCharName(context)}:${getActiveChatIdentifier(context)}:${messageId}`;
  if (processingMessages.has(lockKey)) {
    return false;
  }

  const { entries, rangesToRemove } = extractLoreBlocksFromText(message.mes);
  if (entries.length === 0 || rangesToRemove.length === 0) {
    if (!silentIfNone) {
      toastr.info('No valid ```json lore entries found in that message.');
    }
    return false;
  }

  processingMessages.add(lockKey);
  try {
    const added = await addEntriesToLorebook(entries);
    if (!added) {
      return false;
    }

    if (getContextSafe().chat !== chat || chat[messageId] !== message) {
      return false;
    }

    const cleanedText = stripRangesCleanly(message.mes, rangesToRemove);
    message.mes = cleanedText;

    if (
      Array.isArray(message.swipes)
      && Number.isInteger(message.swipe_id)
      && message.swipe_id >= 0
      && message.swipe_id < message.swipes.length
    ) {
      message.swipes[message.swipe_id] = cleanedText;
    }

    if (typeof message.extra?.display_text === 'string') {
      const { rangesToRemove: displayRanges } = extractLoreBlocksFromText(message.extra.display_text);
      if (displayRanges.length > 0) {
        message.extra.display_text = stripRangesCleanly(message.extra.display_text, displayRanges);
      }
    }

    if (typeof updateMessageBlock === 'function') {
      updateMessageBlock(messageId, message);
    }

    await eventSource.emit(event_types.MESSAGE_EDITED, messageId);

    await hideMessagesBeforeLastAi({ silent: true, save: false });

    if (typeof saveChatConditional === 'function') {
      await saveChatConditional();
    }

    return true;
  } finally {
    processingMessages.delete(lockKey);
  }
}

function refreshStatusUI() {
  const context = getContextSafe();
  const boundBook = getBoundChatLorebook();

  const $badge = $('#jlp_active_book');
  const $preview = $('#jlp_name_preview');

  if ($badge.length) {
    $badge.text(boundBook || 'None bound');
  }
  if ($preview.length) {
    $preview.text(hasActiveChat(context) ? buildUniqueLorebookName() : '(open a chat to preview)');
  }
}

function openFullExtensionMenu() {
  // Close the wand popup menu
  $('#extensionsMenu').hide();

  // Open the top Extensions drawer if it is currently closed
  const $extensionsDrawer = $('#rm_extensions_block');
  if ($extensionsDrawer.length && $extensionsDrawer.hasClass('closedDrawer')) {
    $('#extensions-settings-button .drawer-toggle').trigger('click');
  }

  // Expand the JSON Lore Paste panel and scroll straight to it
  setTimeout(() => {
    const $container = $('#jlp_settings_container');
    if (!$container.length) {
      return;
    }

    const $content = $container.find('.inline-drawer-content');
    if ($content.length && !$content.is(':visible')) {
      $container.find('.inline-drawer-toggle').trigger('click');
    }

    setTimeout(() => {
      $container[0].scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 220);
  }, 220);
}

function addWandMenuButton() {
  if ($('#jlp_wand_button').length) {
    return;
  }
  const buttonHtml = `
    <div id="jlp_wand_button" class="list-group-item flex-container flexGap5" title="Open the full JSON Lore Paste menu">
      <div class="fa-solid fa-file-code extensionsMenuExtensionButton"></div>
      <span>JSON Lore Paste</span>
    </div>
  `;
  $('#extensionsMenu').append(buttonHtml);
  $('#jlp_wand_button').on('click', openFullExtensionMenu);
}

jQuery(async () => {
  const settings = getSettings();
  const settingsHtml = await fetch(new URL('./settings.html', import.meta.url)).then((r) => r.text());
  $('#extensions_settings2').append(settingsHtml);

  $('#jlp_auto_create')
    .prop('checked', settings.autoCreateLorebook)
    .on('change', function () {
      settings.autoCreateLorebook = $(this).prop('checked');
      saveSettingsDebounced();
    });

  $('#jlp_auto_extract')
    .prop('checked', settings.autoExtractFromMessages)
    .on('change', function () {
      settings.autoExtractFromMessages = $(this).prop('checked');
      saveSettingsDebounced();
    });

  const updateHideButtonLabel = () => {
    const $btn = $('#jlp_hide_before_last_ai_btn');
    if (!$btn.length) {
      return;
    }
    if (settings.hideAllMessages) {
      $btn.attr('title', 'Hide all messages in the chat');
      $btn.find('span').text('Hide All Messages');
    } else {
      $btn.attr('title', 'Hide every message before the last AI message');
      $btn.find('span').text('Hide Before Last AI');
    }
  };

  $('#jlp_hide_all')
    .prop('checked', settings.hideAllMessages)
    .on('change', function () {
      settings.hideAllMessages = $(this).prop('checked');
      saveSettingsDebounced();
      updateHideButtonLabel();
    });
  updateHideButtonLabel();

  $('#jlp_entry_state')
    .val(settings.entryState)
    .on('change', function () {
      settings.entryState = $(this).val();
      saveSettingsDebounced();
    });

  $('#jlp_name_template')
    .val(settings.lorebookNameTemplate)
    .on('input', function () {
      settings.lorebookNameTemplate = $(this).val();
      saveSettingsDebounced();
      refreshStatusUI();
    });

  $('#jlp_create_bind_btn').on('click', async () => {
    const existing = getBoundChatLorebook();
    if (existing) {
      const overwrite = await callGenericPopup(
        `This chat already has a bound lorebook (<strong>${existing}</strong>). Create and bind a new one anyway?`,
        POPUP_TYPE.CONFIRM,
      );
      if (!overwrite) {
        return;
      }
    }
    await createAndBindChatLorebook();
  });

  $('#jlp_add_entry_btn').on('click', async () => {
    const $input = $('#jlp_json_input');
    const ok = await importJsonToLorebook($input.val());
    if (ok) {
      $input.val('');
    }
  });

  $('#jlp_clear_input_btn').on('click', () => {
    $('#jlp_json_input').val('');
  });

  $('#jlp_extract_last_btn').on('click', async () => {
    const lastAiId = getLastAiMessageId();
    await extractLoreFromMessage(lastAiId, { silentIfNone: false });
  });

  $('#jlp_hide_before_last_ai_btn').on('click', async () => {
    await hideMessagesBeforeLastAi();
  });
  addWandMenuButton();
  refreshStatusUI();

  eventSource.on(event_types.CHAT_CHANGED, () => {
    setTimeout(refreshStatusUI, 50);
  });

  eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, async (messageId, type) => {
    if (!getSettings().autoExtractFromMessages) {
      return;
    }
    if (type === 'first_message') {
      return;
    }
    await extractLoreFromMessage(messageId, { silentIfNone: true });
  });
});
