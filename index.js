import { extension_settings } from '../../../../../scripts/extensions.js';
import { saveSettingsDebounced, getRequestHeaders } from '../../../../../script.js';
import { SECRET_KEYS, writeSecret, readSecretState, secret_state } from '../../../../../scripts/secrets.js';
import { oai_settings } from '../../../../../scripts/openai.js';

let rotateSecret = null;
let deleteSecret = null;
try {
    const m = await import('../../../../../scripts/secrets.js');
    rotateSecret = m.rotateSecret || null;
    deleteSecret = m.deleteSecret || null;
} catch (e) { /* 旧版没有就算了 */ }

const MODULE = 'my_api_switcher';
const TITLE = 'API Switcher';
const REPO = 'N0N3SENSE/my-api-switcher';
const FOLDER = new URL(import.meta.url).pathname.split('/').slice(-2, -1)[0];
const BALL_MARGIN = 8;

let editingId = null;
let fetchKeyCache = { value: '', id: null };
let currentVersion = '';
let updateState = { checked: false, hasUpdate: false, remote: '', local: '' };
let drawerView = 'main'; // 'main' | 'form' | 'settings'
let modelTimers = [];

function S() { return extension_settings[MODULE]; }

function initSettings() {
    if (!extension_settings[MODULE]) extension_settings[MODULE] = {};
    const s = extension_settings[MODULE];
    if (!Array.isArray(s.configs)) s.configs = [];
    if (!s.collapsed) s.collapsed = {};
    if (s.showBall === undefined) s.showBall = true;
    if (s.theme === undefined) s.theme = 'follow'; // 'light' | 'dark' | 'follow'
    if (s.lastId === undefined) s.lastId = null;

    // 清理旧版不再需要的开关字段
    delete s.autoConnect;
    delete s.autoUpdateCheck;
}

function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function getFirstChar(name) {
    return (Array.from((name || '').trim())[0] || '?').toUpperCase();
}

function clearModelTimers() {
    modelTimers.forEach(t => clearTimeout(t));
    modelTimers = [];
}

// ---------- 密钥 ----------
async function removeSecretById(sid) {
    if (!sid) return false;
    try {
        if (deleteSecret) {
            await deleteSecret(SECRET_KEYS.CUSTOM, sid);
            return true;
        }
        const res = await fetch('/api/secrets/delete', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ key: SECRET_KEYS.CUSTOM, id: sid }),
        });
        return res.ok;
    } catch (e) {
        console.warn('[ASW] 删除密钥失败:', sid, e);
        return false;
    }
}

async function activateKey(cfg) {
    if (!cfg.key) return;
    if (!secret_state || Object.keys(secret_state).length === 0) await readSecretState();
    const list = Array.isArray(secret_state?.[SECRET_KEYS.CUSTOM]) ? secret_state[SECRET_KEYS.CUSTOM] : [];
    if (cfg.secretId && list.some(x => x?.id === cfg.secretId)) {
        if (rotateSecret) await rotateSecret(SECRET_KEYS.CUSTOM, cfg.secretId);
        return;
    }
    const id = await writeSecret(SECRET_KEYS.CUSTOM, cfg.key, `ASW: ${cfg.name}`);
    if (id) {
        cfg.secretId = id;
        saveSettingsDebounced();
    }
}

