import { getOverview, getProject, saveProject, removeProject, saveRecording, removeRecordings, getAllData, importBackup } from './storage.js';
import { createRecorder, exportAudio, playSendSound } from './audio.js';

// 平台会在页面右下角注入悬浮徽章;检测到后给底部控件留出空间,避免误触。
function syncBadgeSpace() {
  document.documentElement.classList.toggle('has-zcode-badge', Boolean(document.getElementById('zcode-site-badge')));
}
syncBadgeSpace();
new MutationObserver(syncBadgeSpace).observe(document.body, { childList: true });

// 原生安卓 App(WebView)里:系统手势区已由原生层排除,底部按钮无需额外抬高;录音走原生降噪管线。
if (window.AndroidBridge) document.documentElement.classList.add('native-app');

// Android WebView 长按会因文本选择触发 touchcancel(掐断按住说话),全局拦截选择与长按菜单事件
document.addEventListener('selectstart', event => event.preventDefault());
document.addEventListener('contextmenu', event => event.preventDefault());

const $ = selector => document.querySelector(selector);
const holdButton = $('#record');
const projectDialog = $('#project-dialog');
const confirmDialog = $('#confirm-dialog');
const exportDialog = $('#export-dialog');
const actionDialog = $('#action-dialog');
const settingsDialog = $('#settings-dialog');
const prompter = $('#prompter-scroll');
const studio = $('#studio');
const studioBoard = $('#studio-board');
const audio = new Audio();
const messageTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const id = () => crypto.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2);
const exportGapKey = 'vpa-default-export-gap';
const initialExportGap = '0.15';
const exportGaps = new Map([
  ['0', '无停顿'],
  ['0.15', '0.15 秒'],
  ['0.25', '0.25 秒'],
  ['0.5', '0.5 秒'],
  ['1', '1 秒'],
  ['2', '2 秒'],
  ['3', '3 秒'],
]);
let project;
let recordings = [];
let prompterView = false;
let prompterGesture;
let hasDraggedPrompter = false;
let unsentRecording;
let selection = null;
let playing;
let trackURL;
let editorProject;
let readyExport;
let exportPlan;
let exporting = false;
let recordingCommit = false;
let projectCommit = false;
let navigating = false;
let viewVersion = 0;
let toastTimer;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(className, label, action) {
  const node = element('button', className, label);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function readExportGap() {
  try {
    const value = localStorage.getItem(exportGapKey);
    if (exportGaps.has(value)) return value;
  } catch { /* Export keeps its built-in default if storage is blocked. */ }
  return initialExportGap;
}

function updateExportGapPreview() {
  const gap = $('#export-gap').value;
  $('#export-gap-preview').textContent = gap === '0' ? '无停顿' : `间隔 ${exportGaps.get(gap)}`;
}

for (const selector of ['#default-export-gap', '#export-gap']) {
  const select = $(selector);
  for (const [value, label] of exportGaps) select.add(new Option(label, value));
}

$('#app-settings').addEventListener('click', () => {
  $('#default-export-gap').value = readExportGap();
  $('#settings-status').hidden = true;
  const versionEl = $('#app-version');
  const bridge = window.AndroidBridge;
  if (bridge && typeof bridge.getVersion === 'function') {
    try {
      versionEl.textContent = `安卓 App 版本 ${bridge.getVersion()}`;
      versionEl.hidden = false;
    } catch { versionEl.hidden = true; }
  } else {
    versionEl.hidden = true;
  }
  const diagEl = $('#app-diag');
  let lastInterrupt = '';
  try { lastInterrupt = localStorage.getItem('vpa-last-interrupt') || ''; } catch { /* ignore */ }
  if (lastInterrupt) {
    diagEl.textContent = `上次录音中断:${lastInterrupt}`;
    diagEl.hidden = false;
  } else {
    diagEl.hidden = true;
  }
  const endEl = $('#app-end-diag');
  let lastEnd = '';
  try { lastEnd = localStorage.getItem('vpa-last-end') || ''; } catch { /* ignore */ }
  if (lastEnd) {
    endEl.textContent = `上次录音结束:${lastEnd}`;
    endEl.hidden = false;
  } else {
    endEl.hidden = true;
  }
  settingsDialog.showModal();
});
$('#settings-form').addEventListener('submit', event => {
  event.preventDefault();
  const value = $('#default-export-gap').value;
  if (!exportGaps.has(value)) return;
  try {
    localStorage.setItem(exportGapKey, value);
    settingsDialog.close();
    showToast('默认间隔已保存');
  } catch {
    $('#settings-status').textContent = '无法保存设置，请检查浏览器的站点存储权限。';
    $('#settings-status').hidden = false;
  }
});
$('#export-gap').addEventListener('change', updateExportGapPreview);

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : '');
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function base64ToBlob(base64, type) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: type || 'application/octet-stream' });
}

