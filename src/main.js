import './style.css'
import { esc, render, renderStream, highlightHtml } from './markdown.js'

const $ = id => document.getElementById(id);
const DRAFT_KEY = 'llm_input_draft';
const els = {
  sel:$('modelSel'), ctx:$('ctxInput'), start:$('btnStart'), stop:$('btnStop'),
  pill:$('pill'), pillText:$('pillText'), stream:$('stream'), empty:$('empty'),
  input:$('input'), send:$('btnSend'), hint:$('hint'),
  drawer:$('drawer'), logBox:$('logBox'), logCount:$('logCount'),
  btnLog:$('btnLog'), btnLogClose:$('btnLogClose'), main:$('main'),
  sidebar:$('sidebar'), sessList:$('sessList'), btnNew:$('btnNew'),
  btnSide:$('btnSide'), sideFoot:$('sideFoot'),
  btnSb:$('btnSb'), sbCount:$('sbCount'), sbPanel:$('sbPanel'), sbPath:$('sbPath'),
  sbList:$('sbList'), sbView:$('sbView'), sbVName:$('sbVName'), sbVBody:$('sbVBody'),
  sbStat:$('sbStat'), sbFile:$('sbFile'), sbOpenDir:$('sbOpenDir'), sbClose:$('sbClose'),
  sbUpload:$('sbUpload'), sbNewFile:$('sbNewFile'), sbRefresh:$('sbRefresh'),
  sbBack:$('sbBack'), sbVHtml:$('sbVHtml'), sbVdl:$('sbVdl'), sbVdel:$('sbVdel'),
  sbRun:$('sbRun'), sbOut:$('sbOut'), sbOutInfo:$('sbOutInfo'),
  sbOutText:$('sbOutText'), sbOutClose:$('sbOutClose'),
  btnSet:$('btnSet'), setModal:$('setModal'), setPrompt:$('setPrompt'),
  setEnabled:$('setEnabled'), setSave:$('setSave'), setCancel:$('setCancel'),
  setClose:$('setClose'), setStatus:$('setStatus'),
  setMaxTokens:$('setMaxTokens'), setReason:$('setReason'),
  pathServer:$('pathServer'), pathModels:$('pathModels'),
  openServer:$('openServer'), openModels:$('openModels'),
  verText:$('verText'), verCheck:$('verCheck'),
};

let models = [], status = {}, cursor = 0, session = -1;
let busy = false, abortCtrl = null;
let msgs = [];              // 当前会话的完整消息（含 reasoning / meta）
let curId = null;           // 当前会话 id，null 表示还没落盘的新对话
let sessions = [];
let sessionEpoch = 0;       // 每次新建/切换会话 +1，用来丢弃上一轮生成的回写
let persistChain = Promise.resolve();
let settings = {system_prompt: '', enabled: true, max_tokens: 16384, reasoning_budget: -1};

// 服务端返回的设置 -> 本地对象（统一兜底，避免 NaN 传到后端）
function normSettings(d){
  const mt = parseInt(d && d.max_tokens, 10);
  const rb = parseInt(d && d.reasoning_budget, 10);
  return {
    system_prompt: (d && d.system_prompt) || '',
    enabled: !(d && d.enabled === false),
    max_tokens: (mt >= 0 && mt <= 131072) ? mt : 16384,
    reasoning_budget: (rb >= -1 && rb <= 32768) ? rb : -1,
  };
}
let curSystem = '';         // 当前会话保存的系统提示词（仅用于展示）

/* ---------- 消息 ---------- */
function addMsg(role, label){
  if (els.empty) { els.empty.remove(); els.empty = null; }
  const wrap = document.createElement('div');
  wrap.className = 'msg ' + (role === 'user' ? 'user' : 'bot');
  const av = document.createElement('div');
  av.className = 'avatar';
  av.textContent = role === 'user' ? '我' : 'AI';
  const bub = document.createElement('div');
  bub.className = 'bubble';
  const who = document.createElement('div');
  who.className = 'who';
  who.textContent = role === 'user' ? '你' : (label || currentLabel() || '模型');
  const think = document.createElement('details');
  think.className = 'think'; think.style.display = 'none';
  think.innerHTML = '<summary><span class="tsum">思考过程</span></summary><div class="body"></div>';
  const content = document.createElement('div');
  content.className = 'content';
  const meta = document.createElement('div');
  meta.className = 'meta';
  bub.append(who, think, content, meta);
  wrap.append(av, bub);
  els.stream.appendChild(wrap);
  scrollBottom(true);
  return {wrap, think, thinkBody: think.querySelector('.body'),
          thinkSum: think.querySelector('.tsum'), content, meta};
}

function scrollBottom(force){
  const m = els.main;
  const near = m.scrollHeight - m.scrollTop - m.clientHeight < 140;
  if (force || near) m.scrollTop = m.scrollHeight;
}

function currentLabel(){
  const m = models.find(x => x.id === els.sel.value);
  return m ? m.label : '';
}

