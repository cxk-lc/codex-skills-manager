const byId = (id) => document.getElementById(id);
const nativeBridge = window.skillManagerNative;
const sourceButtons = [...document.querySelectorAll('[data-source]')];
const scopeButtons = [...document.querySelectorAll('[data-scope]')];
const viewButtons = [...document.querySelectorAll('[data-view-option]')];
const inventoryList = byId('inventory-list');
const detailsDialog = byId('skill-details-dialog');
const uninstallForm = byId('skill-uninstall-form');
const uninstallButton = byId('skill-detail-uninstall');
const uninstallCancel = byId('skill-uninstall-cancel');
const uninstallConfirm = byId('skill-uninstall-confirm');
const uninstallError = byId('skill-uninstall-error');
const uninstallBackup = byId('skill-uninstall-backup');
const uninstallBackupMode = byId('skill-uninstall-backup-mode');
const uninstallBackupPath = byId('skill-uninstall-backup-path');
const uninstallBrowse = byId('skill-uninstall-browse');
const layoutPreference = 'codex-skills-manager.layout';
const sourceForm = byId('source-form');
const sourceInput = byId('source-input');
const sourceVersion = byId('source-version');
const sourceSubmit = byId('source-submit');
const sourceError = byId('source-error');
const sourceDrafts = new Map();
const installForm = byId('install-form');
const installSubmit = byId('install-submit');
const installDialog = byId('install-dialog');
const installError = byId('install-error');
const updateDialog = byId('update-dialog');
const updateForm = byId('update-source-form');
const updateError = byId('update-error');
const updateConfirm = byId('update-confirm');
const projectDialog = byId('project-dialog');
const projectForm = byId('project-form');
const projectInput = byId('project-input');
const projectError = byId('project-error');
const chooseProject = byId('choose-project');

const sourceSettings = {
  github: {
    label: 'GitHub 仓库名、owner/repo 或链接',
    placeholder: '例如 skillhub 或 Tencent/skillhub',
    hint: '输入名称搜索公开仓库。也可以直接预览完整仓库名、目录或 SKILL.md 链接。',
    name: 'GitHub',
  },
  skillhub: {
    label: 'SkillHub 关键词、链接或标识',
    placeholder: '例如 PDF 或 @发布者/技能名',
    hint: '输入关键词搜索，或粘贴详情链接直接预览。',
    name: 'SkillHub',
  },
  local: {
    label: '本地 Skill 文件夹',
    placeholder: 'C:\\Skills\\my-skill',
    hint: '请选择或填写直接包含 SKILL.md 的文件夹。',
    name: '本地文件夹',
  },
};
const scopeLabels = { personal: '个人', project: '当前项目', system: '系统', plugin: '插件' };
const statusLabels = { auto: '允许自动调用', manual: '仅手动调用', disabled: '禁用' };

let sourceKind = 'github';
let sourceBusy = false;
let installWriting = false;
let installPreview;
let searchPage;
let inventoryFilter = 'all';
let inventory = { items: [], projectPath: null, loading: true, error: null };
let inventoryRequest = 0;
const statusWrites = new Set();
const inventoryRows = new Map();
const availableUpdates = new Map();
let updateItem;
let updatePreview;
let updateRequest = 0;
let updateWriting = false;
let projectBusy = false;
let detailItem;
let uninstallWriting = false;
let uninstallPicking = false;
let connectionError;

if (nativeBridge) {
  const notice = byId('connection');
  const button = byId('reconnect');
  // A modal makes the rest of the page inert. Keep the recovery action inside it.
  function placeNotice() {
    const dialog = document.querySelector('dialog[open]');
    if (dialog) dialog.querySelector('.overlay-head').after(notice);
    else byId('notification').before(notice);
    button.textContent = connectionError?.code === 'PROJECT_UNAVAILABLE' && !dialog ? '选择项目' : '重新连接';
  }
  const placement = new MutationObserver(placeNotice);
  for (const dialog of document.querySelectorAll('dialog')) {
    placement.observe(dialog, { attributes: true, attributeFilter: ['open'] });
  }
  nativeBridge.onConnectionChange((state, error) => {
    connectionError = error;
    const failed = state === 'failed';
    button.hidden = !failed;
    notice.hidden = !failed && state !== 'waiting';
    notice.dataset.kind = failed ? 'error' : 'progress';
    byId('connection-text').textContent = !failed ? '正在重新连接技能管理服务，请稍候…'
      : error.code === 'PROJECT_UNAVAILABLE' ? error.message
        : '暂时无法连接技能管理服务，请重试。若仍无法连接，请从 Codex 重新打开管理器。';
    placeNotice();
  });
  button.addEventListener('click', async () => {
    if (connectionError?.code === 'PROJECT_UNAVAILABLE' && !notice.closest('dialog')) {
      openProjectDialog();
      return;
    }
    button.disabled = true;
    try {
      await nativeBridge.reconnect();
      await refreshInventory();
    } catch (error) {
      if (!connectionError) notify(describeError(error), 'error');
    } finally {
      button.disabled = false;
    }
  });
}