async function scanAndDeduplicateKeys() {
    const s = S();
    const seenKeys = new Set();
    const keptConfigs = [];
    const removedSecretIds = [];
    let removedConfigCount = 0;

    // 1. 扫描插件配置列表：按 trim 后的非空 key 去重（保留第一条）
    for (const cfg of s.configs) {
        const k = (cfg.key || '').trim();
        if (!k) {
            keptConfigs.push(cfg);
            continue;
        }
        if (seenKeys.has(k)) {
            removedConfigCount++;
            if (cfg.secretId) removedSecretIds.push(cfg.secretId);
            if (s.lastId === cfg.id) {
                const first = keptConfigs.find(x => (x.key || '').trim() === k);
                if (first) s.lastId = first.id;
            }
            continue;
        }
        seenKeys.add(k);
        keptConfigs.push({ ...cfg, key: k });
    }

    s.configs = keptConfigs;
    saveSettingsDebounced();

    // 2. 扫描酒馆原生 secret_state 中的 ASW 冗余密钥
    if (!secret_state || Object.keys(secret_state).length === 0) await readSecretState();
    const secretList = Array.isArray(secret_state?.[SECRET_KEYS.CUSTOM]) ? secret_state[SECRET_KEYS.CUSTOM] : [];
    const validSecretIds = new Set(keptConfigs.map(c => c.secretId).filter(Boolean));

    for (const item of secretList) {
        if (!item?.id) continue;
        const label = item.label || '';
        const isAswFetch = label === 'ASW: Fetch Models';
        const isOrphanAsw = label.startsWith('ASW: ') && !validSecretIds.has(item.id);
        if (isAswFetch || isOrphanAsw) {
            removedSecretIds.push(item.id);
        }
    }

    let removedSecretCount = 0;
    const uniqueSecretIds = [...new Set(removedSecretIds)];
    for (const sid of uniqueSecretIds) {
        if (await removeSecretById(sid)) {
            removedSecretCount++;
            if (fetchKeyCache.id === sid) fetchKeyCache = { value: '', id: null };
        }
    }
    if (removedSecretCount > 0) await readSecretState();

    renderList();
    renderDrawer();
    updateBallLabel();

    if (removedConfigCount === 0 && removedSecretCount === 0) {
        toastr.info('No duplicate keys found', TITLE);
    } else {
        toastr.success(`Removed ${removedConfigCount} duplicate config(s) and ${removedSecretCount} redundant secret(s)`, TITLE);
    }
}

// ---------- 应用配置 ----------
function setModel(model) {
    if (!model) return;
    if (oai_settings.custom_model === model) return;
    oai_settings.custom_model = model;
    $('#custom_model_id').val(model).trigger('input');
    const sel = $('#model_custom_select');
    if (sel.length && sel.is('select')) {
        if (sel.find(`option[value="${model}"]`).length === 0) {
            sel.append($('<option>').val(model).text(model));
        }
        sel.val(model).trigger('change');
    }
}

async function verifyModelConnection(cfg) {
    if (!cfg.url) return;
    const res = await fetch('/api/backends/chat-completions/status', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({
            chat_completion_source: 'custom',
            custom_url: cfg.url,
            reverse_proxy: '',
            proxy_password: '',
        }),
        cache: 'no-cache',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.error) {
        throw new Error(typeof data.error === 'string' ? data.error : (data.error.message || 'Model connection failed'));
    }
}

async function refreshChatRender() {
    try {
        const m = await import('../../../../../script.js');
        if (m.reloadCurrentChat) await m.reloadCurrentChat();
    } catch (e) {
        console.warn('[ASW] 刷新聊天失败', e);
    }
}

async function applyConfig(cfg, quiet) {
    try {
        if (!$('#api_button_openai').length || !$('#chat_completion_source').length) {
            throw new Error('API connection UI not found');
        }
        clearModelTimers();

        if ($('#chat_completion_source').val() !== 'custom') {
            $('#chat_completion_source').val('custom').trigger('change');
        }
        oai_settings.chat_completion_source = 'custom';

        if ((oai_settings.custom_url || '') !== (cfg.url || '')) {
            $('#custom_api_url_text').val(cfg.url || '').trigger('input');
            oai_settings.custom_url = cfg.url || '';
        }

        await activateKey(cfg);
        setModel(cfg.model);

        S().lastId = cfg.id;
        saveSettingsDebounced();

        $('#api_button_openai').trigger('click');
        modelTimers.push(setTimeout(refreshChatRender, 2500));

        if (cfg.model) {
            modelTimers.push(setTimeout(() => {
                if (oai_settings.custom_model !== cfg.model) setModel(cfg.model);
            }, 3000));
        }

        if (!quiet) {
            toastr.success(`Connecting: ${cfg.name}`, TITLE);
            const appliedLabel = cfg.model ? `Model applied: ${cfg.model}` : `Config applied: ${cfg.name}`;
            toastr.success(appliedLabel, TITLE);

            try {
                await verifyModelConnection(cfg);
            } catch (connErr) {
                toastr.error(`Model connection failed: ${connErr.message}`, TITLE);
            }
        }
        renderList();
        renderDrawer();
        updateBallLabel();
    } catch (e) {
        console.error('[ASW] Apply failed', e);
        toastr.error(`Model connection failed: ${e.message}`, TITLE);
    }
}

// ---------- 获取模型 ----------
function resetModelSelect() {
    $('#asw-model-select').empty().append($('<option>').val('').text('Select model (fetch models first)'));
}