/* ---------- 会话管理 ---------- */
const EMPTY_HTML =
  '<h2>选择模型，点「启动模型」开始</h2>' +
  '<p>启动后在这里直接对话，支持流式输出与思考过程折叠。</p>' +
  '<p>也可以用 OpenAI SDK 连 <code style="color:#9fb4dd">http://127.0.0.1:8888/v1</code></p>' +
  '<div class="chips">' +
    '<div class="chip" data-q="用一句话介绍你自己">用一句话介绍你自己</div>' +
    '<div class="chip" data-q="9.11 和 9.8 哪个大？说明理由。">9.11 vs 9.8</div>' +
    '<div class="chip" data-q="写一个 Python 快速排序，带注释。">写个快速排序</div>' +
  '</div>';

function showEmpty(html){
  const d = document.createElement('div');
  d.className = 'empty';
  d.id = 'empty';
  d.innerHTML = html || EMPTY_HTML;
  els.stream.appendChild(d);
  els.empty = d;
}

function fmtTime(ts){
  if (!ts) return '';
  const d = new Date(ts * 1000);
  const pad = n => String(n).padStart(2, '0');
  const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
  if (d.toDateString() === new Date().toDateString()) return '今天 ' + hm;
  return (d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + hm;
}

async function loadSessions(){
  try{
    const list = await (await fetch('/api/sessions', {cache:'no-store'})).json();
    sessions = Array.isArray(list) ? list : [];
  }catch(e){ sessions = []; }
  renderSessions();
}

function renderSessions(){
  els.sessList.innerHTML = '';
  if (!sessions.length){
    const none = document.createElement('div');
    none.className = 'sess-none';
    none.textContent = '还没有历史对话';
    els.sessList.appendChild(none);
    els.sideFoot.textContent = '暂无记录';
    return;
  }
  els.sideFoot.textContent = sessions.length + ' 条记录';
  for (const s of sessions){
    const row = document.createElement('div');
    row.className = 'sess' + (s.id === curId ? ' active' : '');
    row.dataset.id = s.id;
    row.innerHTML = '<div class="sess-title"></div><div class="sess-meta"></div>' +
                    '<button class="sess-del" title="删除这条对话">×</button>';
    row.querySelector('.sess-title').textContent = s.title || '未命名对话';
    const turns = s.count ? Math.ceil(s.count / 2) + ' 轮 · ' : '';
    row.querySelector('.sess-meta').textContent = turns + fmtTime(s.updated);
    els.sessList.appendChild(row);
  }
}

function paintMessages(){
  els.stream.innerHTML = '';
  els.empty = null;
  if (!msgs.length){ showEmpty(); return; }
  if (curSystem) els.stream.appendChild(sysBanner(curSystem));
  for (const m of msgs){
    const ui = addMsg(m.role === 'user' ? 'user' : 'bot', m.model);
    if (m.role === 'user'){
      ui.content.textContent = m.content || '';
    } else {
      if (m.reasoning){
        ui.think.style.display = 'block';
        ui.thinkBody.textContent = m.reasoning;
        ui.thinkSum.textContent = '思考过程（' + m.reasoning.length + ' 字）';
      }
      render(ui.content, m.content || '');
      if (!(m.content || '').trim()){
        // 历史里被截断的那一轮：正文是空的，给个说明，别让人以为界面坏了
        const note = document.createElement('div');
        note.className = 'errbox warn';
        note.innerHTML = '<b>这一轮没有正文</b><span>思考用完了当时的 token 预算，' +
          '重新提问或把「单次回答上限」调大即可。</span>';
        ui.content.appendChild(note);
      }
      if (m.meta) ui.meta.textContent = m.meta;
    }
  }
  els.main.scrollTop = els.main.scrollHeight;
}

function newChat(){
  if (busy && abortCtrl) abortCtrl.abort();
  sessionEpoch++;
  curId = null;
  msgs = [];
  curSystem = '';
  try{ localStorage.removeItem('curSession'); }catch(e){}
  els.stream.innerHTML = '';
  els.empty = null;
  showEmpty();
  renderSessions();
  sbCur = null;
  els.sbView.classList.remove('on');
  els.sbList.classList.remove('compact');
  sbLoad();
  els.input.focus();
}

async function openSession(id){
  if (busy && abortCtrl) abortCtrl.abort();
  sessionEpoch++;
  try{
    const r = await fetch('/api/sessions/' + encodeURIComponent(id), {cache:'no-store'});
    if (!r.ok) throw new Error('not found');
    const d = await r.json();
    curId = d.id;
    msgs = d.messages || [];
    curSystem = d.system_prompt || '';
    try{ localStorage.setItem('curSession', curId); }catch(e){}
    paintMessages();
    renderSessions();
    sbCur = null;
    els.sbView.classList.remove('on');
    els.sbList.classList.remove('compact');
    sbLoad();
  }catch(e){
    await loadSessions();
  }
}

function autoTitle(){
  const u = msgs.find(m => m.role === 'user');
  let t = (u ? u.content : '').replace(/\s+/g, ' ').trim();
  if (!t) t = '未命名对话';
  return t.length > 28 ? t.slice(0, 28) + '…' : t;
}

async function persistNow(snap, snapId, title, epoch, sys){
  if (!snap.length) return;
  if (epoch !== sessionEpoch) return;      // 期间已经切走，丢弃这次写入
  const body = JSON.stringify({title: title, messages: snap, system_prompt: sys || ''});
  try{
    if (!snapId){
      const r = await fetch('/api/sessions', {method:'POST',
        headers:{'Content-Type':'application/json'}, body});
      const d = await r.json();
      if (d && d.id && epoch === sessionEpoch){
        curId = d.id;
        try{ localStorage.setItem('curSession', curId); }catch(e){}
      }
    } else {
      await fetch('/api/sessions/' + encodeURIComponent(snapId), {method:'PUT',
        headers:{'Content-Type':'application/json'}, body});
    }
    if (epoch === sessionEpoch) await loadSessions();
  }catch(e){ /* 存不上不影响对话 */ }
}

// 串行化 + 快照：避免并发创建出两条会话，也避免切会话后把内容写到别处
function persist(){
  const snap = msgs.slice();
  const sys = activeSystem();
  persistChain = persistChain
    .then(function(){ return persistNow(snap, curId, autoTitle(), sessionEpoch, sys); })
    .catch(function(){});
  return persistChain;
}

async function delSession(id, ev){
  if (ev) ev.stopPropagation();
  if (!confirm('删除这条对话记录？它的沙箱文件会一起删掉，无法恢复。')) return;
  try{ await fetch('/api/sessions/' + encodeURIComponent(id), {method:'DELETE'}); }catch(e){}
  if (id === curId){
    curId = null; msgs = []; sbCur = null;
    try{ localStorage.removeItem('curSession'); }catch(e){}
    els.stream.innerHTML = ''; els.empty = null;
    showEmpty();
    sbLoad();
  }
  await loadSessions();
}

/* ---------- 设置：系统提示词 ---------- */
let pageVersion = '';   // 页面加载时服务端的前端指纹

async function fetchVersion(){
  try{ return await (await fetch('/api/version', {cache: 'no-store'})).json(); }
  catch(e){ return null; }
}

function showVersion(v, stale){
  if (!v){ els.verText.textContent = '前端版本 —'; return; }
  if (v.mode === 'dev'){
    els.verText.textContent = '开发模式 · Vite 直出，无构建指纹';
    els.verText.className = 'set-version-txt';
    return;
  }
  const t = v.built_at
    ? new Date(v.built_at * 1000).toLocaleString('zh-CN', {hour12: false})
    : '';
  els.verText.textContent = '前端版本 ' + (v.hash || '—') + (t ? ' · ' + t : '') +
    (stale ? '　服务端已更新，Ctrl+F5 刷新' : '');
  els.verText.className = 'set-version-txt' + (stale ? ' stale' : '');
  els.verText.title = (v.files || []).join('\n');
}

async function checkVersion(){
  const v = await fetchVersion();
  if (!v) return;
  const stale = !!(v.hash && pageVersion && v.hash !== pageVersion);
  showVersion(v, stale);
}

function activeSystem(){
  const s = (settings.system_prompt || '').trim();
  return (settings.enabled !== false && s) ? s : '';
}

function paintSetBadge(){
  const on = !!activeSystem();
  els.btnSet.classList.toggle('active', on);
  els.btnSet.title = on ? '系统提示词已启用（点击编辑）' : '设置';
}

async function loadSettings(){
  try{
    const d = await (await fetch('/api/settings', {cache: 'no-store'})).json();
    if (d && typeof d === 'object' && !d.error) settings = normSettings(d);
  }catch(e){}
  paintSetBadge();
}

function openSet(){
  els.setPrompt.value = settings.system_prompt || '';
  els.setEnabled.checked = settings.enabled !== false;
  els.setMaxTokens.value = settings.max_tokens;
  els.setReason.value = settings.reasoning_budget;
  els.setStatus.textContent = '';
  els.setStatus.className = 'set-status';
  els.setModal.classList.add('open');
  checkVersion();
  loadPaths();
  setTimeout(function(){ els.setPrompt.focus(); }, 60);
}

// 设置面板里的「资源与下载」：显示真实路径，能直接打开目录
async function loadPaths(){
  try{
    const d = await (await fetch('/api/paths', {cache: 'no-store'})).json();
    if (!d || d.error) return;
    if (els.pathServer){
      els.pathServer.textContent = d.server || '未找到';
      els.pathServer.title = d.server || '';
      els.pathServer.classList.toggle('missing', !d.server_exists);
    }
    if (els.pathModels){
      els.pathModels.textContent = d.models_dir || '—';
      els.pathModels.title = (d.models_dir || '') +
        (d.models_json_exists ? '（正在使用 models.json）' : '');
    }
  }catch(e){ /* 拿不到就保持占位符 */ }
}

async function openDir(target){
  try{
    await fetch('/api/open-dir', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({target: target})
    });
  }catch(e){}
}