async function api(action, payload = {}) {
  if (nativeBridge) {
    try {
      return await nativeBridge.call(action, payload);
    } catch (error) {
      if (error.code === 'RESULT_UNKNOWN' || error.code === 'CONFIRM_UNINSTALL') await refreshInventory();
      throw error;
    }
  }
  const response = await fetch(new URL('api/' + action, location.href), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.ok !== true) {
    const message = response.status === 403 || response.status === 410
      ? '面板会话已失效，请从 Codex 重新打开技能管理器。'
      : '操作失败，请重试（HTTP ' + response.status + '）。';
    throw new Error(result.error || message);
  }
  return result.data;
}

function setMessage(element, message) {
  element.hidden = !message;
  element.textContent = message || '';
}

function notify(message, kind = 'success') {
  const element = byId('notification');
  element.dataset.kind = kind;
  element.hidden = !message;
  byId('notification-text').textContent = message || '';
}

function describeError(error) {
  if (error === connectionError) return '';
  if (error instanceof TypeError) return '无法连接到本地服务。请从 Codex 重新打开技能管理器。';
  return String(error?.message ?? error);
}

function shortRevision(value) {
  if (!value) return '';
  return /^[a-f\d]{16,}$/i.test(value) ? value.slice(0, 12) : value;
}

function versionLabel(version, revision) {
  const short = shortRevision(revision);
  if (version && short && version !== short && version !== revision) return version + ' · ' + short;
  return version || short || '未声明版本';
}

function sourceName(source) {
  return sourceSettings[source?.kind]?.name || '来源未记录';
}

function closeOverlay(dialog) {
  if (!dialog.open || dialog.hasAttribute('data-closing')) return;
  if (!matchMedia('(prefers-reduced-motion: no-preference)').matches) {
    dialog.close();
    return;
  }

  // Keep native modality until the panel and its backdrop have faded out.
  dialog.dataset.closing = '';
  const finish = () => {
    dialog.close();
    delete dialog.dataset.closing;
  };
  const transitions = dialog.getAnimations?.({ subtree: true }) ?? [];
  if (transitions.length) {
    Promise.allSettled(transitions.map((transition) => transition.finished)).then(finish);
  } else {
    finish();
  }
}

function keepDialogOpen(dialog, isBusy = () => false) {
  let pressedBackdrop = false;
  function isBackdrop(event) {
    if (event.target !== dialog) return false;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
  }
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (!isBusy()) closeOverlay(dialog);
  });
  dialog.addEventListener('keydown', (event) => {
    if (dialog.hasAttribute('data-closing')) event.preventDefault();
  });
  dialog.addEventListener('submit', (event) => {
    if (event.target.method !== 'dialog') return;
    event.preventDefault();
    if (!isBusy()) closeOverlay(dialog);
  });
  dialog.addEventListener('pointerdown', (event) => { pressedBackdrop = isBackdrop(event); });
  dialog.addEventListener('click', (event) => {
    if (pressedBackdrop && isBackdrop(event) && !isBusy()) closeOverlay(dialog);
    pressedBackdrop = false;
  });
}

function isHubReference(value) {
  return /^https?:\/\//i.test(value) || /^@[^/\s]+\/[^/\s]+$/.test(value);
}

function isSourceSearch(kind, input) {
  if (kind === 'github') return !/[/:\\]/.test(input);
  return kind === 'skillhub' && !isHubReference(input);
}

function getSource(kind, input, version) {
  const source = { kind, input: input.trim() };
  if (kind === 'skillhub' && version.trim()) source.version = version.trim();
  return source;
}

function clearInstallPreview() {
  installPreview = undefined;
  installForm.hidden = true;
  byId('candidate-list').replaceChildren();
  setMessage(installError, '');
}

function updateSourceControls() {
  const isSearch = isSourceSearch(sourceKind, sourceInput.value.trim());
  byId('source-version-field').hidden = sourceKind !== 'skillhub' || isSearch;
  const submitText = sourceSubmit.querySelector('.control-label') || sourceSubmit;
  submitText.textContent = sourceBusy ? '请稍候…' : isSearch ? '搜索 ' + sourceSettings[sourceKind].name : '预览 Skill';
  sourceSubmit.disabled = sourceBusy;
  byId('pick-folder').disabled = sourceBusy;
  byId('search-prev').disabled = sourceBusy || !searchPage || searchPage.page <= 1;
  byId('search-next').disabled = sourceBusy || !searchPage?.hasMore;
  const selected = installForm.querySelectorAll('[name="candidate"]:checked').length;
  installSubmit.disabled = sourceBusy || !selected;
  installSubmit.textContent = installWriting ? '正在安装…' : '确认安装';
  byId('install-close').disabled = installWriting;
  byId('install-cancel').disabled = installWriting;
  byId('install-summary').textContent = selected ? '已选 ' + selected + ' 个 Skill' : '请选择要安装的 Skill';
  installForm.querySelector('fieldset').disabled = installWriting;
  for (const control of installForm.querySelectorAll('select')) control.disabled = installWriting;
  for (const button of sourceButtons) button.disabled = sourceBusy;
  for (const button of byId('search-results').querySelectorAll('button')) button.disabled = sourceBusy;
  for (const control of [sourceInput, sourceVersion]) control.readOnly = sourceBusy;
}