async function fetchModels() {
    const url = $('#asw-url').val().trim();
    const key = $('#asw-key').val().trim();
    if (!url) {
        toastr.error('Please enter API URL first', TITLE);
        return;
    }
    const btn = $('#asw-fetch');
    const old = btn.text();
    btn.text('Fetching...').prop('disabled', true);
    try {
        if (key) {
            const existingCfg = S().configs.find(c => (c.key || '').trim() === key && c.secretId);
            if (existingCfg) {
                if (rotateSecret) await rotateSecret(SECRET_KEYS.CUSTOM, existingCfg.secretId);
            } else if (fetchKeyCache.value !== key) {
                if (fetchKeyCache.id) await removeSecretById(fetchKeyCache.id);
                const id = await writeSecret(SECRET_KEYS.CUSTOM, key, 'ASW: Fetch Models');
                fetchKeyCache = { value: key, id };
            } else if (fetchKeyCache.id && rotateSecret) {
                await rotateSecret(SECRET_KEYS.CUSTOM, fetchKeyCache.id);
            }
        }
        const res = await fetch('/api/backends/chat-completions/status', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({
                chat_completion_source: 'custom',
                custom_url: url,
                reverse_proxy: '',
                proxy_password: '',
            }),
            cache: 'no-cache',
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (data.error || !Array.isArray(data.data)) throw new Error('Connection failed, check URL and key');
        const models = data.data.map(m => m.id).sort((a, b) => a.localeCompare(b));
        const sel = $('#asw-model-select').empty().append($('<option>').val('').text('Select model...'));
        models.forEach(id => sel.append($('<option>').val(id).text(id)));
        toastr.success(`Fetched ${models.length} models`, TITLE);
    } catch (e) {
        toastr.error(`Fetch failed: ${e.message}`, TITLE);
    } finally {
        btn.text(old).prop('disabled', false);
    }
}

// ---------- 保存/编辑/删除 ----------
function clearForm() {
    $('#asw-name, #asw-group, #asw-url, #asw-key, #asw-model').val('');
    resetModelSelect();
    editingId = null;
    $('#asw-save').text('Save Config');
    $('#asw-cancel').hide();
}

function hasDuplicateKey(key, excludeId = null) {
    if (!key) return false;
    return S().configs.some(c => c.id !== excludeId && (c.key || '').trim() === key);
}

function saveConfig() {
    const name = $('#asw-name').val().trim();
    const group = $('#asw-group').val().trim();
    const url = $('#asw-url').val().trim();
    const key = $('#asw-key').val().trim();
    const model = $('#asw-model').val().trim();

    if (!name) return toastr.error('Please enter a config name', TITLE);
    if (!url) return toastr.error('Please enter an API URL', TITLE);
    if (hasDuplicateKey(key, editingId)) {
        return toastr.warning('A config with the same API Key already exists', TITLE);
    }

    const list = S().configs;
    if (editingId) {
        const old = list.find(c => c.id === editingId);
        if (old) {
            const keyChanged = (old.key || '').trim() !== key;
            if (keyChanged && old.secretId) {
                const oldSid = old.secretId;
                old.secretId = undefined;
                if (!list.some(c => c.id !== old.id && c.secretId === oldSid)) {
                    removeSecretById(oldSid);
                }
            }
            Object.assign(old, { name, group, url, key, model });
            toastr.success(`Updated: ${name}`, TITLE);
        }
    } else {
        list.push({ id: uid(), name, group, url, key, model });
        toastr.success(`Saved: ${name}`, TITLE);
    }
    saveSettingsDebounced();
    clearForm();
    renderList();
    renderDrawer();
    updateBallLabel();
}

function editConfig(id) {
    const c = S().configs.find(x => x.id === id);
    if (!c) return;
    $('#asw-name').val(c.name);
    $('#asw-group').val(c.group || '');
    $('#asw-url').val(c.url || '');
    $('#asw-key').val(c.key || '');
    $('#asw-model').val(c.model || '');
    resetModelSelect();
    editingId = id;
    $('#asw-save').text('Update Config');
    $('#asw-cancel').show();
    $('#asw-name')[0].scrollIntoView({ behavior: 'smooth' });
}

async function deleteConfig(id) {
    const c = S().configs.find(x => x.id === id);
    if (!c) return;
    if (!confirm(`Delete "${c.name}"?`)) return;

    const removedSid = c.secretId;
    S().configs = S().configs.filter(x => x.id !== id);
    if (S().lastId === id) S().lastId = null;
    saveSettingsDebounced();

    if (removedSid && !S().configs.some(x => x.secretId === removedSid)) {
        await removeSecretById(removedSid);
    }

    renderList();
    renderDrawer();
    updateBallLabel();
}

// ---------- 扩展页列表 ----------
function renderList() {
    const box = $('#asw-list').empty();
    const cfgs = S().configs;
    if (!cfgs.length) {
        box.append($('<div class="asw-empty">').text('No saved configs yet'));
        return;
    }
    const groups = {};
    cfgs.forEach(c => {
        const g = c.group || 'Ungrouped';
        if (!groups[g]) groups[g] = [];
        groups[g].push(c);
    });
    Object.keys(groups).sort().forEach(g => {
        const collapsed = !!S().collapsed[g];
        const head = $('<div class="asw-group-head">').attr('data-group', g)
            .append($('<i class="fa-solid">').addClass(collapsed ? 'fa-chevron-right' : 'fa-chevron-down'))
            .append($('<span>').text(' ' + g))
            .append($('<span class="asw-count">').text(` (${groups[g].length})`));
        const body = $('<div class="asw-group-body">').toggle(!collapsed);
        groups[g].forEach(c => {
            const item = $('<div class="asw-item">').toggleClass('asw-current', c.id === S().lastId);
            const info = $('<div class="asw-info">')
                .append($('<div class="asw-name">').text(c.name))
                .append($('<div class="asw-model">').text(c.model ? `Preferred model: ${c.model}` : 'No model set'));
            const acts = $('<div class="asw-actions">')
                .append($('<button class="menu_button asw-apply">').attr('data-id', c.id).text('Apply'))
                .append($('<button class="menu_button asw-edit">').attr('data-id', c.id).text('Edit'))
                .append($('<button class="menu_button asw-del">').attr('data-id', c.id).text('Delete'));
            body.append(item.append(info, acts));
        });
        box.append(head, body);
    });
}

// ---------- 外观主题 ----------
function applyDrawerTheme() {
    const drawer = $('#asw-drawer');
    if (!drawer.length) return;
    const mode = S().theme || 'follow';
    drawer.removeClass('asw-theme-light asw-theme-dark asw-theme-follow');
    drawer.addClass(`asw-theme-${mode}`);
    drawer.find('.asw-theme-btn').removeClass('active');
    drawer.find(`.asw-theme-btn[data-theme="${mode}"]`).addClass('active');
}

// ---------- 底部抽屉面板 ----------
function openDrawer(view) {
    if (view) drawerView = view;
    applyDrawerTheme();
    renderDrawer();
    $('#asw-drawer-backdrop').addClass('open');
    $('#asw-drawer').addClass('open');
}

function closeDrawer() {
    $('#asw-drawer').removeClass('open');
    $('#asw-drawer-backdrop').removeClass('open');
}

function renderDrawer() {
    const drawer = $('#asw-drawer');
    if (!drawer.length) return;

    drawer.find('.asw-drawer-view').hide();
    drawer.find(`.asw-drawer-view[data-view="${drawerView}"]`).show();

    if (drawerView === 'main') {
        const listBox = drawer.find('#asw-drawer-list').empty();
        const cfgs = S().configs;
        if (!cfgs.length) {
            listBox.append($('<div class="asw-empty">').text('No configs yet, tap + to add'));
        } else {
            cfgs.forEach(c => {
                const isCur = c.id === S().lastId;
                const card = $('<div class="asw-drawer-card">').toggleClass('asw-current', isCur);
                const badge = $('<div class="asw-card-badge">').text(getFirstChar(c.name));
                const meta = $('<div class="asw-card-meta">')
                    .append($('<div class="asw-card-title">').text(c.name))
                    .append($('<div class="asw-card-sub">').text(c.model ? `Preferred model: ${c.model}` : (c.url || 'No model set')));
                const applyBtn = $('<button class="menu_button asw-drawer-apply">')
                    .attr('data-id', c.id)
                    .text(isCur ? 'Active · Re-apply' : 'Apply');
                card.append(badge, meta, applyBtn);
                listBox.append(card);
            });
        }
    } else if (drawerView === 'settings') {
        drawer.find('#asw-drawer-ball-toggle').prop('checked', !!S().showBall);
        applyDrawerTheme();
    }
}

function createDrawerUI() {
    $('#asw-drawer-backdrop, #asw-drawer').remove();

    $('<div id="asw-drawer-backdrop"></div>').appendTo('body');
    $(`
    <div id="asw-drawer" class="asw-theme-follow" role="dialog" aria-label="${TITLE}">
        <div class="asw-drawer-handle"></div>
        <div class="asw-drawer-header">
            <div class="asw-drawer-brand">
                <span class="asw-drawer-icon"><i class="fa-solid fa-plug"></i></span>
                <b>${TITLE}</b>
            </div>
            <div class="asw-drawer-actions">
                <button type="button" id="asw-drawer-to-main" class="asw-icon-btn" title="Configs"><i class="fa-solid fa-list"></i></button>
                <button type="button" id="asw-drawer-to-form" class="asw-icon-btn" title="Add Config"><i class="fa-solid fa-plus"></i></button>
                <button type="button" id="asw-drawer-to-settings" class="asw-icon-btn" title="Settings"><i class="fa-solid fa-sliders"></i></button>
                <button type="button" id="asw-drawer-close" class="asw-icon-btn" title="Close"><i class="fa-solid fa-xmark"></i></button>
            </div>
        </div>
        <div class="asw-drawer-body">
            <div class="asw-drawer-view" data-view="main">
                <div id="asw-drawer-list"></div>
            </div>
            <div class="asw-drawer-view" data-view="form" style="display:none;">
                <div class="flex-container flexFlowColumn flexGap5">
                    <input type="text" id="asw-qd-name" class="text_pole" placeholder="Config Name (e.g. OpenAI GPT-4)">
                    <input type="text" id="asw-qd-group" class="text_pole" placeholder="Group (optional)">
                    <input type="text" id="asw-qd-url" class="text_pole" placeholder="Custom API URL (e.g. https://api.openai.com/v1)">
                    <input type="password" id="asw-qd-key" class="text_pole" placeholder="Custom API Key (optional)">
                    <input type="text" id="asw-qd-model" class="text_pole" placeholder="Preferred Model (optional)">
                    <button type="button" id="asw-qd-save" class="menu_button">Save Config</button>
                </div>
            </div>
            <div class="asw-drawer-view" data-view="settings" style="display:none;">
                <div class="asw-setting-block">
                    <div class="asw-setting-label">Theme</div>
                    <div class="asw-theme-group">
                        <button type="button" class="menu_button asw-theme-btn" data-theme="light"><i class="fa-solid fa-sun"></i> Light</button>
                        <button type="button" class="menu_button asw-theme-btn" data-theme="dark"><i class="fa-solid fa-moon"></i> Dark</button>
                        <button type="button" class="menu_button asw-theme-btn" data-theme="follow"><i class="fa-solid fa-circle-half-stroke"></i> Follow Tavern</button>
                    </div>
                </div>
                <div class="asw-setting-block">
                    <label class="checkbox_label">
                        <input type="checkbox" id="asw-drawer-ball-toggle">
                        <span>Show Floating Button (edge-docked, tap to open)</span>
                    </label>
                </div>
                <div class="asw-setting-block">
                    <button type="button" class="menu_button asw-dedup-btn"><i class="fa-solid fa-broom"></i> Deduplicate Keys</button>
                </div>
            </div>
        </div>
    </div>`).appendTo('body');

    applyDrawerTheme();
    renderDrawer();
}

function mountWandMenuEntry() {
    if ($('#asw-wand-item').length) return;
    const item = $(`
        <div id="asw-wand-item" class="list-group-item flex-container flexGap5 interactable" tabindex="0" role="button">
            <i class="fa-solid fa-plug"></i>
            <span>${TITLE}</span>
        </div>
    `);

    const menu = $('#extensionsMenu');
    if (menu.length) {
        menu.append(item);
        return;
    }

    const btn = $('#extensionsMenuButton');
    if (btn.length) {
        btn.on('click.aswWand', () => {
            setTimeout(() => {
                if (!$('#asw-wand-item').length && $('#extensionsMenu').length) {
                    $('#extensionsMenu').append(item);
                }
            }, 50);
        });
    }
}

// ---------- 轻量吸边悬浮球 ----------
function updateBallLabel() {
    const ball = $('#asw-float-ball');
    if (!ball.length) return;
    const cur = S().configs.find(x => x.id === S().lastId);
    ball.text(cur ? getFirstChar(cur.name) : 'A');
    ball.attr('title', cur ? `${TITLE} · ${cur.name}` : TITLE);
}

function placeBallAt(x, y, snapEdge) {
    const ball = $('#asw-float-ball');
    if (!ball.length) return { x: 0, y: 0 };
    const w = ball[0].offsetWidth || 38;
    const h = ball[0].offsetHeight || 38;
    const minX = BALL_MARGIN;
    const maxX = Math.max(minX, window.innerWidth - w - BALL_MARGIN);
    const maxY = Math.max(BALL_MARGIN, window.innerHeight - h - BALL_MARGIN);

    let nx = Math.max(minX, Math.min(maxX, x));
    const ny = Math.max(BALL_MARGIN, Math.min(maxY, y));

    if (snapEdge) {
        const centerX = nx + w / 2;
        nx = centerX < window.innerWidth / 2 ? minX : maxX;
        ball.toggleClass('asw-docked-left', nx === minX);
        ball.toggleClass('asw-docked-right', nx === maxX);
    } else {
        ball.removeClass('asw-docked-left asw-docked-right');
    }

    ball.css({ left: nx + 'px', top: ny + 'px' });
    return { x: nx, y: ny };
}

function syncFloatBall() {
    $('#asw-float-ball').remove();
    if (!S().showBall) return;

    const ball = $('<div id="asw-float-ball" role="button" tabindex="0"></div>').appendTo('body');
    updateBallLabel();

    const defaultPos = {
        x: Math.max(BALL_MARGIN, window.innerWidth - 38 - BALL_MARGIN),
        y: Math.round(window.innerHeight * 0.58),
    };
    const pos = S().ballPos || defaultPos;
    S().ballPos = placeBallAt(pos.x, pos.y, true);

    let dragging = false;
    let moved = false;
    let activePointerId = null;
    let startX = 0;
    let startY = 0;
    let origX = 0;
    let origY = 0;

    ball.on('pointerdown', e => {
        if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
        dragging = true;
        moved = false;
        activePointerId = e.pointerId;
        startX = e.clientX;
        startY = e.clientY;
        origX = parseFloat(ball.css('left')) || 0;
        origY = parseFloat(ball.css('top')) || 0;
        ball.addClass('dragging');
        if (ball[0].setPointerCapture) {
            try { ball[0].setPointerCapture(e.pointerId); } catch (_) { /* 忽略 */ }
        }
    });

    ball.on('pointermove', e => {
        if (!dragging || e.pointerId !== activePointerId) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (!moved && (dx * dx + dy * dy) > 144) moved = true;
        if (moved) {
            placeBallAt(origX + dx, origY + dy, false);
        }
    });

    const finishDrag = (e, isCancel) => {
        if (!dragging || e.pointerId !== activePointerId) return;
        dragging = false;
        activePointerId = null;
        ball.removeClass('dragging');

        if (moved || isCancel) {
            const curX = parseFloat(ball.css('left')) || 0;
            const curY = parseFloat(ball.css('top')) || 0;
            S().ballPos = placeBallAt(curX, curY, true);
            saveSettingsDebounced();
        } else {
            openDrawer('main');
        }
    };

    ball.on('pointerup', e => finishDrag(e, false));
    ball.on('pointercancel', e => finishDrag(e, true));
}

// ---------- 扩展页面 ----------
function createUI() {
    const html = `
    <div class="asw_settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>${TITLE}</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="asw-section">
                    <h4>Add Config</h4>
                    <div class="flex-container flexFlowColumn flexGap5">
                        <input type="text" id="asw-name" class="text_pole" placeholder="Config Name (e.g. OpenAI GPT-4)">
                        <input type="text" id="asw-group" class="text_pole" placeholder="Group (optional, e.g. Work)">
                        <input type="text" id="asw-url" class="text_pole" placeholder="Custom API URL (e.g. https://api.openai.com/v1)">
                        <input type="password" id="asw-key" class="text_pole" placeholder="Custom API Key (optional)">
                        <input type="text" id="asw-model" class="text_pole" placeholder="Preferred Model (optional, e.g. gpt-4)">
                        <select id="asw-model-select" class="text_pole"></select>
                        <div class="asw-btn-row">
                            <button id="asw-fetch" class="menu_button">Fetch Models</button>
                            <button id="asw-save" class="menu_button">Save Config</button>
                            <button type="button" class="menu_button asw-dedup-btn">Deduplicate Keys</button>
                        </div>
                        <button id="asw-cancel" class="menu_button" style="display:none;">Cancel Edit</button>
                    </div>
                </div>
                <div class="asw-section">
                    <h4>Saved Configs</h4>
                    <div id="asw-list"></div>
                </div>
            </div>
        </div>
    </div>`;

    const form = $('#custom_form');
    if (form.length) {
        form.after(html);
    } else if ($('#extensions_settings').length) {
        $('#extensions_settings').append(html);
    } else if ($('#extensions_settings2').length) {
        $('#extensions_settings2').append(html);
    } else {
        console.error('[ASW] Target container not found');
    }
    resetModelSelect();
}

// ---------- 检查更新 ----------
function cmpVer(a, b) {
    const x = String(a).split('.').map(Number);
    const y = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
        const d = (x[i] || 0) - (y[i] || 0);
        if (d) return d > 0 ? 1 : -1;
    }
    return 0;
}