function closeSet(){
  els.setModal.classList.remove('open');
}

async function saveSet(){
  els.setSave.disabled = true;
  els.setStatus.className = 'set-status';
  els.setStatus.textContent = '保存中…';
  try{
    const mt = parseInt(els.setMaxTokens.value, 10);
    const rb = parseInt(els.setReason.value, 10);
    const r = await fetch('/api/settings', {
      method: 'PUT', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({system_prompt: els.setPrompt.value,
                            enabled: els.setEnabled.checked,
                            max_tokens: isNaN(mt) ? 16384 : mt,
                            reasoning_budget: isNaN(rb) ? -1 : rb})
    });
    const d = await r.json();
    if (d.error) throw new Error(d.error);
    settings = normSettings(d);
    paintSetBadge();
    els.setStatus.className = 'set-status ok';
    els.setStatus.textContent = '已保存';
    setTimeout(closeSet, 600);
  }catch(e){
    els.setStatus.className = 'set-status bad';
    els.setStatus.textContent = '保存失败：' + e.message;
  }finally{
    els.setSave.disabled = false;
  }
}

function sysBanner(text){
  const d = document.createElement('details');
  d.className = 'sysbanner';
  d.innerHTML = '<summary>⚙ 系统提示词（点击展开）</summary><div class="sysb-body"></div>';
  d.querySelector('.sysb-body').textContent = text;
  return d;
}