async function withSourceRequest(work, errorTarget = sourceError) {
  if (sourceBusy) return;
  sourceBusy = true;
  setMessage(errorTarget, '');
  updateSourceControls();
  try {
    await work();
  } catch (error) {
    setMessage(errorTarget, describeError(error));
  } finally {
    sourceBusy = false;
    updateSourceControls();
  }
}

function changeSource(kind) {
  sourceDrafts.set(sourceKind, { input: sourceInput.value, version: sourceVersion.value });
  sourceKind = kind;
  const settings = sourceSettings[kind];
  const draft = sourceDrafts.get(kind);
  sourceInput.value = draft?.input ?? '';
  sourceVersion.value = draft?.version ?? '';
  byId('source-label').textContent = settings.label;
  sourceInput.placeholder = settings.placeholder;
  byId('source-hint').textContent = settings.hint;
  byId('pick-folder').hidden = kind !== 'local';
  for (const button of sourceButtons) button.setAttribute('aria-pressed', String(button.dataset.source === kind));
  clearInstallPreview();
  clearSearch();
  setMessage(sourceError, '');
  updateSourceControls();
}

function clearSearch() {
  searchPage = undefined;
  byId('search-section').hidden = true;
  byId('search-results').replaceChildren();
  byId('search-status').textContent = '';
}

function entryText(title, summary) {
  const text = document.createElement('span');
  const name = document.createElement('strong');
  name.textContent = title;
  text.append(name);
  if (summary) {
    const details = document.createElement('small');
    details.textContent = summary;
    text.append(details);
  }
  return text;
}

function skillPreviewText(skill, prefix = '') {
  const declared = skill.declaredVersion && skill.declaredVersion !== skill.version
    ? '声明 ' + skill.declaredVersion : '';
  return entryText(skill.name, [prefix, versionLabel(skill.version, skill.revision), declared, skill.description].filter(Boolean).join(' · '));
}

function renderSearch() {
  const { kind, items, page, hasMore } = searchPage;
  const github = kind === 'github';
  const title = github ? 'GitHub 仓库搜索结果' : 'SkillHub 搜索结果';
  const resultsList = byId('search-results');
  resultsList.replaceChildren();
  byId('search-title').textContent = title;
  byId('search-status').textContent = title + '，第 ' + page + ' 页，' + items.length + ' 条';
  byId('search-section').hidden = false;
  byId('search-pages').hidden = page === 1 && !hasMore;
  byId('search-page').textContent = '第 ' + page + ' 页';
  if (!items.length) {
    const empty = document.createElement('li');
    empty.className = 'hint';
    empty.textContent = github ? '没有找到匹配的公开仓库。请换个仓库名或粘贴仓库链接。'
      : '没有找到匹配的 Skill。可以换个关键词或粘贴详情链接。';
    resultsList.append(empty);
  }
  for (const result of items) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'result-button';
    button.title = '预览 ' + result.name;
    button.append(github ? entryText(result.name, result.description) : skillPreviewText(result, result.publisher));
    button.addEventListener('click', () => {
      if (!github) sourceInput.value = result.input;
      withSourceRequest(() => previewSource(getSource(kind, result.input, sourceVersion.value), github ? result.name : ''));
    });
    li.append(button);
    resultsList.append(li);
  }
}

async function searchSources(kind, query, page) {
  clearInstallPreview();
  const data = await api('search', { kind, query, page });
  searchPage = { ...data, kind, query };
  renderSearch();
}

async function previewSource(source, repositoryName = '', previousSelection) {
  clearInstallPreview();
  const data = await api('preview', { source });
  if (!data.candidates.length) throw new Error('此来源没有可安装的 Skill。');
  installPreview = { ...data, source, repositoryName };
  const list = byId('candidate-list');
  for (const candidate of data.candidates) {
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    label.className = 'candidate';
    checkbox.type = 'checkbox';
    checkbox.name = 'candidate';
    checkbox.value = candidate.key;
    checkbox.checked = previousSelection ? previousSelection.get(candidate.key) === candidate.name : data.candidates.length === 1;
    label.append(checkbox, skillPreviewText(candidate));
    list.append(label);
  }
  const candidateTitle = '发现 ' + data.candidates.length + ' 个可安装 Skill';
  byId('candidate-title').textContent = repositoryName ? repositoryName + ' · ' + candidateTitle : candidateTitle;
  installForm.hidden = false;
  if (searchPage?.items.length) installForm.scrollIntoView({ block: 'nearest' });
}

function reflectProject(projectPath, loading) {
  const text = byId('project-name');
  text.textContent = projectPath || (loading ? '正在读取…' : '未绑定项目');
  chooseProject.title = projectPath || '选择本地项目，或继续管理个人 Skill。';
  chooseProject.setAttribute('aria-label', projectPath ? '切换当前项目' : '选择项目');
  byId('project-action-label').textContent = projectPath ? '更换' : '选择';
  byId('project-scope-option').disabled = !projectPath;
  if (!projectPath) byId('install-scope').value = 'personal';
}