// 下载/保存文件:在安卓 App(WebView)里通过原生桥接保存到「下载」文件夹,浏览器里用常规下载。
async function downloadBlob(blob, name) {
  const bridge = window.AndroidBridge;
  if (bridge && typeof bridge.saveFile === 'function') {
    bridge.saveFile(name, await blobToBase64(blob), blob.type || 'application/octet-stream');
    return;
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function exportBackup() {
  try {
    const { projects: projectList, recordings: clipList } = await getAllData();
    const recordings = [];
    for (const clip of clipList) {
      recordings.push({
        id: clip.id,
        projectId: clip.projectId,
        duration: clip.duration,
        createdAt: clip.createdAt,
        type: clip.blob?.type || 'audio/webm',
        data: clip.blob ? await blobToBase64(clip.blob) : '',
      });
    }
    const backup = {
      app: 'vpa-backup',
      version: 1,
      exportedAt: new Date().toISOString(),
      projects: projectList,
      recordings,
    };
    const blob = new Blob([JSON.stringify(backup)], { type: 'text/plain;charset=utf-8' });
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const name = `口播练习室-备份-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.txt`;
    await downloadBlob(blob, name);
    showToast(`已导出 ${projectList.length} 个项目 · ${recordings.length} 条录音`);
  } catch (error) {
    showError(error, '导出失败，请重试。');
  }
}

async function importBackupFile(file) {
  try {
    const data = JSON.parse(await file.text());
    if (!data || data.app !== 'vpa-backup' || !Array.isArray(data.projects) || !Array.isArray(data.recordings)) {
      showToast('这不是口播练习室的备份文件');
      return;
    }
    const projectList = data.projects.filter(item =>
      item && typeof item.id === 'string' && typeof item.name === 'string');
    const recordingList = [];
    for (const item of data.recordings) {
      if (!item || typeof item.id !== 'string' || typeof item.projectId !== 'string' || typeof item.data !== 'string') continue;
      try {
        recordingList.push({
          id: item.id,
          projectId: item.projectId,
          duration: Number(item.duration) || 0,
          createdAt: Number(item.createdAt) || Date.now(),
          blob: base64ToBlob(item.data, item.type),
        });
      } catch { /* skip broken recording */ }
    }
    await importBackup(projectList, recordingList);
    settingsDialog.close();
    showHome();
    showToast(`已导入 ${projectList.length} 个项目 · ${recordingList.length} 条录音`);
  } catch (error) {
    showError(error, '导入失败：备份文件可能已损坏。');
  }
}

$('#backup-export').addEventListener('click', exportBackup);
$('#backup-import').addEventListener('click', () => $('#backup-file').click());
$('#backup-file').addEventListener('change', event => {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (file) importBackupFile(file);
});

function showToast(message) {
  const toast = $('#toast');
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.hidden = false;
  toastTimer = setTimeout(() => { toast.hidden = true; }, 3000);
}

// 录音中断诊断:记录最近一次导致录音被强制结束的原因(设置页可见),便于排查
function diagInterrupt(message) {
  try {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const stamp = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    localStorage.setItem('vpa-last-interrupt', `${stamp} ${message}`);
  } catch { /* ignore */ }
  showToast(message);
}
window.__vpaDiag = diagInterrupt;

// 每次录音结束都记一条(不弹 toast):结束方式 + 保存/取消 + 按住时长,设置页可见
function diagNote(message) {
  try {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const stamp = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    localStorage.setItem('vpa-last-end', `${stamp} ${message}`);
  } catch { /* ignore */ }
}

function showError(error, fallback) {
  console.error(error);
  showToast(fallback);
}

function timeLabel(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function showHome() {
  const version = ++viewVersion;
  stopPlayback();
  endPrompterGesture();
  prompterView = false;
  project = undefined;
  delete prompter.dataset.projectId;
  recordings = [];
  selection = null;
  studio.hidden = true;
  $('#home').hidden = false;
  window.scrollTo(0, 0);
  loadOverview(version);
  syncNativeHoldArea();
}

async function loadOverview(version) {
  try {
    const overview = await getOverview();
    if (version !== viewVersion || project) return;
    renderHome(overview.projects, overview.stats);
  } catch (error) {
    if (version !== viewVersion) return;
    $('#projects').replaceChildren(element('p', 'list-status', '无法读取本地项目'));
    showError(error, '请允许此站点使用浏览器存储后重试。');
  }
}

function renderHome(projects, stats) {
  projects.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
  const list = $('#projects');
  list.replaceChildren();
  if (!projects.length) {
    const empty = element('div', 'empty-home');
    empty.append(element('h2', '', '还没有练习项目'), element('p', '', '点右上角「新建」开始录音。'));
    list.append(empty);
    return;
  }
  for (const item of projects) {
    const info = stats.get(item.id);
    const card = element('article', 'project-card');
    const open = button('project-open', undefined, () => openProject(item.id));
    const icon = element('span', 'project-icon');
    icon.setAttribute('aria-hidden', 'true');
    icon.append(element('i', '', '🎙️'));
    const caption = element('span', 'project-info');
    const count = `${info?.count || 0} 条录音`;
    const total = info?.count ? ` · ${timeLabel(info.duration)}` : '';
    caption.append(element('span', 'project-name', item.name), element('span', 'project-meta', count + total));
    open.append(icon, caption);
    const menu = button('nav-button icon-button menu-icon', '···', () => {
      showActions(item.name, [
        { label: '编辑项目', run: () => openEditor(item) },
        { label: '删除项目', danger: true, run: () => deleteProject(item) },
      ]);
    });
    menu.setAttribute('aria-label', `${item.name}，项目操作`);
    menu.setAttribute('aria-haspopup', 'dialog');
    card.append(open, menu);
    list.append(card);
  }
}

async function deleteProject(item) {
  if (!await confirm('删除项目', `“${item.name}”及其中的稿件、录音将被永久删除。`, '删除项目')) return;
  try {
    await removeProject(item.id);
    await loadOverview(viewVersion);
    showToast('项目已删除');
  } catch (error) {
    showError(error, '无法删除项目，请重试。');
  }
}

async function openProject(projectId) {
  const version = ++viewVersion;
  try {
    const data = await getProject(projectId);
    if (version !== viewVersion) return;
    if (!data.project) {
      showHome();
      showToast('这个项目已被删除');
      return;
    }
    stopPlayback();
    project = data.project;
    recordings = data.recordings;
    unsentRecording = undefined;
    selection = null;
    prompterView = false;
    $('#home').hidden = true;
    studio.hidden = false;
    renderStudio();
    scrollToLatestClip();
    window.scrollTo(0, 0);
  } catch (error) {
    showError(error, '无法打开项目，请重试。');
  }
}

async function refreshProject(projectId) {
  const data = await getProject(projectId);
  if (project?.id !== projectId) return false;
  if (!data.project) {
    showHome();
    showToast('这个项目已被删除');
    return false;
  }
  project = data.project;
  recordings = data.recordings;
  return true;
}

function scriptText(item) {
  return item?.script ?? item?.segments?.map(segment => segment.text).join('\n\n') ?? '';
}

function orderedRecordings() {
  return [...recordings].sort((a, b) => a.createdAt - b.createdAt);
}

function renderStudio() {
  $('#project-title').textContent = project.name;
  $('#project-title').title = project.name;
  renderClips();
  renderPrompter();
}

function positionKey(projectId) {
  return `vpa-prompter-position:${projectId}`;
}

function renderPrompter() {
  const text = scriptText(project);
  const readingText = $('#prompter-text');
  if (readingText.textContent !== text) readingText.textContent = text;
  readingText.hidden = !text;
  $('#prompter-empty').hidden = Boolean(text);
  if (prompter.dataset.projectId !== project.id) {
    let savedPosition = 0;
    try { savedPosition = Number(localStorage.getItem(positionKey(project.id))) || 0; } catch { /* optional */ }
    prompter.dataset.projectId = project.id;
    prompter.scrollTop = savedPosition;
  }
  updatePrompterProgress();
  renderPrompterMode();
}

function updatePrompterProgress() {
  if (!project) return;
  const travel = prompter.scrollHeight - prompter.clientHeight;
  $('#prompter-progress').hidden = !scriptText(project) || travel < 3;
  $('#prompter-progress span').style.width = `${travel > 0 ? Math.max(0, Math.min(100, prompter.scrollTop / travel * 100)) : 0}%`;
}

prompter.addEventListener('scroll', () => {
  if (!project || project.id !== prompter.dataset.projectId) return;
  updatePrompterProgress();
  try { localStorage.setItem(positionKey(project.id), String(prompter.scrollTop)); } catch { /* optional */ }
}, { passive: true });
new ResizeObserver(updatePrompterProgress).observe(prompter);
$('#add-script').addEventListener('click', () => editActiveProject(true));

function renderClipTray() {
  const hasScript = Boolean(scriptText(project));
  const hasClips = Boolean(recordings.length);
  $('#clip-tray').hidden = !hasClips;
  $('#prompter').hidden = !hasScript && hasClips;
  $('#select-clips').hidden = !hasClips;
  $('#studio-menu').hidden = Boolean(selection);
  studioBoard.classList.toggle('has-script', hasScript);
  renderPrompterMode();
  renderSendStatus();
}

function scrollToLatestClip() {
  const list = $('#clips');
  list.scrollTop = list.scrollHeight;
}

function renderClips() {
  endPrompterGesture();
  const list = orderedRecordings();
  const clipList = $('#clips');
  const scrollTop = clipList.scrollTop;
  const selectButton = $('#select-clips');
  clipList.replaceChildren();
  selectButton.textContent = selection ? '完成' : '选择';
  let lastTime;
  list.forEach((clip, index) => {
    const length = timeLabel(clip.duration);
    const name = `第 ${index + 1} 条语音，时长 ${length}`;
    const row = element('div', 'clip-row');
    const control = button('clip-button', undefined, event => clickClip(event));
    control.dataset.clipId = clip.id;
    control.dataset.label = name;
    control.style.width = `${Math.min(218, 83 + (Number(clip.duration) || 0) * 4)}px`;
    const waveform = element('span', 'play-icon');
    waveform.setAttribute('aria-hidden', 'true');
    waveform.append(element('i'), element('i'), element('i'));
    if (selection) control.append(selectionMark());
    const seconds = Math.max(1, Math.round(Number(clip.duration) || 0));
    control.append(waveform, element('span', 'clip-length', seconds < 60 ? `${seconds}″` : length));
    const recordedAt = clip.createdAt || project.createdAt;
    if (lastTime === undefined || recordedAt - lastTime > 5 * 60 * 1000) {
      const date = new Date(recordedAt);
      const day = date.toDateString() === new Date().toDateString() ? '' : `${date.getMonth() + 1}/${date.getDate()} `;
      const timestamp = element('time', 'clip-day', day + messageTime.format(date));
      timestamp.dateTime = date.toISOString();
      clipList.append(timestamp);
      lastTime = recordedAt;
    }
    const avatar = element('span', 'chat-avatar', '🎤');
    avatar.setAttribute('aria-hidden', 'true');
    row.append(control, avatar);
    clipList.append(row);
    addClipLongPress(control, clip);

    function clickClip(event) {
      if (control.dataset.suppressClick === 'true' && event.detail > 0) {
        delete control.dataset.suppressClick;
        return;
      }
      if (selection) {
        const index = selection.indexOf(clip.id);
        if (index === -1) selection.push(clip.id);
        else selection.splice(index, 1);
        syncSelectionControls();
      } else {
        play(clip);
      }
    }
  });
  renderClipTray();
  clipList.scrollTop = scrollTop;
  if (selection) syncSelectionControls();
  updatePlayback();
}

function selectionMark() {
  const mark = element('span', 'select-mark');
  mark.setAttribute('aria-hidden', 'true');
  return mark;
}

function addClipLongPress(control, clip) {
  let timer;
  let startX;
  let startY;
  let pointerId;
  const clear = () => { clearTimeout(timer); pointerId = undefined; };
  control.addEventListener('pointerdown', event => {
    delete control.dataset.suppressClick;
    if (selection || !event.isPrimary || event.button !== 0 || recorder.busy) return;
    pointerId = event.pointerId;
    startX = event.clientX;
    startY = event.clientY;
    timer = setTimeout(() => {
      if (!control.isConnected || selection || recorder.busy) return;
      selection = [clip.id];
      stopPlayback();
      control.dataset.suppressClick = 'true';
      $('#clips').querySelectorAll('.clip-button').forEach(item => item.prepend(selectionMark()));
      $('#select-clips').textContent = '完成';
      renderClipTray();
      syncSelectionControls();
    }, 470);
  });
  control.addEventListener('pointermove', event => {
    if (event.pointerId === pointerId && Math.hypot(event.clientX - startX, event.clientY - startY) > 12) clear();
  });
  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
    control.addEventListener(type, clear);
  }
  control.addEventListener('contextmenu', event => event.preventDefault());
}

function syncSelectionControls() {
  $('#clips').querySelectorAll('.clip-button').forEach(control => {
    const index = selection.indexOf(control.dataset.clipId);
    control.classList.toggle('selected', index >= 0);
    control.setAttribute('aria-pressed', String(index >= 0));
    control.setAttribute('aria-label', index >= 0 ? `${control.dataset.label}，导出顺序 ${index + 1}` : `选择${control.dataset.label}`);
    control.firstElementChild.textContent = index >= 0 ? index + 1 : '';
  });
  $('#delete-selected').disabled = !selection.length;
  $('#selected-count').textContent = `已选 ${selection.length} 条`;
  $('#export-clips').disabled = !selection.length;
}

function play(clip) {
  if (recorder.busy) return;
  if (playing === clip.id) {
    stopPlayback();
    return;
  }
  stopPlayback();
  trackURL = URL.createObjectURL(clip.blob);
  const url = trackURL;
  playing = clip.id;
  audio.src = url;
  updatePlayback();
  audio.play().catch(error => {
    if (trackURL !== url) return;
    stopPlayback();
    showError(error, '这条录音无法播放。');
  });
}

function stopPlayback() {
  audio.pause();
  if (trackURL) {
    audio.removeAttribute('src');
    audio.load();
    URL.revokeObjectURL(trackURL);
  }
  playing = undefined;
  trackURL = undefined;
  updatePlayback();
}

function updatePlayback() {
  if (selection) return;
  $('#clips').querySelectorAll('.clip-button').forEach(control => {
    const active = playing === control.dataset.clipId;
    control.classList.toggle('playing', active);
    control.setAttribute('aria-pressed', String(active));
    control.setAttribute('aria-label', `${active ? '停止播放' : '播放'}${control.dataset.label}`);
  });
}

audio.addEventListener('ended', stopPlayback);

let microphoneState = 'idle';
let recordInput;
let cancelArmed = false;
// 原生录音的"松手回接窗口":UP 之后极短时间内又按回来(触摸闪断/手抖误报UP),视为同一段继续录
let nativeReleaseTimer;
let nativeReleasePoint = null;
let recordStartedAt = 0;
let holdClock;

function renderSendStatus() {
  const recovery = Boolean(unsentRecording && !recordingCommit && !selection);
  $('#record-controls').hidden = recovery || Boolean(selection);
  $('#send-recovery').hidden = !recovery;
  $('#selection-controls').hidden = !selection;
  const state = cancelArmed ? 'cancel' : recordingCommit ? 'stopping' : microphoneState;
  const labels = {
    idle: ['按住说话', '松手发送 · 滑出圆弧取消'],
    pressing: ['按住说话', '松手发送 · 滑出圆弧取消'],
    requesting: ['正在启用麦克风', '首次授权后可以重新按住录音'],
    recording: ['松手发送', '手指滑出底部圆弧松手可取消'],
    cancel: ['松手取消', '手指在取消区，松手将丢弃这条语音'],
    stopping: ['正在发送…', '正在保存到当前项目'],
  };
  const [label, hint] = labels[state];
  holdButton.dataset.state = state;
  holdButton.setAttribute('aria-disabled', String(recordingCommit || state === 'stopping'));
  $('#record-label').textContent = label;
  $('#record-hint').textContent = hint;
  const feedback = $('#hold-feedback');
  feedback.hidden = state !== 'recording' && state !== 'cancel';
  feedback.dataset.state = state;
  $('#hold-instruction').textContent = state === 'cancel' ? '松手 取消' : '松手 发送语音';
  $('#hold-dome-label').textContent = state === 'cancel' ? '松手即可取消' : '手指滑出圆弧 松手取消';
  $('#hold-elapsed').hidden = state !== 'recording';
  if (state === 'recording' && !holdClock) {
    const start = performance.now();
    const tick = () => { $('#hold-elapsed').textContent = timeLabel(Math.floor((performance.now() - start) / 1000)); };
    tick();
    holdClock = setInterval(tick, 250);
  } else if (state !== 'recording') {
    clearInterval(holdClock);
    holdClock = undefined;
  }
  renderPrompterMode();
  syncNativeHoldArea();
}

const recorder = createRecorder({
  onState(state) {
    microphoneState = state;
    renderSendStatus();
  },
  onRecording(clip) {
    if (project?.id !== clip.projectId) return;
    unsentRecording = { ...clip, id: id() };
    sendRecording();
  },
  onError: showToast,
});

function renderPrompterMode() {
  const hasScript = Boolean(scriptText(project));
  const holding = Boolean(recordInput);
  const reading = prompterView || Boolean(prompterGesture?.active) || holding;
  studioBoard.classList.toggle('reading-prompter', reading);
  studioBoard.classList.toggle('prompter-view', prompterView);
  $('#prompter-done').hidden = !prompterView;
  $('#prompter-guide').hidden = !hasScript || hasDraggedPrompter || Boolean(selection);
  prompter.tabIndex = prompterView ? 0 : -1;
  prompter.setAttribute('aria-hidden', String(hasScript && !prompterView));
  $('#clip-tray').inert = prompterView;
}

function setPrompterView(open, restoreFocus = true) {
  endPrompterGesture();
  if (!open && prompter.contains(document.activeElement)) {
    (restoreFocus ? $('#studio-menu') : holdButton).focus({ preventScroll: true });
  }
  prompterView = open;
  renderPrompterMode();
  if (open) prompter.focus({ preventScroll: true });
  else if (restoreFocus) $('#studio-menu').focus({ preventScroll: true });
}

function startPrompterGesture(kind, pointerId, x, y, target) {
  if (prompterView || prompterGesture || !scriptText(project) || target.closest('button')) return;
  const gesture = { kind, pointerId, x, y, active: false };
  gesture.timer = setTimeout(() => {
    if (prompterGesture !== gesture) return;
    if (kind === 'pointer') {
      try {
        studio.setPointerCapture(pointerId);
      } catch {
        endPrompterGesture();
        return;
      }
    }
    gesture.active = true;
    renderPrompterMode();
  }, 360);
  prompterGesture = gesture;
}

function movePrompterGesture(x, y) {
  const gesture = prompterGesture;
  if (!gesture.active) {
    if (Math.hypot(x - gesture.x, y - gesture.y) > 9) endPrompterGesture();
    return;
  }
  prompter.scrollTop += gesture.y - y;
  gesture.y = y;
  hasDraggedPrompter = true;
}

function endPrompterGesture() {
  if (!prompterGesture) return;
  const { timer, kind, pointerId } = prompterGesture;
  prompterGesture = undefined;
  clearTimeout(timer);
  if (kind === 'pointer' && studio.hasPointerCapture(pointerId)) studio.releasePointerCapture(pointerId);
  renderPrompterMode();
}

studio.addEventListener('pointerdown', event => {
  if (event.pointerType !== 'touch' && event.isPrimary && event.button === 0) {
    if (prompterGesture?.kind === 'pointer') endPrompterGesture();
    startPrompterGesture('pointer', event.pointerId, event.clientX, event.clientY, event.target);
  }
});
window.addEventListener('pointermove', event => {
  if (prompterGesture?.kind === 'pointer' && prompterGesture.pointerId === event.pointerId) {
    movePrompterGesture(event.clientX, event.clientY);
  }
});
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  window.addEventListener(type, event => {
    if (prompterGesture?.kind === 'pointer' && prompterGesture.pointerId === event.pointerId) endPrompterGesture();
  }, { capture: true });
}

studio.addEventListener('touchstart', event => {
  const touch = event.changedTouches[0];
  if (!touch) return;
  if (prompterGesture?.kind === 'touch') {
    const previousId = prompterGesture.pointerId;
    const reusedId = Array.from(event.changedTouches).some(point => point.identifier === previousId);
    const stillHeld = Array.from(event.touches).some(point => point.identifier === previousId);
    if (reusedId || !stillHeld) endPrompterGesture();
  }
  startPrompterGesture('touch', touch.identifier, touch.clientX, touch.clientY, touch.target);
}, { passive: true });
studio.addEventListener('touchmove', event => {
  if (prompterGesture?.kind !== 'touch') return;
  const touch = Array.from(event.changedTouches).find(point => point.identifier === prompterGesture.pointerId);
  if (!touch) return;
  if (prompterGesture.active && event.cancelable) event.preventDefault();
  movePrompterGesture(touch.clientX, touch.clientY);
}, { passive: false });
for (const type of ['touchend', 'touchcancel']) {
  window.addEventListener(type, event => {
    if (prompterGesture?.kind !== 'touch') return;
    if (!Array.from(event.touches).some(point => point.identifier === prompterGesture.pointerId)) endPrompterGesture();
  }, { capture: true, passive: true });
}
studio.addEventListener('contextmenu', event => {
  if (prompterGesture) event.preventDefault();
});
$('#prompter-done').addEventListener('click', () => setPrompterView(false));

function startRecording(input) {
  if (!project || recordInput || recorder.busy || unsentRecording || document.querySelector('dialog[open]') || recordingCommit || navigating) return false;
  if (selection) {
    selection = null;
    renderClips();
  }
  if (prompterView) setPrompterView(false, false);
  stopPlayback();
  recordInput = input;
  if (recorder.start({ projectId: project.id })) {
    recordStartedAt = performance.now();
    return true;
  }
  recordInput = undefined;
  return false;
}

function finishRecording(discard = false, reason = '') {
  const input = recordInput;
  if (!input) return;
  if (nativeReleaseTimer) {
    clearTimeout(nativeReleaseTimer);
    nativeReleaseTimer = undefined;
    nativeReleasePoint = null;
  }
  recordInput = undefined;
  const cancelled = discard || cancelArmed;
  cancelArmed = false;
  if (reason) {
    const secs = recordStartedAt ? ((performance.now() - recordStartedAt) / 1000).toFixed(1) : '?';
    diagNote(`${reason} → ${cancelled ? '取消' : '保存'} · 按住 ${secs}s`);
  }
  recorder.release(cancelled);
  renderSendStatus();
  if (input.kind === 'pointer' && holdButton.hasPointerCapture(input.id)) holdButton.releasePointerCapture(input.id);
}

// 底部圆弧取消区:手指在圆弧内 = 正常录音,滑出圆弧(越过弧线) = 进入取消状态,松手才真正取消。
// 几何与 CSS .hold-dome 一致:170vw 宽、22vh 高的椭圆顶。
const DOME_WIDTH_RATIO = 1.7;
const DOME_HEIGHT_RATIO = 0.22;

function domeBoundaryY(x) {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const rx = w * DOME_WIDTH_RATIO / 2;
  const ry = h * DOME_HEIGHT_RATIO;
  const dx = (x - w / 2) / rx;
  const k = Math.max(0, 1 - dx * dx);
  return h - ry * Math.sqrt(k);
}

function isDiscardSwipe(x, y) {
  if (typeof x !== 'number' || typeof y !== 'number') return false;
  return y < domeBoundaryY(x);
}

function moveRecording(x, y) {
  if (!recordInput) return;
  const armed = isDiscardSwipe(x, y);
  if (armed !== cancelArmed) {
    cancelArmed = armed;
    if (armed && navigator.vibrate) navigator.vibrate(15);
    renderSendStatus();
  }
}

// 原生层接通「按住说话」的触摸(Java 直接处理上下滑动,不经过 WebView 的手势识别,和微信一样)
window.__vpaNativeHold = (phase, x, y) => {
  if (phase === 'down') {
    if (recordInput?.kind === 'native' && nativeReleaseTimer) {
      // 松手后极短时间内又按回来:接着刚才那段继续录,不打断
      clearTimeout(nativeReleaseTimer);
      nativeReleaseTimer = undefined;
      nativeReleasePoint = null;
      diagInterrupt('触摸闪断/误报松手,已自动续录');
      return;
    }
    if (!recordInput) startRecording({ kind: 'native', id: 'native', x, y });
  } else if (recordInput?.kind === 'native') {
    if (phase === 'move') {
      if (!nativeReleaseTimer) moveRecording(x, y);
    } else if (phase === 'up') {
      if (nativeReleaseTimer) return;
      nativeReleasePoint = { x, y };
      nativeReleaseTimer = setTimeout(() => {
        nativeReleaseTimer = undefined;
        const point = nativeReleasePoint;
        nativeReleasePoint = null;
        if (recordInput?.kind === 'native') finishRecording(isDiscardSwipe(point.x, point.y), '原生松手(UP)');
      }, 350);
    } else if (phase === 'cancel') {
      clearTimeout(nativeReleaseTimer);
      nativeReleaseTimer = undefined;
      nativeReleasePoint = null;
      diagInterrupt('系统取消触摸(ACTION_CANCEL)');
      finishRecording(false, 'ACTION_CANCEL');
    }
  }
};

// 告诉原生层「按住说话」按钮当前是否可点、在屏幕上的位置(CSS px);
// 原生只在按钮区生效,弹窗/选择模式/首页时交还 WebView 正常处理
function syncNativeHoldArea() {
  const bridge = window.AndroidBridge;
  if (!bridge) return;
  // 安卓底部上滑「回桌面」是强制系统手势区,App 无法排除:用系统给的高度动态留出底部空间
  if (typeof bridge.getGestureBottom === 'function') {
    try {
      const gb = Number(bridge.getGestureBottom()) || 0;
      document.documentElement.style.setProperty('--gesture-bottom', `${gb}px`);
    } catch { /* ignore */ }
  }
  if (typeof bridge.setHoldArea !== 'function') return;
  let active = false;
  let left = 0, top = 0, right = 0, bottom = 0;
  const controls = document.getElementById('record-controls');
  const dialogOpen = Boolean(document.querySelector('dialog[open]'));
  if (project && !document.getElementById('studio').hidden && controls && !controls.hidden && !dialogOpen && !selection) {
    const r = holdButton.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      active = true;
      left = r.left; top = r.top; right = r.right; bottom = r.bottom;
    }
  }
  bridge.setHoldArea(active, left, top, right, bottom);
}
window.addEventListener('resize', () => syncNativeHoldArea());
new MutationObserver(() => syncNativeHoldArea()).observe(document.body, {
  subtree: true, attributes: true, attributeFilter: ['open', 'hidden'],
});