/* ---------- 沙箱 ---------- */
let sb = {files: [], dirs: [], total: 0, root: '', exists: false, max_file: 16777216};
let sbCur = null;
let sbHtmlMode = false;

function fmtSize(n){
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(2) + ' MB';
}

function sbIcon(kind, name){
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (kind === 'image') return '🖼';
  if (ext === 'html' || ext === 'htm') return '🌐';
  if (['js', 'ts', 'mjs', 'jsx', 'tsx', 'vue'].indexOf(ext) >= 0) return '📜';
  if (['py', 'sh', 'bat', 'ps1', 'rb'].indexOf(ext) >= 0) return '⚙';
  if (['json', 'yaml', 'yml', 'toml', 'ini', 'cfg'].indexOf(ext) >= 0) return '🧾';
  if (['csv', 'tsv'].indexOf(ext) >= 0) return '📊';
  return '📄';
}

function sbUrl(path, extra){
  return '/api/sandbox/' + encodeURIComponent(curId) + '/raw?path=' +
         encodeURIComponent(path) + (extra || '');
}

async function sbLoad(){
  if (!curId){
    sb = {files: [], dirs: [], total: 0, root: '', exists: false, max_file: 16777216};
    sbRender();
    return;
  }
  try{
    const r = await fetch('/api/sandbox/' + encodeURIComponent(curId), {cache: 'no-store'});
    sb = await r.json();
  }catch(e){
    sb = {files: [], dirs: [], total: 0, root: '', exists: false, max_file: 16777216};
  }
  sbRender();
}

function sbRender(){
  const n = (sb.files || []).length;
  els.sbCount.textContent = n;
  els.sbCount.classList.toggle('hot', n > 0);
  els.sbPath.textContent = sb.root || '';
  els.sbPath.title = sb.root || '';
  els.sbStat.textContent = n ? (n + ' 个文件 · ' + fmtSize(sb.total)) : '';

  if (!curId){
    els.sbList.innerHTML = '<div class="sb-empty">当前是新对话，还没有沙箱。<br>先发一条消息，沙箱会自动创建。</div>';
    return;
  }
  if (!n){
    els.sbList.innerHTML = '<div class="sb-empty">沙箱是空的。<br>可以「上传」文件，或让模型用 ' +
      '<code>```file:名字</code> 输出内容。</div>';
    return;
  }
  els.sbList.innerHTML = '';
  for (const f of sb.files){
    const row = document.createElement('div');
    row.className = 'sb-item' + (f.path === sbCur ? ' active' : '');
    row.dataset.path = f.path;
    row.innerHTML = '<span class="sb-ico"></span><span class="sb-name"></span>' +
                    '<span class="sb-size"></span><button class="sb-del" title="删除">×</button>';
    row.querySelector('.sb-ico').textContent = sbIcon(f.kind, f.path);
    row.querySelector('.sb-name').textContent = f.path;
    row.querySelector('.sb-size').textContent = fmtSize(f.size);
    els.sbList.appendChild(row);
  }
}

function sbShowList(){
  sbCur = null;
  sbHtmlMode = false;
  els.sbView.classList.remove('on');
  els.sbList.classList.remove('compact');
  sbRender();
}

async function sbOpen(path){
  sbCur = path;
  sbHtmlMode = false;
  els.sbView.classList.add('on');
  els.sbList.classList.add('compact');
  els.sbVName.textContent = path;
  els.sbVName.title = path;
  els.sbVBody.innerHTML = '';
  els.sbVHtml.style.display = 'none';
  els.sbVHtml.textContent = '渲染预览';
  els.sbOut.classList.remove('on');
  els.sbOutText.textContent = '';
  const dotExt = '.' + (path.split('.').pop() || '').toLowerCase();
  els.sbRun.style.display = (sb.runnable || []).indexOf(dotExt) >= 0 ? '' : 'none';
  sbRender();

  const f = (sb.files || []).find(x => x.path === path);
  const kind = f ? f.kind : 'other';

  if (kind === 'image'){
    const img = document.createElement('img');
    img.src = sbUrl(path);
    img.alt = path;
    els.sbVBody.appendChild(img);
    return;
  }
  if (kind !== 'text'){
    els.sbVBody.innerHTML = '<div class="sb-empty">这个类型不能预览，点「下载」用本地程序打开。</div>';
    return;
  }

  try{
    const txt = await (await fetch(sbUrl(path), {cache: 'no-store'})).text();
    if (/\.html?$/i.test(path)) els.sbVHtml.style.display = '';
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    const ext = (path.split('.').pop() || '').toLowerCase();
    code.innerHTML = highlightHtml(txt, ext);
    pre.appendChild(code);
    els.sbVBody.appendChild(pre);
  }catch(e){
    els.sbVBody.innerHTML = '<div class="errbox">读取失败：' + esc(e.message) + '</div>';
  }
}