function openProjectDialog() {
  if (sourceBusy || statusWrites.size > 0) {
    notify('请等当前操作完成后再切换项目。', 'error');
    return;
  }
  setMessage(projectError, '');
  projectInput.value = inventory.projectPath || '';
  byId('project-current').textContent = inventory.projectPath || '未绑定项目';
  byId('clear-project').hidden = !inventory.projectPath;
  projectDialog.showModal();
}

async function withProjectRequest(work) {
  if (projectBusy) return;
  projectBusy = true;
  setMessage(projectError, '');
  const controls = [...projectDialog.querySelectorAll('button, input')];
  for (const control of controls) control.disabled = true;
  try {
    await work();
  } catch (error) {
    setMessage(projectError, describeError(error));
  } finally {
    projectBusy = false;
    for (const control of controls) control.disabled = false;
  }
}

async function selectProject(projectPath) {
  const selected = await api('setProject', { projectPath });
  clearInstallPreview();
  availableUpdates.clear();
  updateSourceControls();
  inventory = { items: [], projectPath: selected.projectPath, loading: true, error: null };
  reflectProject(selected.projectPath, true);
  renderInventory();
  notify('');
  closeOverlay(projectDialog);
  await refreshInventory();
}

async function refreshInventory() {
  const request = ++inventoryRequest;
  byId('refresh').disabled = true;
  try {
    const data = await api('list');
    if (request !== inventoryRequest) return;
    inventory = { ...data, loading: false, error: null };
    reflectProject(data.projectPath, false);
    if (nativeBridge && detailsDialog.open) {
      const latest = data.items.find(item => item.id === detailItem.id);
      if (!latest || latest.path !== detailItem.path || (detailsDialog.hasAttribute('data-uninstall') && !latest.uninstallable)) {
        closeOverlay(detailsDialog);
        notify('原技能已变更，请在列表中重新选择。', 'error');
      } else {
        reflectSkillDetails(latest);
      }
    }
  } catch (error) {
    if (request !== inventoryRequest) return;
    inventory.error = error === connectionError ? '请恢复连接后再读取技能列表。' : describeError(error);
    inventory.loading = false;
    reflectProject(inventory.projectPath, false);
  } finally {
    if (request === inventoryRequest) {
      byId('refresh').disabled = statusWrites.size > 0;
      renderInventory();
    }
  }
}

function reflectSkillDetails(item) {
  detailItem = item;
  byId('skill-details-name').textContent = item.name;
  byId('skill-detail-intro').hidden = !item.description;
  byId('skill-detail-description').textContent = item.description || '';
  byId('skill-detail-scope').textContent = scopeLabels[item.scope] || item.scope;
  byId('skill-detail-status').textContent = statusLabels[item.status];
  byId('skill-detail-version').textContent = item.version || '未声明版本';
  const declared = item.declaredVersion !== item.version ? item.declaredVersion : '';
  byId('skill-detail-declared-field').hidden = !declared;
  byId('skill-detail-declared').textContent = declared || '';
  byId('skill-detail-path').textContent = item.path;
  byId('skill-detail-revision').textContent = item.revision || '无';
  byId('skill-detail-origin').textContent = item.source?.input || '未记录';
  setMessage(byId('skill-detail-readonly'), item.writable ? '' : item.error || '由系统或插件维护');
  byId('skill-detail-footer').hidden = !item.uninstallable;
}

function openSkillDetails(item) {
  reflectSkillDetails(item);
  showUninstallConfirmation(false);
  detailsDialog.showModal();
  detailsDialog.querySelector('.overlay-body').scrollTop = 0;
}

function showUninstallConfirmation(visible) {
  byId('skill-details-caption').textContent = visible ? '确认卸载' : '技能详情';
  detailsDialog.toggleAttribute('data-uninstall', visible);
  byId('skill-detail-body').hidden = visible;
  uninstallForm.hidden = !visible;
  uninstallButton.hidden = visible;
  byId('skill-uninstall-actions').hidden = !visible;
  setMessage(uninstallError, '');
  if (visible) {
    detailsDialog.setAttribute('aria-describedby', 'skill-uninstall-description');
    uninstallForm.reset();
    byId('skill-uninstall-backup-default').textContent = detailItem.uninstallBackupPath;
    reflectUninstallOptions();
    uninstallForm.scrollTop = 0;
  } else {
    detailsDialog.removeAttribute('aria-describedby');
  }
}