holdButton.addEventListener('pointerdown', event => {
  if (event.pointerType === 'touch' || !event.isPrimary || event.button !== 0) return;
  event.preventDefault();
  if (!startRecording({ kind: 'pointer', id: event.pointerId, x: event.clientX, y: event.clientY })) return;
  holdButton.setPointerCapture(event.pointerId);
});
window.addEventListener('pointermove', event => {
  if (recordInput?.kind === 'pointer' && recordInput.id === event.pointerId) {
    moveRecording(event.clientX, event.clientY);
  }
});
window.addEventListener('pointerup', event => {
  if (recordInput?.kind === 'pointer' && recordInput.id === event.pointerId) {
    finishRecording(isDiscardSwipe(event.clientX, event.clientY), '鼠标松手');
  }
});
for (const type of ['pointercancel', 'lostpointercapture']) {
  holdButton.addEventListener(type, event => {
    if (recordInput?.kind === 'pointer' && recordInput.id === event.pointerId) finishRecording(true);
  });
}

// The initiating finger can remain down after the browser cancels its pointer capture.
function recordingTouch(event) {
  if (recordInput?.kind !== 'touch') return undefined;
  return Array.from(event.changedTouches).find(touch => touch.identifier === recordInput.id);
}

function recordingFingerIsHeld(event) {
  return Array.from(event.touches).some(touch => touch.identifier === recordInput.id);
}