function toB64(buf){
  const bytes = new Uint8Array(buf);
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH){
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(s);
}

async function sbWrite(path, content){
  const r = await fetch('/api/sandbox/' + encodeURIComponent(curId) + '/write', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({path: path, content: content})
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  sb = j;
  sbRender();
  return j;
}

async function sbUploadFiles(list){
  if (!curId){ alert('先发一条消息，沙箱才会创建'); return; }
  for (const f of list){
    if (f.size > (sb.max_file || 16777216)){ alert(f.name + ' 超过单文件上限'); continue; }
    try{
      const buf = await f.arrayBuffer();
      const r = await fetch('/api/sandbox/' + encodeURIComponent(curId) + '/write', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({path: f.name, b64: toB64(buf)})
      });
      const j = await r.json();
      if (j.error){ alert(f.name + '：' + j.error); continue; }
      sb = j;
    }catch(e){ alert(f.name + ' 上传失败：' + e.message); }
  }
  sbRender();
}

async function sbDelete(path){
  if (!confirm('删除沙箱里的「' + path + '」？')) return;
  try{
    const r = await fetch('/api/sandbox/' + encodeURIComponent(curId) +
      '/delete?path=' + encodeURIComponent(path), {method: 'DELETE'});
    const j = await r.json();
    sb = j;
  }catch(e){}
  if (sbCur === path) sbShowList(); else sbRender();
}