function reflectUninstallOptions() {
  const backup = uninstallBackup.checked;
  const custom = backup && uninstallBackupMode.value === 'custom';
  const busy = uninstallPicking || uninstallWriting;
  byId('skill-uninstall-backup-settings').hidden = !backup;
  byId('skill-uninstall-backup-default').hidden = custom;
  byId('skill-uninstall-backup-custom').hidden = !custom;
  byId('skill-uninstall-permanent').hidden = backup;
  uninstallBackup.disabled = busy;
  uninstallBackupMode.disabled = !backup || busy;
  uninstallBackupPath.disabled = !custom || busy;
  uninstallBrowse.disabled = !custom || busy;
  uninstallCancel.disabled = busy;
  uninstallConfirm.disabled = busy;
  detailsDialog.querySelector('.dialog-close').disabled = busy;
  if (backup) uninstallConfirm.removeAttribute('aria-describedby');
  else uninstallConfirm.setAttribute('aria-describedby', 'skill-uninstall-permanent');
  uninstallConfirm.textContent = uninstallWriting ? '正在卸载…' : backup ? '确认卸载' : '永久删除并卸载';
}

function makeSkillRow(item) {
  const row = byId('skill-row').content.firstElementChild.cloneNode(true);
  const place = (selector, value) => {
    row.querySelector(selector).textContent = value;
  };
  row.dataset.scope = item.scope;
  row.dataset.state = item.status;
  row.dataset.skillId = item.id;
  place('.skill-name', item.name);
  place('.skill-description', item.description || '');
  place('.skill-scope', scopeLabels[item.scope] || item.scope);
  place('.skill-version', versionLabel(item.version, item.revision));
  place('.skill-source', sourceName(item.source));
  row.querySelector('.skill-description').hidden = !item.description;
  const statusField = row.querySelector('.status-field');
  const statusSelect = statusField.querySelector('select');
  const updateButton = row.querySelector('.update-button');
  const details = row.querySelector('.skill-details-button');
  details.setAttribute('aria-label', '详情 · ' + item.name);
  details.addEventListener('click', () => openSkillDetails(item));
  statusField.dataset.state = item.status;
  statusSelect.value = item.status;
  statusSelect.setAttribute('aria-label', item.name + '的调用方式');
  statusSelect.disabled = !item.writable || statusWrites.has(item.id);
  if (!item.writable) statusField.title = item.error || '由系统或插件维护';
  updateButton.hidden = !item.writable;
  updateButton.disabled = statusWrites.has(item.id);
  updateButton.textContent = item.source ? '检查更新' : '设置来源';
  updateButton.setAttribute('aria-label', item.name + ' · ' + updateButton.textContent);
  statusSelect.addEventListener('change', async () => {
    const selected = statusSelect.value;
    if (statusWrites.has(item.id)) return;
    statusWrites.add(item.id);
    byId('refresh').disabled = true;
    statusSelect.disabled = true;
    updateButton.disabled = true;
    try {
      const { item: saved } = await api('setStatus', { id: item.id, status: selected });
      inventory.items = inventory.items.map((entry) => entry.id === saved.id ? saved : entry);
      item = saved;
      notify('已将 ' + item.name + ' 设为「' + statusLabels[item.status] + '」。已打开的对话可能需要重开后刷新配置。');
    } catch (error) {
      notify(describeError(error), 'error');
    } finally {
      statusSelect.value = item.status;
      statusField.dataset.state = item.status;
      row.dataset.state = item.status;
      statusSelect.disabled = false;
      updateButton.disabled = false;
      statusWrites.delete(item.id);
      byId('refresh').disabled = statusWrites.size > 0;
      if (!row.isConnected) renderInventory();
    }
  });
  updateButton.addEventListener('click', () => openUpdate(item));
  row.querySelector('.skill-update-available').addEventListener('click', () => openUpdate(item));
  return row;
}

function hasUpdate(item) {
  const checked = availableUpdates.get(item.id);
  return !!checked && checked.version === item.version && checked.revision === item.revision;
}

function renderInventory() {
  const focused = document.activeElement;
  const focusedId = focused?.closest('[data-skill-id]')?.dataset.skillId;
  const focusedAction = focused?.dataset.cardAction;
  inventoryRows.clear();
  const counts = { all: inventory.items.length, personal: 0, project: 0, provided: 0 };
  for (const item of inventory.items) {
    counts[scopeGroup(item)] += 1;
    inventoryRows.set(item.id, makeSkillRow(item));
  }
  for (const badge of document.querySelectorAll('[data-scope-count]')) {
    badge.textContent = counts[badge.dataset.scopeCount];
  }
  inventoryList.replaceChildren(...inventoryRows.values());
  filterInventory();
  const row = inventoryRows.get(focusedId);
  if (row && !row.hidden && focusedAction) {
    const action = row.querySelector('[data-card-action="' + focusedAction + '"]');
    const target = action && !action.hidden && !action.disabled ? action : row.querySelector('.skill-details-button');
    target.focus({ preventScroll: true });
  }
}

function scopeGroup(item) {
  return item.scope === 'system' || item.scope === 'plugin' ? 'provided' : item.scope;
}

