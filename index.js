import {
  saveMetadata,
  saveSettingsDebounced,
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
  lorebookNameTemplate: 'LTM - {{char}} - {{chat}}',
  entryConstant: false,
});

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

async function importJsonToLorebook(rawText) {
  let entriesToAdd;
  try {
    entriesToAdd = parseEntryJsonInput(rawText);
  } catch (err) {
    toastr.error(err.message);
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

    newEntry.comment = item.title;
    newEntry.content = item.content;
    newEntry.key = item.keywords;
    newEntry.constant = Boolean(settings.entryConstant);
    newEntry.disable = false;

    createdCount += 1;
  }

  await saveWorldInfo(bookName, worldData, true);
  reloadEditor(bookName, false);
  refreshStatusUI();

  toastr.success(`Added ${createdCount} ${createdCount === 1 ? 'entry' : 'entries'} to "${bookName}".`);
  return true;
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

async function openQuickPastePopup() {
  const boundBook = getBoundChatLorebook();
  const targetLabel = boundBook
    ? `Target Lorebook: <strong>${boundBook}</strong>`
    : `Target Lorebook: <em>None bound (will create "${buildUniqueLorebookName()}")</em>`;

  const html = $(`
    <div class="jlp-popup-body">
      <h3>Quick JSON Lore Entry</h3>
      <div>${targetLabel}</div>
      <textarea
        id="jlp_popup_json_input"
        class="text_pole jlp-textarea"
        placeholder='{\n  "title": "Entry Title",\n  "content": "Lorebook entry content...",\n  "keywords": ["keyword1", "keyword2", "keyword3"]\n}'
      ></textarea>
    </div>
  `);

  const confirmed = await callGenericPopup(html, POPUP_TYPE.CONFIRM, '', {
    okButton: 'Add Lorebook Entry',
    cancelButton: 'Cancel',
    wide: true,
  });

  if (!confirmed) {
    return;
  }

  const rawText = html.find('#jlp_popup_json_input').val();
  await importJsonToLorebook(rawText);
}

function addWandMenuButton() {
  if ($('#jlp_wand_button').length) {
    return;
  }
  const buttonHtml = `
    <div id="jlp_wand_button" class="list-group-item flex-container flexGap5" title="Paste JSON to create a chat lorebook entry">
      <div class="fa-solid fa-file-code extensionsMenuExtensionButton"></div>
      <span>JSON Lore Paste</span>
    </div>
  `;
  $('#extensionsMenu').append(buttonHtml);
  $('#jlp_wand_button').on('click', openQuickPastePopup);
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

  $('#jlp_entry_constant')
    .prop('checked', settings.entryConstant)
    .on('change', function () {
      settings.entryConstant = $(this).prop('checked');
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

  addWandMenuButton();
  refreshStatusUI();

  eventSource.on(event_types.CHAT_CHANGED, () => {
    setTimeout(refreshStatusUI, 50);
  });
});