// 模型用 ```file:xxx 代码块输出时，把内容落进沙箱
async function sbSaveFromText(text){
  if (!curId || !text) return 0;
  const re = /```[^\n]*\bfile:\s*([^\s`]+)[^\n]*\n([\s\S]*?)```/g;
  let m, n = 0;
  while ((m = re.exec(text))){
    try{ await sbWrite(m[1].trim(), m[2]); n++; }catch(e){}
  }
  return n;
}

/* ---------- 状态轮询 ---------- */
async function poll(){
  try{
    const r = await fetch('/api/status?since=' + cursor, {cache:'no-store'});
    const s = await r.json();
    if (s.session !== session){ session = s.session; cursor = 0; els.logBox.textContent = ''; }
    if (s.log && s.log.length){
      els.logBox.textContent += s.log.join('\n') + '\n';
      const box = els.logBox;
      if (box.scrollHeight - box.scrollTop - box.clientHeight < 200) box.scrollTop = box.scrollHeight;
      els.logCount.textContent = '(' + s.next + ' 行)';
    }
    cursor = s.next;
    status = s;
    paint();
  }catch(e){ /* 服务未起 */ }
}

function paint(){
  const p = els.pill, t = els.pillText;
  p.className = 'pill';
  if (!status.running){ t.textContent = '未启动'; els.start.disabled = false; els.stop.disabled = true; }
  else if (!status.ready){
    const sec = Math.max(0, Math.round((Date.now()/1000) - (status.started_at||0)));
    t.textContent = '加载中 ' + sec + 's'; p.classList.add('load');
    els.start.disabled = true; els.stop.disabled = false;
  } else {
    t.textContent = '就绪 · :8888'; p.classList.add('ok');
    els.start.disabled = true; els.stop.disabled = false;
  }
  const m = models.find(x => x.id === status.model);
  if (els.empty && els.empty.querySelector('h2')){
    els.empty.querySelector('h2').textContent = status.ready
      ? '模型已就绪，直接输入开始对话'
      : '选择模型，点「启动模型」开始';
  }
  els.hint.textContent = status.ready
    ? `已连接 ${m ? m.label : ''} · 上下文 ${status.ctx} · api-key ${status.api_key}`
    : 'Enter 发送 · Shift+Enter 换行';
}

/* ---------- 启停 ---------- */
async function doStart(){
  const id = els.sel.value, ctx = parseInt(els.ctx.value) || 131072;
  if (!id) return;
  els.start.disabled = true; els.stop.disabled = false;
  els.pill.className = 'pill load'; els.pillText.textContent = '启动中…';
  try{
    const r = await fetch('/api/start', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({id, ctx})
    });
    const j = await r.json();
    if (j.error) throw new Error(j.error);
    session = -1; cursor = 0; els.logBox.textContent = '';
    openDrawer(true);
    poll();
  }catch(e){
    els.pill.className = 'pill err'; els.pillText.textContent = '启动失败';
    addMsg('bot').content.innerHTML = '<div class="errbox">启动失败：' + esc(e.message) + '</div>';
  }
}
async function doStop(){
  els.stop.disabled = true;
  try{ await fetch('/api/stop', {method:'POST'}); }catch(e){}
  poll();
}

/* ---------- 发送 ---------- */
// 正文为空时的提示：说清原因，并给一个「限制思考后重试」的按钮
function showEmptyAnswer(ui, o){
  const box = document.createElement('div');
  box.className = 'errbox warn';
  const title = document.createElement('b');
  title.textContent = o.truncated
    ? '思考把 token 预算用光了，正文还没开始。'
    : '模型没有输出正文。';
  box.appendChild(title);
  if (o.thinkChars || o.limitText){
    const desc = document.createElement('span');
    desc.textContent = o.truncated
      ? '这次思考 ' + o.thinkChars + ' 字，上限 ' + o.limitText + '。'
      : '只产生了 ' + o.thinkChars + ' 字思考。';
    box.appendChild(desc);
  }
  if (o.tight){
    const tip = document.createElement('span');
    tip.textContent = '上限只有 ' + o.limitText + '，太小了，建议到设置里调大。';
    box.appendChild(tip);
  }
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'retry';
  btn.textContent = '限制思考后重试（' + o.suggest + ' tokens）';
  btn.onclick = function(){
    btn.disabled = true;
    btn.textContent = '重试中…';
    o.onRetry();
  };
  box.appendChild(btn);
  ui.content.appendChild(box);
  scrollBottom(true);
}

async function doSend(){
  if (busy) { if (abortCtrl) abortCtrl.abort(); return; }
  const text = els.input.value.trim();
  if (!text) return;
  if (!status.ready){
    addMsg('bot').content.innerHTML = '<div class="errbox">模型还没启动，先点右上角「启动模型」。</div>';
    return;
  }
  els.input.value = ''; autosize();
  try{ sessionStorage.removeItem(DRAFT_KEY); }catch(e){}

  const localMsgs = msgs;      // 固定住数组引用，中途切会话也不会写错地方
  const epoch = sessionEpoch;
  addMsg('user').content.textContent = text;
  localMsgs.push({role:'user', content:text});
  persist();          // 先把用户这轮存下来，中途崩溃也不丢

  const ui = addMsg('bot');
  const modelLabel = currentLabel();   // 记下这次回答用的模型，回看时不会串味
  await runAnswer({ui: ui, localMsgs: localMsgs, epoch: epoch, modelLabel: modelLabel});
}

// 生成一轮回答。重试时复用同一个气泡，换一个思考预算再来一次。
async function runAnswer(ctx){
  const ui = ctx.ui, localMsgs = ctx.localMsgs;
  const epoch = ctx.epoch, modelLabel = ctx.modelLabel;
  const budget = (ctx.budget === undefined) ? settings.reasoning_budget : ctx.budget;

  ui.content.innerHTML = '';
  ui.content.classList.add('streaming');
  ui.think.style.display = 'none';
  ui.think.classList.remove('live');
  ui.thinkBody.textContent = '';
  ui.thinkSum.textContent = '思考过程';
  ui.meta.textContent = '生成中…';

  let think = '', body = '', t0 = performance.now(), usage = null, finish = null;
  busy = true; abortCtrl = new AbortController();
  els.send.textContent = '停止'; els.send.classList.remove('primary');

  try{
    const payload = [];
    const sys = activeSystem();
    if (sys){
      if (!els.stream.querySelector('.sysbanner')){
        curSystem = sys;
        els.stream.insertBefore(sysBanner(sys), els.stream.firstChild);
      }
      payload.push({role: 'system', content: sys});
    }
    localMsgs
      .filter(m => m.role === 'user' || (m.content || '').trim())
      .forEach(m => payload.push({role: m.role, content: m.content || ''}));
    const res = await fetch('/api/chat', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({messages: payload,
                            max_tokens: settings.max_tokens,
                            reasoning_budget: budget}),
      signal: abortCtrl.signal
    });
    if (!res.ok){
      let msg = 'HTTP ' + res.status;
      try{ msg = (await res.json()).error || msg; }catch(e){}
      throw new Error(msg);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while(true){
      const {value, done} = await reader.read();
      if (done) break;
      buf += dec.decode(value, {stream:true});
      let idx;
      while((idx = buf.indexOf('\n')) >= 0){
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        let j; try{ j = JSON.parse(payload); }catch(e){ continue; }
        if (j.error) throw new Error(j.error);
        if (j.usage) usage = j.usage;
        const ch = j.choices && j.choices[0];
        if (ch && ch.finish_reason) finish = ch.finish_reason;
        const d = ch && ch.delta;
        if (!d) continue;
        if (d.reasoning_content){
          think += d.reasoning_content;
          ui.think.style.display = 'block';
          ui.think.classList.add('live');
          ui.thinkBody.textContent = think;
          ui.thinkSum.textContent = '思考中… ' + think.length + ' 字';
          scrollBottom();
        }
        if (d.content){
          body += d.content;
          if (ui.think.classList.contains('live')){
            ui.think.classList.remove('live');
            ui.thinkSum.textContent = '思考过程（' + think.length + ' 字）';
            ui.think.open = false;
          }
          renderStream(ui.content, body);
          scrollBottom();
        }
      }
    }
    ui.content.classList.remove('streaming');
    render(ui.content, body);
    if (think) ui.thinkSum.textContent = '思考过程（' + think.length + ' 字）';
    ui.think.classList.remove('live');
    const sec = (performance.now() - t0) / 1000;
    const n = usage ? usage.completion_tokens : null;
    ui.meta.textContent = n
      ? `${n} tokens · ${sec.toFixed(1)}s · ${(n/sec).toFixed(1)} tok/s`
      : `${sec.toFixed(1)}s`;

    if (!body.trim()){
      // 正文为空：绝大多数情况是思考把 max_tokens 吃光了（finish_reason=length）
      ui.meta.textContent += finish === 'length' ? ' · 被截断' : ' · 没有正文';
      const attempt = ctx.attempt || 0;
      const cap = settings.max_tokens || 0;      // 0 = 不限
      // 建议预算 = 上限的 1/4（128~2048）；连续失败就减半，直到能挤出正文
      let suggest = Math.max(128, Math.min(2048, Math.round((cap || 16384) / 4)));
      if (attempt) suggest = Math.max(64, Math.round(suggest / Math.pow(2, attempt)));
      showEmptyAnswer(ui, {
        truncated: finish === 'length',
        thinkChars: think.length,
        limitText: cap > 0 ? ((n || cap) + ' tokens') : '不限',
        suggest: suggest,
        tight: cap > 0 && cap < 1024,
        onRetry: function(){
          runAnswer({ui: ui, localMsgs: localMsgs, epoch: epoch,
                     modelLabel: modelLabel, budget: suggest, attempt: attempt + 1});
        }
      });
    } else if (body || think){
      localMsgs.push({role:'assistant', content: body, reasoning: think,
                      meta: ui.meta.textContent, model: modelLabel});
    }
  }catch(e){
    ui.content.classList.remove('streaming');
    if (body) render(ui.content, body);
    if (e.name === 'AbortError'){
      ui.meta.textContent = '已停止';
      if (body || think){
        localMsgs.push({role:'assistant', content: body, reasoning: think,
                        meta: '已停止', model: modelLabel});
      }
    } else {
      ui.content.insertAdjacentHTML('beforeend',
        '<div class="errbox">出错了：' + esc(e.message) + '</div>');
      ui.meta.textContent = '';
    }
  }finally{
    busy = false; abortCtrl = null;
    els.send.textContent = '发送'; els.send.classList.add('primary');
    await persist();
    // 模型用 ```file:xxx 输出的内容落进沙箱（切走过就丢弃）
    if (body && epoch === sessionEpoch){
      const saved = await sbSaveFromText(body);
      if (saved){
        ui.meta.textContent += ' · 存了 ' + saved + ' 个文件到沙箱';
        els.sbCount.classList.add('hot');
      }
    }
  }
}