function renderUpdateStatus() {
    const row = $('#asw-update-row');
    if (!row.length) return;
    const dot = row.find('.asw-status-dot');
    const text = row.find('.asw-status-text');
    const btn = row.find('#asw-update-action-btn');

    dot.removeClass('asw-dot-green asw-dot-red');
    if (!updateState.checked) {
        text.text('Not checked');
        btn.text('Check Update').removeClass('asw-has-update');
        return;
    }

    if (updateState.hasUpdate) {
        dot.addClass('asw-dot-red');
        text.text(`New version ${updateState.remote}`);
        btn.text('Update').addClass('asw-has-update');
    } else {
        dot.addClass('asw-dot-green');
        text.text('Up to date');
        btn.text('Check Update').removeClass('asw-has-update');
    }
}

async function getVersions() {
    const lr = await fetch(new URL('manifest.json', import.meta.url) + '?t=' + Date.now(), { cache: 'no-cache' });
    const local = await lr.json();
    const rr = await fetch(`https://raw.githubusercontent.com/${REPO}/main/manifest.json?t=${Date.now()}`, { cache: 'no-cache' });
    if (!rr.ok) throw new Error(`HTTP ${rr.status}`);
    const remote = await rr.json();
    return { local: local.version, remote: remote.version };
}

async function doUpdate() {
    try {
        const res = await fetch('/api/extensions/update', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ extensionName: FOLDER, global: true }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        toastr.success('Update complete', TITLE);
        if (confirm('Update complete. Reload page now?')) location.reload();
    } catch (e) {
        toastr.warning('Auto-update failed. Please uninstall and reinstall in Extensions.', TITLE);
    }
}