holdButton.addEventListener('touchstart', event => {
  const touch = event.changedTouches[0];
  // 上一次触摸没有收到结束事件(例如被系统手势打断)时,先把那一段保存下来
  if (recordInput?.kind === 'touch' && (recordingTouch(event) || !recordingFingerIsHeld(event))) {
    finishRecording(false, '新触摸按下(上一段未结束)');
  }
  if (!touch || !startRecording({ kind: 'touch', id: touch.identifier, x: touch.clientX, y: touch.clientY })) return;
  if (event.cancelable) event.preventDefault();
}, { passive: false });
holdButton.addEventListener('touchmove', event => {
  const touch = recordingTouch(event);
  if (!touch) return;
  if (event.cancelable) event.preventDefault();
  moveRecording(touch.clientX, touch.clientY);
}, { passive: false });
for (const type of ['touchend', 'touchcancel']) {
  window.addEventListener(type, event => {
    if (recordInput?.kind !== 'touch' || recordingFingerIsHeld(event)) return;
    const touch = recordingTouch(event);
    // 系统中断(touchcancel)时不要丢弃录音:和正常松手一样保存(除非手指在取消区)
    finishRecording(touch ? isDiscardSwipe(touch.clientX, touch.clientY) : false, '触摸松手');
  }, { capture: true, passive: true });
}