function filterInventory() {
  const query = byId('item-search').value.trim().toLocaleLowerCase();
  let visible = 0;
  for (const item of inventory.items) {
    const matches = (inventoryFilter === 'all' || inventoryFilter === scopeGroup(item))
      && (!query || [item.name, item.description, item.version, item.revision, item.declaredVersion]
        .some((field) => field?.toString().toLocaleLowerCase().includes(query)));
    inventoryRows.get(item.id).hidden = !matches;
    if (matches) visible += 1;
  }
  inventoryList.hidden = !visible;
  byId('inventory-state').hidden = visible > 0;
  const countText = inventory.loading
    ? '正在读取技能列表…'
    : visible === inventory.items.length
      ? '共 ' + inventory.items.length + ' 个技能'
      : '显示 ' + visible + ' / ' + inventory.items.length + ' 个技能';
  byId('count').dataset.base = countText;
  reflectUpdateMarkers();
  if (inventory.error) {
    byId('inventory-state-title').textContent = '无法读取技能列表';
    byId('inventory-state-description').textContent = inventory.error;
    if (visible && !connectionError) notify(inventory.error, 'error');
  } else if (inventory.loading) {
    byId('inventory-state-title').textContent = '正在读取技能列表';
    byId('inventory-state-description').textContent = '正在检查此电脑上的 Skill。';
  } else if (inventory.items.length) {
    byId('inventory-state-title').textContent = '没有匹配的 Skill';
    byId('inventory-state-description').textContent = '试试不同的关键词或范围。';
  } else if (!inventory.loading) {
    byId('inventory-state-title').textContent = '还没有安装 Skill';
    byId('inventory-state-description').textContent = '选择一种安装来源开始。';
  }
}

function reflectUpdateMarkers() {
  let updateCount = 0;
  for (const item of inventory.items) {
    const row = inventoryRows.get(item.id);
    const hasNewVersion = hasUpdate(item);
    const button = row.querySelector('.skill-update-available');
    button.hidden = !hasNewVersion;
    if (hasNewVersion) {
      const { label } = availableUpdates.get(item.id);
      button.textContent = '可更新到 ' + label;
      if (!row.hidden) updateCount += 1;
    }
  }
  const count = byId('count');
  count.textContent = count.dataset.base + (updateCount ? ' · ' + updateCount + ' 个可更新' : '');
}

function applyInventoryView(view) {
  inventoryList.dataset.layout = view;
  for (const button of viewButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.viewOption === view));
  }
}

function reflectUpdateSource() {
  const kind = updateForm.elements.namedItem('kind').value;
  const settings = sourceSettings[kind];
  const input = byId('update-source-input');
  const referenceLabels = { github: 'GitHub 完整仓库名或链接', skillhub: 'SkillHub 链接或标识' };
  byId('update-source-label').textContent = referenceLabels[kind] || settings.label;
  byId('update-version-field').hidden = kind !== 'skillhub';
  const referenceExamples = { github: 'owner/repo 或 GitHub 链接', skillhub: '@发布者/技能名' };
  input.placeholder = referenceExamples[kind] || settings.placeholder;
}

function openUpdate(item) {
  if (updateWriting) return;
  updateItem = item;
  updatePreview = undefined;
  updateForm.reset();
  reflectUpdateSource();
  updateForm.hidden = !!item.source;
  setMessage(updateError, '');
  byId('update-review').hidden = true;
  byId('update-progress').hidden = true;
  byId('update-item-name').textContent = item.name;
  byId('update-title').textContent = item.source ? '检查更新' : '设置更新来源';
  updateDialog.showModal();
  if (item.source) checkUpdate();
}

async function checkUpdate(source) {
  const request = ++updateRequest;
  const item = updateItem;
  const isCurrent = () => request === updateRequest && updateDialog.open && !updateDialog.hasAttribute('data-closing');
  const controls = [...updateForm.querySelectorAll('button, input, select'), byId('update-source-submit')];
  byId('update-progress').hidden = false;
  byId('update-review').hidden = true;
  setMessage(updateError, '');
  for (const control of controls) control.disabled = true;
  try {
    const data = await api('checkUpdate', { id: item.id, ...(source && { source }) });
    if (!isCurrent()) return;
    updatePreview = { ...data, source };
    if (data.changed) {
      availableUpdates.set(item.id, {
        version: item.version,
        revision: item.revision,
        label: data.candidate?.version || shortRevision(data.candidate?.revision) || '新版',
      });
    }
    else availableUpdates.delete(item.id);
    reflectUpdateMarkers();
    byId('update-title').textContent = '更新预览';
    byId('update-current').textContent = versionLabel(data.currentVersion, data.currentRevision);
    byId('update-current-source').textContent = sourceName(item.source);
    const candidate = data.candidate;
    const declared = candidate?.declaredVersion && candidate.declaredVersion !== candidate.version
      ? '（声明 ' + candidate.declaredVersion + '）' : '';
    byId('update-available').textContent = versionLabel(candidate?.version, candidate?.revision) + declared;
    byId('update-available-source').textContent = sourceName(source || item.source);
    byId('update-safety').hidden = !(data.changed || data.canApply);
    byId('update-message').textContent = data.changed
      ? '应用更新后将保留当前的「' + statusLabels[item.status] + '」设置。'
      : data.canApply
        ? '版本内容相同，可以保存此更新来源。'
        : '已安装版本与此来源一致。';
    updateConfirm.textContent = data.changed ? '确认应用更新' : '保存来源';
    updateConfirm.hidden = !data.token || !(data.changed || data.canApply);
    updateForm.hidden = true;
    byId('update-review').hidden = false;
  } catch (error) {
    if (isCurrent()) setMessage(updateError, describeError(error));
  } finally {
    if (isCurrent()) {
      byId('update-progress').hidden = true;
      for (const control of controls) control.disabled = false;
    }
  }
}