async function checkUpdate(manual) {
    try {
        const { local, remote } = await getVersions();
        updateState = {
            checked: true,
            hasUpdate: cmpVer(remote, local) > 0,
            local,
            remote,
        };
        renderUpdateStatus();
        if (manual && !updateState.hasUpdate) {
            toastr.info(`Already on latest version ${local}`, TITLE);
        }
    } catch (e) {
        if (manual) toastr.error(`Update check failed: ${e.message}`, TITLE);
    }
}

async function mountUpdateUI() {
    try {
        const r = await fetch(new URL('manifest.json', import.meta.url) + '?t=' + Date.now());
        currentVersion = (await r.json()).version || '';
    } catch (e) { /* 读不到就不显示 */ }

    const row = $('<div id="asw-update-row" class="asw-update-row">')
        .append(
            $('<div class="asw-update-left">')
                .append($('<span class="asw-ver">').text(currentVersion ? `v${currentVersion}` : ''))
                .append($('<span class="asw-status-dot">'))
                .append($('<span class="asw-status-text">').text('Not checked'))
        )
        .append($('<button type="button" id="asw-update-action-btn" class="menu_button">').text('Check Update'));

    $('.asw_settings > .inline-drawer > .inline-drawer-content').prepend(row);
    renderUpdateStatus();

    setTimeout(() => checkUpdate(false), 6000);
}