holdButton.addEventListener('contextmenu', event => event.preventDefault());
holdButton.addEventListener('keydown', event => {
  if (event.key !== ' ' && event.key !== 'Enter') return;
  event.preventDefault();
  if (!event.repeat) startRecording({ kind: 'keyboard', id: event.key });
});
document.addEventListener('keyup', event => {
  if (recordInput?.kind === 'keyboard' && event.key === recordInput.id) finishRecording(false, '键盘松手');
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  endPrompterGesture();
  if (prompterView) setPrompterView(false);
  finishRecording(true);
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) return;
  if (recordInput) diagInterrupt('页面被隐藏(visibilitychange)');
  endPrompterGesture();
  // 切到后台/被系统打断时,把已经录到的这一段保存下来,而不是丢弃
  finishRecording(false, '页面隐藏(visibilitychange)');
});
window.addEventListener('blur', () => {
  if ((recordInput?.kind === 'touch' || recordInput?.kind === 'native') && !document.hidden) return;
  if (recordInput) diagInterrupt('窗口失焦(blur)');
  endPrompterGesture();
  finishRecording(false, '窗口失焦(blur)');
});

async function sendRecording() {
  if (!unsentRecording || recordingCommit) return;
  const saved = unsentRecording;
  recordingCommit = true;
  renderSendStatus();
  try {
    await saveRecording(saved);
    unsentRecording = undefined;
    navigator.storage?.persist?.().catch(() => {});
    playSendSound();
    if (await refreshProject(saved.projectId)) {
      renderStudio();
      scrollToLatestClip();
    }
  } catch (error) {
    showError(error, unsentRecording ? '这条语音暂未保存' : '语音已保存，重新打开项目即可查看');
  } finally {
    recordingCommit = false;
    renderSendStatus();
  }
}