for (const button of sourceButtons) {
  button.addEventListener('click', () => {
    if (button.dataset.source !== sourceKind) changeSource(button.dataset.source);
  });
}
byId('open-install').addEventListener('click', () => installDialog.showModal());
for (const id of ['install-close', 'install-cancel']) {
  byId(id).addEventListener('click', () => {
    if (!installWriting) closeOverlay(installDialog);
  });
}
keepDialogOpen(installDialog, () => installWriting);
byId('dismiss-notification').addEventListener('click', () => notify(''));
sourceInput.addEventListener('input', () => {
  clearInstallPreview();
  if (searchPage?.kind === 'github') clearSearch();
  setMessage(sourceError, '');
  updateSourceControls();
});
sourceVersion.addEventListener('input', () => {
  clearInstallPreview();
  updateSourceControls();
});
sourceForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const input = sourceInput.value.trim();
  if (!input) {
    setMessage(sourceError, '请填写安装来源。');
    sourceInput.focus();
    return;
  }
  withSourceRequest(() => {
    if (isSourceSearch(sourceKind, input)) return searchSources(sourceKind, input, 1);
    clearSearch();
    return previewSource(getSource(sourceKind, input, sourceVersion.value));
  });
});
byId('search-prev').addEventListener('click', () => withSourceRequest(() => searchSources(searchPage.kind, searchPage.query, searchPage.page - 1)));
byId('search-next').addEventListener('click', () => withSourceRequest(() => searchSources(searchPage.kind, searchPage.query, searchPage.page + 1)));
byId('pick-folder').addEventListener('click', () => withSourceRequest(async () => {
  const { path } = await api('pickFolder');
  if (!path) return;
  clearInstallPreview();
  sourceInput.value = path;
}));
installForm.addEventListener('change', updateSourceControls);
installForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const form = new FormData(installForm);
  const keys = form.getAll('candidate');
  if (sourceBusy || !installPreview || !keys.length) return;
  installWriting = true;
  withSourceRequest(async () => {
    let data;
    try {
      data = await api('install', { token: installPreview.token, keys, scope: form.get('scope'), status: form.get('status') });
    } catch (error) {
      if (error.code !== 'PREVIEW_EXPIRED') throw error;
      const { source, repositoryName, candidates } = installPreview;
      const selected = new Map(candidates.filter(item => keys.includes(item.key)).map(item => [item.key, item.name]));
      await previewSource(source, repositoryName, selected);
      setMessage(installError, '原预览已失效，已重新获取。请核对内容并再次确认安装。');
      return;
    }
    notify('已安装 ' + (data.items?.length ?? keys.length) + ' 个 Skill。已打开的对话可能需要重开后才能识别。');
    clearInstallPreview();
    clearSearch();
    closeOverlay(installDialog);
    await refreshInventory();
  }, installError).finally(() => {
    installWriting = false;
    updateSourceControls();
  });
});