/* ---------- 其它 ---------- */
function autosize(){
  const t = els.input;
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 200) + 'px';
}
function openDrawer(on){
  els.drawer.classList.toggle('open', on);
  if (on) els.logBox.scrollTop = els.logBox.scrollHeight;
}

els.start.onclick = doStart;
els.stop.onclick = doStop;
els.send.onclick = doSend;
els.btnLog.onclick = () => openDrawer(!els.drawer.classList.contains('open'));
els.btnLogClose.onclick = () => openDrawer(false);
els.btnNew.onclick = newChat;
els.btnSide.onclick = () => els.sidebar.classList.toggle('collapsed');

/* ---------- 设置弹窗交互 ---------- */
els.btnSet.onclick = openSet;
els.setClose.onclick = closeSet;
els.setCancel.onclick = closeSet;
els.setSave.onclick = saveSet;
if (els.openServer) els.openServer.onclick = function(){ openDir('server'); };
if (els.openModels) els.openModels.onclick = function(){ openDir('models'); };
els.verCheck.onclick = checkVersion;
els.setModal.addEventListener('click', e => {
  if (e.target === els.setModal) closeSet();
});
document.querySelectorAll('.set-presets button').forEach(function(b){
  b.onclick = function(){
    els.setPrompt.value = b.dataset.p || '';
    els.setPrompt.focus();
  };
});
document.addEventListener('keydown', function(e){
  if (e.key === 'Escape' && els.setModal.classList.contains('open')) closeSet();
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && els.setModal.classList.contains('open')){
    e.preventDefault(); saveSet();
  }
});