$('#retry-send').addEventListener('click', sendRecording);
$('#discard-unsent').addEventListener('click', () => {
  if (recordingCommit) return;
  unsentRecording = undefined;
  renderSendStatus();
  holdButton.focus({ preventScroll: true });
});

function confirm(title, message, action) {
  $('#confirm-title').textContent = title;
  $('#confirm-copy').textContent = message;
  $('#confirm-action').textContent = action;
  confirmDialog.returnValue = '';
  confirmDialog.showModal();
  return new Promise(resolve => {
    confirmDialog.addEventListener('close', () => resolve(confirmDialog.returnValue === 'confirm'), { once: true });
  });
}

function showActions(title, actions) {
  if (actionDialog.open) return;
  $('#action-title').textContent = title;
  $('#sheet-actions').replaceChildren(...actions.map((item, index) =>
    button(item.danger ? 'sheet-action danger-text' : 'sheet-action', item.label, () => actionDialog.close(String(index)))));
  actionDialog.returnValue = 'cancel';
  actionDialog.addEventListener('close', () => {
    const chosen = actions[Number(actionDialog.returnValue)];
    if (chosen) chosen.run();
  }, { once: true });
  actionDialog.showModal();
}

function openEditor(item, showScript = false) {
  editorProject = item;
  $('#editor-title').textContent = item ? '编辑项目' : '新建项目';
  $('#project-name').value = item?.name || '';
  $('#project-script').value = scriptText(item);
  $('#script-field').open = showScript || Boolean(scriptText(item));
  $('#editor-status').hidden = true;
  $('#save-project').textContent = item ? '保存修改' : '创建项目';
  projectDialog.showModal();
  $(showScript ? '#project-script' : '#project-name').focus();
}