// ---------- 事件绑定 ----------
function bindEvents() {
    $(document).on('click', '#asw-save', saveConfig);
    $(document).on('click', '#asw-cancel', clearForm);
    $(document).on('click', '#asw-fetch', fetchModels);
    $(document).on('click', '.asw-dedup-btn', scanAndDeduplicateKeys);

    $(document).on('change', '#asw-model-select', function () {
        const v = $(this).val();
        if (v) $('#asw-model').val(v);
    });

    $(document).on('click', '.asw-group-head', function () {
        const g = $(this).attr('data-group');
        S().collapsed[g] = !S().collapsed[g];
        saveSettingsDebounced();
        renderList();
    });

    $(document).on('click', '.asw-apply', async function () {
        const c = S().configs.find(x => x.id === $(this).attr('data-id'));
        if (c) await applyConfig(c);
    });
    $(document).on('click', '.asw-edit', function () { editConfig($(this).attr('data-id')); });
    $(document).on('click', '.asw-del', function () { deleteConfig($(this).attr('data-id')); });

    $(document).on('click', '#asw-update-action-btn', async function () {
        if (updateState.checked && updateState.hasUpdate) {
            await doUpdate();
        } else {
            await checkUpdate(true);
        }
    });

    // 魔法棒菜单入口与抽屉面板交互
    $(document).on('click', '#asw-wand-item', function () {
        $('#extensionsMenu').hide();
        openDrawer('main');
    });
    $(document).on('click', '#asw-drawer-backdrop, #asw-drawer-close', closeDrawer);
    $(document).on('click', '#asw-drawer-to-main', () => openDrawer('main'));
    $(document).on('click', '#asw-drawer-to-form', () => openDrawer('form'));
    $(document).on('click', '#asw-drawer-to-settings', () => openDrawer('settings'));

    $(document).on('click', '#asw-qd-save', function () {
        const name = $('#asw-qd-name').val().trim();
        const group = $('#asw-qd-group').val().trim();
        const url = $('#asw-qd-url').val().trim();
        const key = $('#asw-qd-key').val().trim();
        const model = $('#asw-qd-model').val().trim();
        if (!name) return toastr.error('Please enter a config name', TITLE);
        if (!url) return toastr.error('Please enter an API URL', TITLE);
        if (hasDuplicateKey(key)) {
            return toastr.warning('A config with the same API Key already exists', TITLE);
        }

        S().configs.push({ id: uid(), name, group, url, key, model });
        saveSettingsDebounced();
        $('#asw-qd-name, #asw-qd-group, #asw-qd-url, #asw-qd-key, #asw-qd-model').val('');
        toastr.success(`Saved: ${name}`, TITLE);
        renderList();
        renderDrawer();
        updateBallLabel();
        openDrawer('main');
    });

    $(document).on('click', '.asw-drawer-apply', async function () {
        const c = S().configs.find(x => x.id === $(this).attr('data-id'));
        if (c) {
            closeDrawer();
            await applyConfig(c);
        }
    });

    $(document).on('click', '.asw-theme-btn', function () {
        const theme = $(this).attr('data-theme');
        if (!theme) return;
        S().theme = theme;
        saveSettingsDebounced();
        applyDrawerTheme();
    });

    $(document).on('change', '#asw-drawer-ball-toggle', function () {
        S().showBall = $(this).prop('checked');
        saveSettingsDebounced();
        syncFloatBall();
    });

    $(window).on('resize.aswBall', () => {
        if (!S().showBall || !S().ballPos) return;
        S().ballPos = placeBallAt(S().ballPos.x, S().ballPos.y, true);
    });
}

// ---------- 启动 ----------
jQuery(async () => {
    initSettings();
    createUI();
    createDrawerUI();
    mountUpdateUI();
    mountWandMenuEntry();
    bindEvents();
    renderList();
    syncFloatBall();

    // 仅在酒馆当前设置与上次记录不一致时静默同步字段，避免触发连接点击或预设重载弹窗
    setTimeout(async () => {
        const s = S();
        if (!s.lastId) return;
        const c = s.configs.find(x => x.id === s.lastId);
        if (!c) return;

        const needSync =
            oai_settings.chat_completion_source !== 'custom' ||
            (oai_settings.custom_url || '') !== (c.url || '') ||
            (c.model && oai_settings.custom_model !== c.model);

        if (needSync) {
            await activateKey(c);
            oai_settings.chat_completion_source = 'custom';
            oai_settings.custom_url = c.url || '';
            if (c.model) oai_settings.custom_model = c.model;
            saveSettingsDebounced();
        }
    }, 1000);
});