/* ---------- 沙箱交互 ---------- */
els.btnSb.onclick = () => {
  const open = els.sbPanel.classList.toggle('open');
  document.body.classList.toggle('sbopen', open);
  if (open) sbLoad();
};
els.sbClose.onclick = () => {
  els.sbPanel.classList.remove('open');
  document.body.classList.remove('sbopen');
  sbShowList();
};
els.sbRefresh.onclick = sbLoad;
els.sbBack.onclick = sbShowList;
els.sbUpload.onclick = () => {
  if (!curId){ alert('先发一条消息，沙箱才会创建'); return; }
  els.sbFile.click();
};
els.sbFile.onchange = () => {
  const files = Array.from(els.sbFile.files || []);
  els.sbFile.value = '';
  if (files.length) sbUploadFiles(files);
};
els.sbNewFile.onclick = async () => {
  if (!curId){ alert('先发一条消息，沙箱才会创建'); return; }
  const name = prompt('新文件名（可带子目录，如 notes/a.md）', 'note.md');
  if (!name) return;
  try{ await sbWrite(name.trim(), ''); await sbOpen(name.trim()); }
  catch(e){ alert('创建失败：' + e.message); }
};
els.sbOpenDir.onclick = async () => {
  if (!curId){ alert('先发一条消息，沙箱才会创建'); return; }
  try{
    await fetch('/api/sandbox/' + encodeURIComponent(curId) + '/open', {method: 'POST'});
  }catch(e){}
};
els.sbList.addEventListener('click', e => {
  const row = e.target.closest('.sb-item');
  if (!row) return;
  if (e.target.closest('.sb-del')){ sbDelete(row.dataset.path); return; }
  sbOpen(row.dataset.path);
});
els.sbVdl.onclick = () => {
  if (!sbCur) return;
  const a = document.createElement('a');
  a.href = sbUrl(sbCur, '&download=1');
  a.download = sbCur.split('/').pop();
  document.body.appendChild(a); a.click(); a.remove();
};
els.sbVdel.onclick = () => { if (sbCur) sbDelete(sbCur); };
els.sbOutClose.onclick = () => els.sbOut.classList.remove('on');
els.sbRun.onclick = async () => {
  if (!sbCur || !curId) return;
  els.sbRun.disabled = true;
  els.sbRun.textContent = '运行中…';
  els.sbOut.classList.add('on');
  els.sbOutInfo.className = '';
  els.sbOutInfo.textContent = '执行中…';
  els.sbOutText.textContent = '';
  try{
    const r = await fetch('/api/sandbox/' + encodeURIComponent(curId) + '/run', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({path: sbCur})
    });
    const j = await r.json();
    if (j.error){
      els.sbOutInfo.className = 'bad';
      els.sbOutInfo.textContent = '错误';
      els.sbOutText.textContent = j.error;
    } else {
      els.sbOutInfo.className = j.ok ? 'ok' : 'bad';
      els.sbOutInfo.textContent = (j.ok ? '✓ 退出码 0'
        : (j.timed_out ? '✗ 超时被杀' : '✗ 退出码 ' + j.code)) +
        ' · ' + j.seconds + 's · ' + j.cmd;
      els.sbOutText.textContent = j.output || '(没有输出)';
    }
  }catch(e){
    els.sbOutInfo.className = 'bad';
    els.sbOutInfo.textContent = '请求失败';
    els.sbOutText.textContent = e.message;
  }finally{
    els.sbRun.disabled = false;
    els.sbRun.textContent = '运行';
  }
};
els.sbVHtml.onclick = () => {
  if (!sbCur) return;
  sbHtmlMode = !sbHtmlMode;
  if (sbHtmlMode){
    els.sbVBody.innerHTML = '';
    const fr = document.createElement('iframe');
    fr.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-popups');
    fr.src = sbUrl(sbCur);
    fr.style.height = Math.max(240, els.sbVBody.clientHeight - 6) + 'px';
    els.sbVBody.appendChild(fr);
    els.sbVHtml.textContent = '查看源码';
  } else {
    els.sbVHtml.textContent = '渲染预览';
    sbOpen(sbCur);
  }
};
els.sessList.addEventListener('click', e => {
  const row = e.target.closest('.sess');
  if (!row) return;
  if (e.target.closest('.sess-del')){ delSession(row.dataset.id, e); return; }
  openSession(row.dataset.id);
});
els.sel.onchange = () => {
  const m = models.find(x => x.id === els.sel.value);
  if (m && m.ctx) els.ctx.value = m.ctx;
};
els.input.addEventListener('input', function(){
  autosize();
  // 草稿存一份：改 JS 触发的整页刷新后能接着写
  try{ sessionStorage.setItem(DRAFT_KEY, els.input.value); }catch(e){}
});
els.input.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing){ e.preventDefault(); doSend(); }
});
els.stream.addEventListener('click', e => {
  const chip = e.target.closest('.chip');
  if (chip){ els.input.value = chip.dataset.q; autosize(); els.input.focus(); }
});

(async function init(){
  try{
    const r = await fetch('/api/models', {cache:'no-store'});
    const list = await r.json();
    if (!Array.isArray(list)) throw new Error('no backend');
    models = list;
    if (!models.length) throw new Error('no backend');
    els.sel.innerHTML = models.map(m =>
      `<option value="${m.id}">${m.label}${m.exists ? '' : '（文件缺失）'}</option>`).join('');
    const first = models.find(m => m.exists) || models[0];
    if (first){ els.sel.value = first.id; els.ctx.value = first.ctx; }
  }catch(e){
    // 没连上后端（比如直接打开 html 文件、或静态预览）
    els.sel.innerHTML = '<option value="">未连接后端</option>';
    els.start.disabled = true;
    els.stop.disabled = true;
    els.pill.className = 'pill err';
    els.pillText.textContent = '未连接';
    els.hint.textContent = '当前是静态页面，没有后端接口 —— 请双击 E:\\llm\\webui\\启动控制台.bat';
    const d = document.createElement('div');
    d.className = 'empty';
    d.innerHTML = '<h2>没有连上本地服务</h2>' +
      '<p>你现在打开的是单独的 HTML 文件或静态预览，<code style="color:#9fb4dd">/api/models</code> 不存在。</p>' +
      '<p>请运行 <code style="color:#9fb4dd">E:\\llm\\webui\\启动控制台.bat</code>，它会起服务并自动打开 <code style="color:#9fb4dd">http://127.0.0.1:8890</code></p>';
    els.stream.innerHTML = '';
    els.stream.appendChild(d);
    els.empty = d;
    return;
  }
  await loadSettings();
  const ver = await fetchVersion();
  pageVersion = (ver && ver.hash) || '';
  showVersion(ver, false);
  await loadSessions();
  let last = null;
  try{ last = localStorage.getItem('curSession'); }catch(e){}
  if (last && sessions.some(s => s.id === last)) await openSession(last);
  sbLoad();

  poll();
  setInterval(poll, 1500);
  try{
    const draft = sessionStorage.getItem(DRAFT_KEY);
    if (draft){ els.input.value = draft; autosize(); }
  }catch(e){}
  els.input.focus();
})();