function editActiveProject(showScript = false) {
  if (recorder.busy || recordingCommit || unsentRecording) {
    showToast('请先处理当前语音');
    return;
  }
  openEditor(project, showScript);
}

$('#new-project').addEventListener('click', () => openEditor());
$('#studio-menu').addEventListener('click', () => {
  if (recorder.busy || recordingCommit) return;
  const actions = [];
  if (recordings.length) actions.push({ label: '合并导出', run: openExport });
  actions.push({ label: '编辑项目', run: () => editActiveProject() });
  if (scriptText(project)) actions.push({ label: '查看提词稿', run: () => setPrompterView(true) });
  if (prompter.scrollTop > 2) actions.push({ label: '稿件回到开头', run: () => { prompter.scrollTop = 0; } });
  showActions(project.name, actions);
});
$('#project-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (projectCommit) return;
  const name = $('#project-name').value.trim();
  if (!name) {
    $('#project-name').focus();
    return;
  }
  const original = editorProject;
  const now = Date.now();
  const item = {
    ...original,
    name,
    id: original?.id || id(),
    createdAt: original?.createdAt || now,
    updatedAt: now,
    script: $('#project-script').value.trim(),
  };
  projectCommit = true;
  $('#editor-status').hidden = true;
  $('#save-project').disabled = true;
  try {
    await saveProject(item, Boolean(original));
    projectDialog.close();
    if (!original) {
      await openProject(item.id);
    } else if (project?.id === item.id) {
      if (await refreshProject(item.id)) {
        renderStudio();
        showToast('项目已更新');
      }
    } else {
      await loadOverview(viewVersion);
      showToast('项目已更新');
    }
  } catch (error) {
    console.error(error);
    if (projectDialog.open) {
      $('#editor-status').textContent = '无法保存项目，请重试。';
      $('#editor-status').hidden = false;
    } else {
      showToast('项目已保存，请重新打开项目。');
    }
  } finally {
    projectCommit = false;
    $('#save-project').disabled = false;
  }
});

$('#back-home').addEventListener('click', async () => {
  if (recordingCommit || microphoneState === 'stopping' || navigating) return;
  if (recorder.busy) finishRecording(true, '点击返回按钮');
  navigating = true;
  try {
    if (unsentRecording && !await confirm('丢弃这条语音？', '这条语音还没有保存，返回后会丢弃。', '丢弃并返回')) return;
    unsentRecording = undefined;
    showHome();
    $('#new-project').focus({ preventScroll: true });
  } finally {
    navigating = false;
  }
});