for (const button of scopeButtons) {
  button.addEventListener('click', () => {
    inventoryFilter = button.dataset.scope;
    for (const control of scopeButtons) control.setAttribute('aria-pressed', String(control === button));
    filterInventory();
  });
}
try {
  if (localStorage.getItem(layoutPreference) === 'grid') applyInventoryView('grid');
} catch {
  // A sandboxed Codex panel may block storage.
}
for (const button of viewButtons) {
  button.addEventListener('click', () => {
    const view = button.dataset.viewOption;
    applyInventoryView(view);
    try {
      localStorage.setItem(layoutPreference, view);
    } catch {
      // The selected view still works until this panel closes.
    }
  });
}
keepDialogOpen(detailsDialog, () => uninstallWriting || uninstallPicking);
uninstallButton.addEventListener('click', () => {
  if (!detailItem?.uninstallable) return;
  byId('skill-uninstall-scope').textContent = scopeLabels[detailItem.scope];
  byId('skill-uninstall-path').textContent = detailItem.path.replace(/[\\/]SKILL\.md$/i, '');
  showUninstallConfirmation(true);
  uninstallCancel.focus();
});
uninstallCancel.addEventListener('click', () => {
  showUninstallConfirmation(false);
  uninstallButton.focus();
});
for (const field of [uninstallBackup, uninstallBackupMode]) {
  field.addEventListener('change', () => {
    setMessage(uninstallError, '');
    reflectUninstallOptions();
  });
}
uninstallBackupPath.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing) event.preventDefault();
});
uninstallBrowse.addEventListener('click', async () => {
  if (uninstallBrowse.disabled) return;
  uninstallPicking = true;
  reflectUninstallOptions();
  setMessage(uninstallError, '');
  try {
    const { path } = await api('pickFolder', { purpose: 'backup' });
    if (path) uninstallBackupPath.value = path;
  } catch (error) {
    setMessage(uninstallError, describeError(error));
  } finally {
    uninstallPicking = false;
    reflectUninstallOptions();
    uninstallBrowse.focus();
  }
});
uninstallForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (event.submitter !== uninstallConfirm || uninstallWriting || uninstallPicking
    || uninstallForm.hidden || !detailItem?.uninstallable) return;
  const { id, name } = detailItem;
  const options = { id, backup: uninstallBackup.checked };
  if (options.backup && uninstallBackupMode.value === 'custom') {
    options.backupPath = uninstallBackupPath.value.trim();
    if (!options.backupPath) {
      setMessage(uninstallError, '请选择或填写本机备份文件夹的绝对路径。');
      uninstallBackupPath.focus();
      return;
    }
  }
  uninstallWriting = true;
  reflectUninstallOptions();
  setMessage(uninstallError, '');
  try {
    const { backup, cleanupPending } = await api('uninstall', options);
    const closed = new Promise(resolve => detailsDialog.addEventListener('close', resolve, { once: true }));
    closeOverlay(detailsDialog);
    await closed;
    inventoryRequest += 1;
    inventory.items = inventory.items.filter(item => item.id !== id);
    availableUpdates.delete(id);
    byId('refresh').disabled = statusWrites.size > 0;
    renderInventory();
    byId('item-search').focus({ preventScroll: true });
    let message = '已卸载 ' + name + '。';
    if (backup) message += '备份保存在 ' + backup + '。';
    else if (!cleanupPending) message += '安装文件已永久删除。';
    if (cleanupPending) message += '临时目录未能清理，请检查 ' + cleanupPending + '。';
    notify(message, cleanupPending ? 'error' : 'success');
  } catch (error) {
    setMessage(uninstallError, describeError(error));
  } finally {
    uninstallWriting = false;
    reflectUninstallOptions();
  }
});
byId('item-search').addEventListener('input', filterInventory);
byId('refresh').addEventListener('click', () => {
  notify('');
  refreshInventory();
});
chooseProject.hidden = false;
chooseProject.addEventListener('click', openProjectDialog);
byId('browse-project').addEventListener('click', () => withProjectRequest(async () => {
  const { path } = await api('pickFolder', { purpose: 'project' });
  if (path) projectInput.value = path;
}));
byId('clear-project').addEventListener('click', () => withProjectRequest(() => selectProject(null)));
projectForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const value = projectInput.value.trim();
  if (!value) {
    setMessage(projectError, '请输入本地项目文件夹的绝对路径。');
    projectInput.focus();
    return;
  }
  withProjectRequest(() => selectProject(value));
});
keepDialogOpen(projectDialog, () => projectBusy);

byId('update-source-kind').addEventListener('change', () => {
  byId('update-source-input').value = '';
  reflectUpdateSource();
});
updateForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const form = new FormData(updateForm);
  const source = getSource(form.get('kind'), form.get('input'), form.get('version'));
  if (!source.input) {
    setMessage(updateError, '请填写更新来源。');
    return;
  }
  checkUpdate(source);
});
byId('update-done').addEventListener('click', () => closeOverlay(updateDialog));
updateDialog.addEventListener('close', () => {
  updateRequest += 1;
  for (const control of updateForm.querySelectorAll('button, input, select')) control.disabled = false;
  byId('update-source-submit').disabled = false;
});
keepDialogOpen(updateDialog, () => updateWriting);
updateConfirm.addEventListener('click', async () => {
  const id = updateItem.id;
  const token = updatePreview.token;
  if (!token) return;
  updateWriting = true;
  updateConfirm.disabled = true;
  updateDialog.querySelector('.dialog-close').disabled = true;
  byId('update-done').disabled = true;
  setMessage(updateError, '');
  try {
    const { item } = await api('update', { id, token });
    availableUpdates.delete(id);
    const action = updatePreview?.changed ? '已更新 ' : '已保存来源 · ';
    closeOverlay(updateDialog);
    notify(action + item.name + '（' + versionLabel(item.version, item.revision) + '）。');
    await refreshInventory();
  } catch (error) {
    if (error.code === 'PREVIEW_EXPIRED' && updateDialog.open) {
      const { source } = updatePreview;
      updatePreview = undefined;
      await checkUpdate(source);
      if (!updatePreview && source) updateForm.hidden = false;
      if (updatePreview?.token) setMessage(updateError, '原预览已失效，已重新检查。请核对内容并再次确认。');
    } else if (updateDialog.open) setMessage(updateError, describeError(error));
    else notify(describeError(error), 'error');
  } finally {
    updateWriting = false;
    updateConfirm.disabled = false;
    updateDialog.querySelector('.dialog-close').disabled = false;
    byId('update-done').disabled = false;
  }
});

updateSourceControls();
refreshInventory();