$('#select-clips').addEventListener('click', () => {
  if (recorder.busy) return;
  stopPlayback();
  if (prompterView) setPrompterView(false, false);
  selection = selection ? null : [];
  renderClips();
});
$('#delete-selected').addEventListener('click', async () => {
  const ids = selection?.slice();
  if (!ids?.length || !project || recorder.busy || recordingCommit) return;
  const projectId = project.id;
  if (!await confirm('删除录音', `确定删除所选的 ${ids.length} 条录音？`, '删除录音')) return;
  const deleteButton = $('#delete-selected');
  deleteButton.disabled = true;
  if (ids.includes(playing)) stopPlayback();
  try {
    await removeRecordings(projectId, ids);
    if (await refreshProject(projectId)) {
      selection = null;
      renderStudio();
      showToast('录音已删除');
    }
  } catch (error) {
    showError(error, '无法删除录音，请重试。');
    deleteButton.disabled = false;
  }
});

function openExport() {
  if (recorder.busy || recordingCommit) return;
  if (unsentRecording) {
    showToast('请先处理当前语音');
    return;
  }
  const list = selection
    ? selection.map(clipId => recordings.find(clip => clip.id === clipId)).filter(Boolean)
    : orderedRecordings();
  if (!list.length) return;
  stopPlayback();
  readyExport = undefined;
  exportPlan = { clips: list, name: project.name };
  const orderLabel = selection ? '按勾选顺序' : '按发送顺序';
  $('#export-summary').textContent = `${list.length} 条录音 · ${orderLabel}`;
  $('#export-gap').value = readExportGap();
  updateExportGapPreview();
  $('#export-settings').hidden = false;
  $('#export-settings').open = false;
  $('#export-prepare').hidden = false;
  $('#export-finish').hidden = true;
  $('#export-status').hidden = true;
  exportDialog.showModal();
}

function safeFilename(name, format) {
  const date = new Date();
  const part = number => String(number).padStart(2, '0');
  const dateStamp = `${date.getFullYear()}${part(date.getMonth() + 1)}${part(date.getDate())}`;
  const timeStamp = `${part(date.getHours())}${part(date.getMinutes())}${part(date.getSeconds())}`;
  const title = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').replace(/[. ]+$/, '').trim() || '口播录音';
  return `${title}-${dateStamp}-${timeStamp}.${format}`;
}

$('#export-clips').addEventListener('click', openExport);
$('#export-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (exporting || !exportPlan || readyExport) return;
  const format = $('#export-format').value;
  const gap = Number($('#export-gap').value);
  const status = $('#export-status');
  exporting = true;
  $('#generate-export').disabled = true;
  $('#export-prepare [data-close]').disabled = true;
  $('#export-format').disabled = true;
  $('#export-gap').disabled = true;
  status.hidden = false;
  status.textContent = '正在准备合并…';
  try {
    const output = await exportAudio(exportPlan.clips, format, gap, (current, total) => {
      status.textContent = `正在处理第 ${current} / ${total} 条录音…`;
    });
    readyExport = new File([output.blob], safeFilename(exportPlan.name, output.format), { type: output.blob.type });
    try {
      $('#share-export').hidden = !navigator.canShare?.({ files: [readyExport] });
    } catch {
      $('#share-export').hidden = true;
    }
    status.textContent = output.format === format ? `音频已生成（${format.toUpperCase()}）` : 'MP3 编码器暂不可用，已生成 WAV。';
    $('#export-settings').hidden = true;
    $('#export-prepare').hidden = true;
    $('#export-finish').hidden = false;
    $('#download-export').focus();
  } catch (error) {
    console.error(error);
    status.textContent = `合并失败。${error.message || '请重试'}。`;
  } finally {
    exporting = false;
    $('#generate-export').disabled = false;
    $('#export-prepare [data-close]').disabled = false;
    $('#export-format').disabled = false;
    $('#export-gap').disabled = false;
  }
});
$('#download-export').addEventListener('click', async () => {
  if (!readyExport) return;
  await downloadBlob(readyExport, readyExport.name);
});
$('#share-export').addEventListener('click', async () => {
  if (!readyExport) return;
  try {
    await navigator.share({ files: [readyExport], title: readyExport.name });
  } catch (error) {
    if (error.name !== 'AbortError') $('#export-status').textContent = '分享未完成，可以点击下载文件。';
  }
});
exportDialog.addEventListener('close', () => {
  readyExport = undefined;
  exportPlan = undefined;
});
exportDialog.addEventListener('cancel', event => { if (exporting) event.preventDefault(); });
projectDialog.addEventListener('cancel', event => { if (projectCommit) event.preventDefault(); });
document.querySelectorAll('[data-close]').forEach(control => {
  control.addEventListener('click', () => {
    const dialog = control.closest('dialog');
    if ((dialog === exportDialog && exporting) || (dialog === projectDialog && projectCommit)) return;
    dialog.close();
  });
});

// 安卓系统返回(返回键/侧滑返回):由原生调用。
// 先关弹窗 → 退出选择/提词模式 → 从项目页回首页;已在首页返回 false,交还系统处理(退出 App)
window.__vpaHandleBack = () => {
  const dialog = document.querySelector('dialog[open]');
  if (dialog) {
    if ((dialog === exportDialog && exporting) || (dialog === projectDialog && projectCommit)) return true;
    dialog.close();
    return true;
  }
  if (selection) {
    $('#select-clips').click();
    return true;
  }
  if (prompterView) {
    setPrompterView(false);
    return true;
  }
  if (project) {
    $('#back-home').click();
    return true;
  }
  return false;
};

showHome();
if (location.protocol.startsWith('http') && window.isSecureContext && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(error => console.warn('离线缓存未启用', error));
}
