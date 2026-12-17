import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

// 使用真实构建和生成绑定，桥接响应受控；不替代 Wails/WebView2 实机验收。
function bootstrap() {
  localStorage.setItem('environment-ready', '1');
  const listeners = new Map();
  const clone = (value) => structuredClone(value);
  const calls = [];
  const editing = location.search.includes('editing');
  const songs = (editing ? Array.from({ length: 50 }, (_, i) => i + 1) : [1, 2]).map((index) => ({ index, song_id: `qa${index}`, difficulty: { name: 'FTR', constant: 10 },
    score: { achievement: 99, rank: 'EX', pure: 100, far: 0, lost: 0 }, user: { comment: '' },
    video: { url: `https://www.bilibili.com/video/BV1op4y1W7M2?p=${index}`, owner_name: 'QA 发布者' },
    clip: { start_ms: 0, duration_ms: 1000, confirmed_key: `saved${index}` } }));
  const project = { schema_version: 1, game: 'arcaea', player: { name: 'QA' }, source: { type: 'manual' },
    defaults: { clips: { start_ms: 0, duration_ms: 1000 } }, songs, thoughts: [], play_order: songs.map((song) => ({ kind: 'song', song_index: song.index })) };
  if (location.search.includes('order')) project.play_order = [{ kind: 'song', song_index: 2 }];
  if (editing) { songs[0].clip = undefined; songs[11].clip = undefined; songs[0].video.url = 'https://www.youtube.com/watch?v=qa1'; }
  const states = songs.map((song) => ({ index: song.index, song_id: song.song_id, difficulty: 'FTR', url: song.video.url,
    request_id: `${100 + song.index}`, status: song.index === 1 ? 'failed' : 'ready', error: song.index === 1 ? 'QA 缓存丢失' : '',
    preview_ready: true, preview_url: `/preview/${song.index}.mp4`, preview_audio_url: `/preview/${song.index}.m4a`,
    duration_ms: 3000, owner_name: 'QA 发布者', confirmed: true, material_ready: song.index === 2, progress: -1 }));
  if (editing) {
    for (const state of states) { state.confirmed = Boolean(songs[state.index - 1].clip); state.material_ready = state.confirmed; state.status = state.confirmed ? 'ready' : 'preview'; state.error = ''; }
    states[11].duration_ms = 15000;
    Object.assign(states[0], { status: 'downloading', preview_ready: false, progress: 0.1 });
  }
  const qa = window.qa = { calls, project, states, previewCount: 1, emit(name, value) { for (const cb of listeners.get(name) || []) cb(clone(value)); } };
  qa.cache = { rendering: false, downloading: false, in_use: false };
  qa.dialogOpens = 0;
  const showModal = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function () { qa.dialogOpens++; return showModal.call(this); };
  const disk = qa.disk = JSON.parse(localStorage.getItem('qa-projects') || '{}');
  const persist = () => localStorage.setItem('qa-projects', JSON.stringify(disk));
  let cursor = { id: '', session: '', revision: '' };
  let session = 0;
  function check(current) {
    if (['id', 'session', 'revision'].some(key => current[key] !== cursor[key])) throw Error('游标未更新');
  }
  function open(current, id) {
    check(current);
    if (qa.openError) throw Error('读取失败');
    cursor = { id, session: String(++session), revision: disk[id].revision };
    return clone({ ...disk[id], cursor });
  }
  const functions = {
    EnableProjectCloseGuard: () => {
      if (listeners.get('project:before-close')?.size !== 1) throw Error('关窗订阅异常');
    },
    ResolveProjectClose: (request, current, allow) => {
      check(current);
      if (qa.closeError) throw Error('桥接失败');
      qa.closed = { request, allow };
    },
    ListProjectSaves: () => Object.values(disk).map(item => item.summary).sort((a,b) => b.updated_at.localeCompare(a.updated_at)),
    OpenProjectSave: open,
    CreateProjectSave: (current, state) => {
      check(current);
      if (qa.createError) throw Error('目录不可写');
      const id = '20261217_163000_00' + Object.keys(disk).length;
      const date = new Date().toISOString();
      disk[id] = { revision: '1', state: clone(state), summary: { id, created_at: date, updated_at: date,
        player_name: state.project.player.name, song_count: state.project.songs.length } };
      persist();
      return open(current, id);
    },
    UpdateProjectSave: async (current, state) => {
      check(current);
      if (qa.hold) await new Promise(resolve => { qa.release = () => { qa.hold = false; resolve(); }; });
      check(current);
      if (qa.failure) throw Error(qa.failure);
      const file = disk[current.id];
      file.state = clone(state);
      file.summary.updated_at = new Date().toISOString();
      file.summary.song_count = state.project.songs.length;
      file.revision = String(Number(file.revision) + 1);
      cursor = { ...current, revision: file.revision };
      persist();
      return cursor;
    },
    Status: () => ({ tools: [], song_count: 2 }), Version: () => 'qa',
    CheckResourceUpdate: () => ({ update_available: false }), CheckOPAudioUpdate: () => ({ files: [] }), ThoughtAudioOptions: () => [],
    PickFile: () => qa.path || '',
    Import: async () => {
      if (qa.delayImport) await new Promise(resolve => { qa.finishImport = resolve; });
      if (qa.importError) throw Error('识别失败');
      return { Project: clone(project), Notes: qa.notes || ( location.search.includes('limits') ? ['#8 QA 提示', '#10 QA 提示', '#20 QA 提示'] : []) };
    },
    Review: (value) => ({ project: clone(value), renderable: true, problems: [], rows: value.songs.map((song) => ({ song_id: song.song_id, title: location.search.includes('long') ? '超长标题LongTitle'.repeat(18) + song.song_id : song.song_id, difficulty: 'FTR', difficulties: ['FTR'], problems: [] })) }),
    VideoInfos: (value) => {
      if (location.search.includes('saves')) {
        const result = value.songs.map((song,i) => ({ ...states[i], url: song.video?.url || '', request_id: cursor.session + i,
          preview_ready: false, status: 'missing', material_ready: false, error: '' }));
        if (qa.delayQuery) return new Promise(resolve => { qa.finishQuery = () => resolve(result); });
        return result;
      }
      const snapshot = clone(states);
      return location.search.includes('race') ? new Promise((resolve) => { qa.resolveQuery = () => resolve(snapshot); }) : snapshot;
    }, Jacket: () => '', PickOutput: () => '/qa/result.mp4',
    RetryVideoPreparation: (id, difficulty, request) => {
      const state = states.find((state) => state.song_id === id);
      if (state.request_id !== request) throw Error('素材任务已改变');
      Object.assign(state, { request_id: `${Number(request) + 10}`, status: 'queued', error: '', progress: -1 });
      return clone(state);
    },
    CancelVideoPreparation: (id) => { const state = states.find((state) => state.song_id === id); state.status = 'cancelled'; qa.emit('video:event', state); },
    ConfirmVideoRange: (song, clip) => {
      const saved = { ...clone(song), clip: { ...clip, confirmed_key: 'new-saved' } };
      const state = states.find((item) => item.song_id === song.song_id);
      Object.assign(state, { request_id: `${Number(state.request_id) + 10}`, confirmed: true, material_ready: true, status: 'ready' });
      return { song: saved, state: clone(state) };
    },
    ReleasePreview: () => { qa.previewCount = 0; },
    CacheInfo: () => ({ preview_count: qa.previewCount, video_bytes: 20, render_bytes: 10, total_bytes: 30, ...qa.cache }),
    ClearCache: () => { if (qa.previewCount) throw Error('缓存正在预览'); },
    StartRender: () => ({ job_id: 'qa-job', output: '/qa/result.mp4' }),
  };
  window.go = { app: { App: new Proxy({}, { get(_, name) { return async (...args) => {
    calls.push({ name, args: clone(args) });
    if (!(name in functions)) throw Error(`未配置的桥接：${name}`);
    return functions[name](...args);
  }; } }) } };
  window.runtime = { EventsOnMultiple(name, callback) { const set = listeners.get(name) || new Set(); set.add(callback); listeners.set(name, set); return () => set.delete(callback); } };
}

// 在页面中测量真实边界和命中目标，防止仅检查文档宽度漏掉局部裁切。
function measureNavigation() {
  const all = selector => [...document.querySelectorAll(selector)];
  const box = node => {
    const { left, top, right, bottom } = node.getBoundingClientRect();
    return { left, top, right, bottom };
  };
  const contains = (a, b) => a.left <= b.left && b.right <= a.right && a.top <= b.top && b.bottom <= a.bottom;
  const overlap = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  const bounds = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  const header = box(document.querySelector('.topbar'));
  const workspace = box(document.querySelector('.workspace'));
  const footer = document.querySelector('.footer');
  const errors = [];
  const buttons = all('.topbar .nav-item');
  const nav = buttons.map((button, i) => {
    const label = button.querySelector('.nav-label');
    const range = document.createRange();
    range.selectNodeContents(label);
    const text = box(range), rect = box(button);
    const style = getComputedStyle(button);
    if (!contains(bounds, header) || !contains(header, rect) || !contains(rect, text) ||
        text.right <= text.left || text.bottom <= text.top || range.getClientRects().length !== 1)
      errors.push('裁切 ' + i);
    for (const x of [text.left + 1, text.right - 1, (text.left + text.right) / 2]) {
      if (!button.contains(document.elementFromPoint(x, (text.top + text.bottom) / 2))) errors.push('遮挡 ' + i);
    }
    if (buttons.slice(0, i).some(prev => overlap(rect, box(prev)))) errors.push('重叠 ' + i);
    return { label: label.textContent, rect, text, selected: button.classList.contains('selected'),
      current: button.getAttribute('aria-current'), focused: button === document.activeElement,
      visibleFocus: button.matches(':focus-visible') && style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0 };
  });
  const fields = all('.page-heading h1,.save-status,.heading-tag').map(box);
  if (fields.some((a, i) => fields.slice(0, i).some(b => overlap(a, b)))) errors.push('页标题与状态重叠');
  if (header.bottom > workspace.top || document.documentElement.scrollWidth > innerWidth) errors.push('导航侵入正文');
  const bottom = all('.footer button').map(button => {
    const b = box(button);
    if (!contains(bounds, b) || !contains(box(footer), b) ||
        !button.contains(document.elementFromPoint((b.left+b.right)/2, (b.top+b.bottom)/2))) errors.push('底栏按钮被遮挡');
    return b;
  });
  if (footer && (box(footer).top < workspace.bottom || overlap(bottom[0], bottom[1]))) errors.push('底栏重叠');
  return { width: innerWidth, title: document.querySelector('h1').textContent, nav, header, fields, bottom, errors };
}

// TC_UI_V111_031。逐行比较文字 Range 和控件，允许不同组换行。
function toolbarOverlaps(parts) {
  const hits = [];
  for (const [i, a] of parts.entries()) {
    for (const b of parts.slice(0, i)) {
      if (a.name !== b.name && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom)
        hits.push([b.name, a.name]);
    }
  }
  return hits;
}

function measureToolbar() {
  const bar = document.querySelector('.review-toolbar');
  const main = document.querySelector('.main-area');
  const [jump, filter] = bar.querySelectorAll('label');
  const [number, checkbox] = bar.querySelectorAll('input');
  const [prev, next] = bar.querySelectorAll('button');
  const rect = ({ left, top, right, bottom }) => ({ left, top, right, bottom });
  const box = el => rect(el.getBoundingClientRect());
  const inside = (a, b) => b.left >= a.left && b.top >= a.top && b.right <= a.right && b.bottom <= a.bottom;
  const controls = [jump, filter, prev, next];
  const parts = [], labels = [], errors = [];
  const groups = controls.map((el, i) => ({ name: ['jump', 'filter', 'prev', 'next'][i], ...box(el) }));
  const bounds = box(bar);
  if (!inside(box(main), bounds) || !inside({left:0,top:0,right:innerWidth,bottom:innerHeight}, bounds))
    errors.push('工具条越界');
  for (const el of [document.documentElement, main, bar, ...controls, number, document.querySelector('.save-status')]) {
    if (el.scrollWidth > el.clientWidth) errors.push('横向溢出 ' + el.className);
  }
  for (const button of [prev, next]) {
    const r = box(button);
    if (button.disabled || !button.contains(document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2)))
      errors.push('按钮不可达 ' + button.textContent);
  }
  for (const group of groups) if (!inside(bounds, group)) errors.push('组越界 ' + group.name);
  function check(name, el, r) {
    parts.push({ name, ...rect(r) });
    if (!inside(box(el), r) || !inside(bounds, r) || !r.width || !r.height) errors.push('裁切 ' + name);
    for (const x of [r.left + 1, (r.left + r.right) / 2, r.right - 1]) {
      if (!el.contains(document.elementFromPoint(x, (r.top + r.bottom) / 2))) errors.push('遮挡 ' + name);
    }
  }
  function text(name, el, before, after) {
    const range = document.createRange();
    range.selectNodeContents(el);
    if (before) range.setEndBefore(before);
    if (after) range.setStartAfter(after);
    labels.push(range.toString().trim());
    for (const r of range.getClientRects()) if (r.width > 0) check(name, el, r);
  }
  text('jump', jump, number);
  check('number', number, number.getBoundingClientRect());
  text('total', jump, null, number);
  check('checkbox', checkbox, checkbox.getBoundingClientRect());
  text('filter', filter, null, checkbox);
  text('prev', prev);
  text('next', next);
  return { width: innerWidth, height: innerHeight, index: number.value, checked: checkbox.checked,
    bounds, groups, parts, labels, errors, player: qa.project.player.name,
    nameVisible: document.querySelector('.save-status').textContent.includes(qa.project.player.name) };
}

function measureGeneration() {
  const one = selector => {
    const nodes = document.querySelectorAll(selector);
    if (nodes.length !== 1) throw Error(selector + ' 匹配数量 ' + nodes.length);
    return nodes[0];
  };
  const task = one('.output-picker').closest('section');
  const log = one('.log-card'), panel = one('.material-summary');
  const main = one('.main-area');
  main.scrollTop = panel.scrollTop = 0;
  const a = task.getBoundingClientRect(), b = log.getBoundingClientRect(), c = panel.getBoundingClientRect();
  const rowButtons = [...panel.querySelectorAll('.material-row button.text')];
  const overflow = [document.documentElement, main, one('.content-grid'), task, log, panel].some(el => el.scrollWidth > el.clientWidth);
  const missed = [];
  for (const [i, button] of rowButtons.entries()) {
    button.scrollIntoView({ block: 'nearest' });
    const r = button.getBoundingClientRect(), p = panel.getBoundingClientRect();
    if (r.top < p.top - 1 || r.bottom > p.bottom + 1 || r.width <= 0 || r.height <= 0 ||
        button.disabled || button.textContent !== '去编辑' ||
        !button.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2))) missed.push(i+1);
  }
  panel.scrollTop = panel.scrollHeight;
  const last = rowButtons.at(-1);
  const end = last.getBoundingClientRect(), view = panel.getBoundingClientRect();
  return { task: a.toJSON(), log: b.toJSON(), panel: c.toJSON(), overflow, count: rowButtons.length, missed,
    last: last.closest('.material-row').querySelector('strong').textContent,
    travel: panel.scrollTop, max: panel.scrollHeight - panel.clientHeight,
    lastVisible: end.top >= view.top && end.bottom <= view.bottom &&
      last.contains(document.elementFromPoint(end.x+end.width/2, end.y+end.height/2)) };
}

test(process.env.QA_NAV_LAYOUT ? '七项导航、焦点、选档与保存重试' : process.env.QA_SAVES ? '真实组件：建档、切换、恢复、冲突和关窗' : process.env.QA_EDITING ? '真实组件：数字提交、下载中导航与草稿保留、长列表布局' : process.env.QA_QUERY_RACE ? '查询返回前到达的完成事件必须解除素材门禁' : '真实组件：重试、旧事件、进度、确认、切歌、清理和生成门禁', { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'arcb9-ui-'));
  const frontend = resolve(import.meta.dirname);
  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url, 'http://localhost').pathname;
      if (path === '/qa-font' && process.env.QA_FONT) { response.setHeader('Content-Type', 'font/collection'); response.end(await readFile(process.env.QA_FONT)); return; }
      const file = join(frontend, 'dist', path === '/' ? 'index.html' : path);
      let body = await readFile(file);
      if (path === '/') body = Buffer.from(body.toString().replace('<head>', `<head><script>(${bootstrap.toString()})();</script>`));
      if (path === '/' && process.env.QA_FONT) body = Buffer.from(body.toString().replace('</head>', '<style>@font-face{font-family:QA;src:url(/qa-font)}:root{font-family:QA,sans-serif}</style></head>'));
      response.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html');
      response.end(body);
    } catch { response.writeHead(404); response.end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const chromium = spawn(process.env.QA_CHROMIUM || '/usr/bin/chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', `--user-data-dir=${directory}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let socket;
  let browserLog = '';
  chromium.stderr.on('data', (data) => { browserLog += data; });
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    let port;
    for (let i = 0; i < 100; i++) {
      try { port = (await readFile(join(directory, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; break; } catch { await delay(50); }
    }
    assert.ok(port, browserLog);
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    socket = new WebSocket(targets.find((target) => target.type === 'page').webSocketDebuggerUrl);
    await once(socket, 'open');
    let nextID = 0;
    const pending = new Map();
    socket.addEventListener('message', (event) => { const result = JSON.parse(event.data); if (result.id) { pending.get(result.id)?.(result); pending.delete(result.id); } });
    const send = (method, params = {}) => new Promise((resolve) => { const id = ++nextID; pending.set(id, resolve); socket.send(JSON.stringify({ id, method, params })); });
    const evaluate = async (expression) => {
      const reply = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      assert.ok(!reply.result?.exceptionDetails, JSON.stringify(reply.result?.exceptionDetails));
      return reply.result.result.value;
    };
    const until = async (expression) => {
      for (let i = 0; i < 100; i++) { if (await evaluate(expression)) return; await delay(30); }
      assert.fail(`等待失败：${expression}\n${await evaluate('document.body.innerText')}`);
    };
    const click = async (text) => {
      assert.equal(await evaluate(`(() => { const button = [...document.querySelectorAll('button')].find((b) => (b.querySelector('.nav-label')?.textContent || b.textContent).trim() === ${JSON.stringify(text)}); if (!button || button.disabled) return false; button.click(); return true; })()`), true, `按钮不可达：${text}`);
      await delay(50);
    };
    await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/${process.env.QA_SAVES ? '?saves=1' : process.env.QA_EDITING ? '?editing=1' : process.env.QA_QUERY_RACE ? '?race=1' : process.env.QA_ORDER ? '?order=1' : '?qa=1'}${process.env.QA_LONG_TITLES ? '&long=1' : ''}${process.env.QA_NAV_GESTURES === 'limits' ? '&limits=1' : ''}` });
    await until(`!!document.querySelector('.nav-item')`);
    const resize = async width => {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await evaluate('document.fonts.ready.then(()=>new Promise(ok=>requestAnimationFrame(()=>ok(true))))');
    };
    const snapshot = async name => {
      if (!process.env.QA_SCREENSHOT) return;
      await evaluate('document.fonts.ready.then(()=>new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(()=>ok(true)))))');
      const shot = await send('Page.captureScreenshot');
      const file = process.env.QA_SCREENSHOT.replace(/\.png$/, '') + '-' + name + '.png';
      await writeFile(file, Buffer.from(shot.result.data, 'base64'));
    };
    const pointer = async selector => {
      const point = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        el.scrollIntoView({block:'nearest'});
        const r = el.getBoundingClientRect(), x = r.x+r.width/2, y = r.y+r.height/2;
        return !el.disabled && el.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
      })()`);
      assert.ok(point, selector);
      for (const type of ['mousePressed','mouseReleased'])
        await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    };
    const key = async (key, vk, modifiers = 0) => {
      for (const type of ['keyDown','keyUp'])
        await send('Input.dispatchKeyEvent', { type, modifiers, key, text: key === 'Enter' && type === 'keyDown' ? String.fromCharCode(13) : undefined, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode: vk });
    };
    if (process.env.QA_NAV_LAYOUT) {
      const labels = ['导入图片 / JSON','填写感想','识别信息','编排顺序','生成视频','完成与导出','设置'];
      const selectPage = i => pointer('.nav-item:nth-child(' + (i+1) + ')');
      const check = async (phase, i, keyboard = false) => {
        await until("document.querySelector('h1').textContent===" + JSON.stringify(labels[i]));
        const info = await evaluate('(' + measureNavigation.toString() + ')()');
        console.log('导航', phase, JSON.stringify(info));
        assert.deepEqual(info.errors, []);
        assert.deepEqual(info.nav.map(b => b.label), labels);
        assert.equal(info.bottom.length, i < 5 ? 2 : 0);
        for (const [n, b] of info.nav.entries()) {
          assert.equal(b.selected, n === i);
          assert.equal(b.current, n === i ? 'page' : null);
          if (keyboard) {
            assert.equal(b.focused, n === i);
            assert.equal(b.visibleFocus, n === i);
          }
        }
      };
      for (const width of [480, 759, 760, 761, 800, 960, 961, 1280, 1600]) {
        await resize(width);
        for (const i of labels.keys()) {
          await selectPage(i);
          await check('无档鼠标', i);
        }
        await selectPage(0);
        await key('Tab', 9);
        await key('Tab', 9, 8);
        for (const i of labels.keys()) {
          if (i) await key('Tab', 9);
          await until("document.activeElement === document.querySelectorAll('.nav-item')[" + i + "]");
          if (i % 2) await key(' ', 32);
          else await key('Enter', 13);
          await check('无档键盘', i, true);
          if (i === 0 && [480,760,761].includes(width)) await snapshot('focus-' + width);
        }
      }
      await resize(480);
      await selectPage(0);
      await evaluate("qa.project.player.name='长名测试'+'PlayerABC123'.repeat(8)");
      await click('JSON 导入');
      await pointer('textarea');
      await send('Input.insertText', { text: '{}' });
      await click('导入');
      await until("!!document.querySelector('.save-status.saved')");
      await pointer('.footer .primary');
      await check('下一步', 2);
      await pointer('.footer .quiet');
      await check('上一步', 1);
      await selectPage(0);
      await evaluate('qa.reloading=true');
      await send('Page.reload');
      await until("window.qa && !qa.reloading && document.querySelector('.save-picker')?.options.length===2");
      assert.equal(await evaluate("!!document.querySelector('.save-status')"), false);
      await evaluate("document.querySelector('.save-picker').scrollIntoView({block:'center'})");
      await snapshot('picker');
      await evaluate("document.querySelector('.save-picker').focus()");
      await key('ArrowDown', 40);
      await until("!!document.querySelector('.save-status.saved')");
      await selectPage(2);
      await until("!!document.querySelector('textarea')");
      for (const width of [480,759,760,761,800]) {
        await resize(width);
        await evaluate("document.querySelector('.main-area').scrollTop=0");
        await check('长名恢复', 2);
        const status = await evaluate(`(() => {
          const el = document.querySelector('.save-status');
          return { name: el.textContent.includes('长名测试') && el.textContent.includes('PlayerABC123'.repeat(8)),
            inside: el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight };
        })()`);
        assert.deepEqual(status, { name: true, inside: true });
        await snapshot('long-' + width);
      }
      await resize(480);
      await evaluate("qa.failure='模拟写入失败'");
      await pointer('textarea');
      await send('Input.insertText', { text: '重试后保留' });
      await until("!!document.querySelector('.save-alert')");
      await evaluate("document.querySelector('.main-area').scrollTop=0");
      await check('写入失败', 2);
      await snapshot('save-error');
      await evaluate("qa.failure=''");
      await pointer('.save-alert button');
      await until("!!document.querySelector('.save-status.saved') && !document.querySelector('.save-alert')");
      assert.equal(await evaluate('Object.values(qa.disk)[0].state.project.songs[0].user.comment'), '重试后保留');
      await evaluate("document.querySelector('.main-area').scrollTop=0");
      await check('重试通过', 2);
      await snapshot('retry');
      console.log('PASS：七项导航鼠标及键盘、焦点、底栏、长名选档与保存重试');
      return;
    }
    if (process.env.QA_SAVES) {
      await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 850, deviceScaleFactor: 1, mobile: false });
      const shot = async name => {
        if (!process.env.QA_SCREENSHOT) return;
        const image = await send('Page.captureScreenshot');
        await writeFile(process.env.QA_SCREENSHOT + '-' + name + '.png', Buffer.from(image.result.data, 'base64'));
      };
      const fill = async (selector, value) => {
        await evaluate(`(() => { const el = document.querySelector('${selector}');
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,'${value}');
          el.dispatchEvent(new Event('input',{bubbles:true})); })()`);
      };
      const restart = async () => {
        await evaluate('window.qa.reloading = true');
        await send('Page.reload');
        await until("window.qa && !qa.reloading && !!document.querySelector('.save-picker')");
        assert.equal(await evaluate("!!document.querySelector('.save-status')"), false);
      };
      const select = async n => {
        await until("!document.querySelector('.save-picker').disabled");
        await evaluate(`(() => { const el = document.querySelector('.save-picker'); el.value = Object.keys(qa.disk)[${n}];
          el.dispatchEvent(new Event('change',{bubbles:true})); })()`);
        await until("!document.querySelector('.shell').inert");
      };
      const home = () => click('导入图片 / JSON');
      const close = request => evaluate(`qa.emit('project:before-close','${request}')`);
      const a = 'Object.values(qa.disk)[0].state';
      await close('empty');
      await until("qa.closed?.allow");
      await restart();
      await click('选择文件');
      assert.equal(await evaluate('Object.keys(qa.disk).length'), 0);
      await evaluate("qa.path='sample.png'; qa.importError=true; qa.notes=['#1 请核对成绩']; qa.project.player.name='Hikari'");
      await click('选择文件');
      await click('导入');
      assert.equal(await evaluate('Object.keys(qa.disk).length'), 0);
      await evaluate("qa.importError=false; qa.createError=true");
      await click('导入');
      await until("document.body.innerText.includes('目录不可写')");
      await evaluate("qa.createError=false; qa.delayQuery=true; qa.delayImport=true");
      await click('导入');
      await until('!!qa.finishImport');
      await close('importing');
      await until("qa.closed?.request==='importing' && !qa.closed.allow");
      assert.equal(await evaluate('Object.keys(qa.disk).length'), 0);
      await evaluate('qa.delayImport=false; qa.finishImport()');
      await until('!!qa.finishQuery');
      assert.equal(await evaluate("qa.calls.filter(c=>c.name==='Import').at(-1).args[0]"), 'image');
      await fill('.thought-editor input', '开场');
      await fill('textarea','第一份感想');
      await click('保存片段');
      await click('识别信息');
      await click('标记已核对');
      await fill('textarea','第一份评语');
      await click('编排顺序');
      await click('移除'); await click('移除');
      await home();
      await evaluate("qa.delayQuery=false; qa.notes=[]; const song=qa.project.songs[0]; song.score.achievement=98; song.video.url+='0'; song.clip.start_ms=1000");
      await click('JSON 导入');
      await fill('textarea','{}');
      await evaluate("delete qa.project.songs[1].video");
      await click('导入');
      await until('Object.keys(qa.disk).length===2');
      assert.equal(await evaluate("qa.calls.filter(c=>c.name==='Import').at(-1).args[0]"), 'json');
      assert.deepEqual(await evaluate(a + '.project.play_order'), []);
      assert.deepEqual(await evaluate(a + '.acknowledged_notes'), [0]);
      await click('识别信息');
      await until("document.querySelector('input[max=\"10000000\"]').value==='9800000'");
      await home();
      await until("document.querySelector('.save-picker').options.length===3");
      await shot('home');
      await evaluate('qa.openError=true');
      await select(0);
      await until("document.body.innerText.includes('读取失败')");
      await evaluate('qa.openError=false');
      await select(0);
      await until("document.querySelector('textarea')?.value==='第一份感想'");
      await evaluate("qa.finishQuery(); qa.emit('video:event',{...qa.states[0],request_id:'10',error:'过期事件'})");
      await click('识别信息');
      await until("document.body.innerText.includes('撤销核对')");
      assert.equal(await evaluate("document.querySelector('textarea').value"), '第一份评语');
      assert.equal(await evaluate("document.querySelector('input[max=\"10000000\"]').value"), '9900000');
      assert.equal(await evaluate("document.body.innerText.includes('过期事件')"), false);
      await until("!!document.querySelector('.clip-times input')");
      await fill('.clip-times input','0:00.5');
      await evaluate('window.confirm=()=>false');
      await close('clip');
      await until("qa.closed?.request==='clip' && !qa.closed.allow");
      await home();
      await click('手动新建分表');
      assert.equal(await evaluate('Object.keys(qa.disk).length'), 2);
      await click('识别信息');
      assert.equal(await evaluate("document.querySelector('.clip-times input').value"), '0:00.5');
      await fill('.clip-times input','0:00');
      await click('生成视频'); await click('选择路径');
      assert.equal(await evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent==='开始生成').disabled"), true);
      await click('识别信息');
      await fill('textarea','立即关窗');
      await close('quick');
      await until("qa.closed?.request==='quick' && qa.closed.allow");
      assert.equal(await evaluate(a + '.project.songs[0].user.comment'),'立即关窗');
      await restart();
      for (const n of [0,1]) {
        await select(n);
        await until("qa.calls.filter(c=>c.name==='VideoInfos').length===" + (n+1));
        const restored = await evaluate("qa.calls.filter(c=>c.name==='VideoInfos').at(-1).args[0].songs[0]");
        assert.equal(restored.score.achievement,99-n);
        assert.equal(restored.clip.start_ms,n*1000);
        assert.equal(restored.video.url.endsWith('p=10'),!!n);
        if (n === 1) {
          await click('生成视频'); await click('选择路径');
          assert.equal(await evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent==='开始生成').disabled"), true);
        }
        await home();
      }
      await click('手动新建分表');
      await until("document.querySelector('.heading-tag')?.innerText.includes('1 / 1')");
      await click('新增歌曲 →');
      await until("Object.values(qa.disk)[2].state.project.songs.length===2");
      await click('填写感想');
      await fill('textarea','尚未保存');
      await evaluate('window.confirm=()=>false');
      await home(); await select(0);
      await evaluate('qa.closeError=true');
      await close('interrupted');
      await until("document.body.innerText.includes('重试取消关窗')");
      await evaluate('qa.closeError=false');
      await click('重试取消关窗');
      await until("qa.closed?.request==='interrupted' && !qa.closed.allow");
      await close('cancel');
      await until("qa.closed?.request==='cancel' && !qa.closed.allow");
      await evaluate('window.confirm=()=>true');
      await select(1);
      await click('识别信息');
      await evaluate("qa.failure='无法写入，请检查目录权限后重试'");
      await fill('textarea','待重试');
      await close('failed');
      await until("qa.closed?.request==='failed' && !qa.closed.allow");
      await home();
      await shot('error');
      await evaluate("qa.failure=''");
      await click('重试保存');
      await until("document.querySelector('.save-status').textContent.includes('已保存')");
      await click('识别信息');
      await evaluate("qa.failure='存档已被其他程序修改'");
      await fill('textarea','保留副本');
      await until("document.body.innerText.includes('存档已被其他程序修改')");
      await click('另存为新档');
      await until('Object.keys(qa.disk).length===4');
      assert.equal(await evaluate("Object.values(qa.disk)[3].state.project.songs[0].user.comment"), '保留副本');
      assert.deepEqual(await evaluate("Object.values(qa.disk)[3].state.project.songs[1].video"), {});
      assert.equal(await evaluate("Object.values(qa.disk)[1].state.project.songs[1].video===undefined"), true);
      console.log('PASS：导入中关窗拒绝，图片和 JSON 分流，冲突另存保留默认来源与原档');
      assert.equal(await evaluate("Object.values(qa.disk)[1].state.project.songs[0].user.comment"),'待重试');
      await click('识别信息');
      await evaluate("qa.failure=''; qa.hold=true");
      await fill('textarea','旧响应');
      await until('!!qa.release');
      await fill('textarea','关窗前最后一次编辑');
      await close('last'); await close('last');
      assert.notEqual(await evaluate('qa.closed.request'),'last');
      await evaluate('qa.release()');
      await until("qa.closed?.request==='last' && qa.closed.allow");
      assert.equal(await evaluate("qa.calls.filter(c=>c.name==='ResolveProjectClose' && c.args[0]==='last').length"),1);
      assert.equal(await evaluate("Object.values(qa.disk)[3].state.project.songs[0].user.comment"),'关窗前最后一次编辑');
      assert.equal(await evaluate("JSON.stringify(qa.disk).includes('/preview/')"),false);
      return;
    }
    if (process.env.QA_TOOLBAR) assert.ok(process.env.QA_EDITING, 'QA_TOOLBAR 需同时启用 QA_EDITING');
    if (process.env.QA_TOOLBAR === 'long') await evaluate("qa.project.player.name='长名测试'+'PlayerABC123'.repeat(8)");
    await click('JSON 导入');
    await evaluate(`(() => { const input = document.querySelector('textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '{}'); input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await click('导入');
    await until(`window.qa.calls.some((call) => call.name === 'VideoInfos')`);
    if (process.env.QA_ORDER) {
      await click('生成视频'); await click('选择路径');
      const disabled = `[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='开始生成').disabled`;
      await until(`!(${disabled})`);
      await evaluate(`Object.assign(window.qa.states[1],{status:'failed',material_ready:false,error:'编排内缓存失效'}); window.qa.emit('video:event',window.qa.states[1]);`);
      await until(disabled);
      await evaluate(`Object.assign(window.qa.states[1],{status:'ready',material_ready:true,error:''}); window.qa.emit('video:event',window.qa.states[1]);`);
      await until(`!(${disabled})`);
      console.log('PASS：未编排歌曲的失败不阻止生成，编排内素材失效会撤销 ready，恢复后重新允许生成');
      return;
    }
    if (process.env.QA_LAYOUT_ONLY) {
      await click('生成视频');
      await evaluate(`for (const state of window.qa.states) { Object.assign(state, { confirmed: false, material_ready: false }); window.qa.emit('video:event', state); }`);
      for (const width of [1600, 1280, 800, 480]) {
        await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
        await delay(100);
        await evaluate('document.fonts.ready');
        console.log('布局：', width, await evaluate(`JSON.stringify({overflow:document.documentElement.scrollWidth>innerWidth, nav:[...document.querySelectorAll('.nav-item')].map(b=>({text:b.textContent, width:b.clientWidth, scroll:b.scrollWidth}))})`));
        const screenshot = await send('Page.captureScreenshot');
        await writeFile(process.env.QA_SCREENSHOT.replace('.png', '-' + width + '.png'), Buffer.from(screenshot.result.data, 'base64'));
      }
      return;
    }
    if (process.env.QA_EDITING) {
      const input = async (selector, value) => {
        await evaluate(`(() => { const input = document.querySelector(${JSON.stringify(selector)}); input.focus(); input.select(); })()`);
        if (value) await send('Input.insertText', { text: value });
        else { await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', windowsVirtualKeyCode: 8 }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', windowsVirtualKeyCode: 8 }); }
      };
      const jump = '.review-toolbar input[type=number]';
      const enter = async () => {
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      };
      const at = (index) => until(`document.querySelector('.heading-tag')?.textContent === '第 ${index} / 50 首'`);
      // 在 B50 的实际切换后检查工具条，不直接设置页面或曲目状态。
      const toolbarWidths = [480, 500, 520, 540, 560, 599, 600, 601, 760, 761, 800, 1280];
      const checkToolbar = async index => {
        await at(index);
        for (const width of toolbarWidths) {
          await resize(width);
          await evaluate("document.querySelector('.main-area').scrollTop=0");
          const result = await evaluate('(' + measureToolbar.toString() + ')()');
          console.log('工具条', JSON.stringify(result));
          assert.deepEqual([result.width, result.height, result.index, result.checked, result.nameVisible], [width, 900, String(index), false, true]);
          assert.equal(result.player, process.env.QA_TOOLBAR === 'long' ? '长名测试' + 'PlayerABC123'.repeat(8) : 'QA');
          assert.deepEqual(result.labels, ['跳转到第','50 首','只看有问题的曲目','← 上一首', index === 50 ? '新增歌曲 →' : '下一首 →']);
          assert.equal(new Set(result.parts.map(p => p.name)).size, 7);
          assert.deepEqual(toolbarOverlaps(result.parts), []);
          assert.deepEqual(toolbarOverlaps(result.groups), []);
          assert.deepEqual(result.errors, []);
          if (width === 1280) assert.ok(Math.max(...result.groups.map(r => r.top)) < Math.min(...result.groups.map(r => r.bottom)));
          const nav = await evaluate('(' + measureNavigation.toString() + ')()');
          assert.deepEqual(nav.errors, []);
          assert.equal(nav.bottom.length, 2);
          assert.equal(nav.nav.length, 7);
          assert.equal(nav.nav[2].current, 'page');
          await snapshot('toolbar-' + index + '-' + width);
          for (const name of ['number', 'total', 'filter', 'checkbox']) {
            const part = result.parts.findLast(p => p.name === name);
            const x = part.right - 2, y = (part.top + part.bottom) / 2;
            await evaluate(`document.addEventListener('mousedown', e => {
              qa.hit = [e.isTrusted, e.target.matches('input') ? e.target.type : e.target.matches('.compact') ? 'total' : e.target.matches('.checkline') ? 'filter' : e.target.tagName];
            }, {once:true, capture:true}); qa.hit = null`);
            for (const type of ['mousePressed','mouseReleased'])
              await send('Input.dispatchMouseEvent', { type, x, y, button:'left', clickCount:1 });
            const state = await evaluate(`[...qa.hit, document.querySelector('.review-toolbar input[type=checkbox]').checked,
              document.querySelector('.review-toolbar input[type=number]').value]`);
            console.log('命中', JSON.stringify({width,index,name,x,y,state}));
            assert.deepEqual(state, [true, name, name === 'filter', String(index)]);
          }
        }
      };
      const toolbarActions = async () => {
        const prev = '.review-toolbar button:first-of-type', next = '.review-toolbar button:last-of-type';
        const filter = '.review-toolbar input[type=checkbox]';
        const apply = async target => {
          await until("!!document.querySelector('dialog[open] #unsaved-clip-title')");
          assert.equal(await evaluate("document.querySelector('dialog[open] .primary').textContent"), '应用并切换');
          await until("!!document.querySelector('dialog[open] .primary:enabled')");
          await pointer('dialog[open] .primary');
          console.log('确认应用并切换到', target);
          await at(target);
        };
        await checkToolbar(50);
        await resize(480);
        await input(jump, '1');
        await enter();
        await apply(1);
        await checkToolbar(1);
        await resize(480);
        await input(jump, '25');
        await pointer('.page-heading h1');
        await apply(25);
        await checkToolbar(25);
        for (const width of toolbarWidths) {
          await resize(width);
          await pointer(jump);
          const tab = async (selector, backwards = false) => {
            await key('Tab', 9, backwards ? 8 : 0);
            const focus = await evaluate(`(() => {
              const el = document.querySelector('${selector}'), s = getComputedStyle(el);
              return { visible: el === document.activeElement && el.matches(':focus-visible'),
                outline: s.outlineStyle, size: parseFloat(s.outlineWidth), border: s.borderColor };
            })()`);
            console.log('焦点', width, selector, JSON.stringify(focus));
            assert.ok(focus.visible);
            if (selector !== jump) assert.ok(focus.outline !== 'none' && focus.size > 0);
            return focus;
          };
          await tab(filter);
          const border = await evaluate(`getComputedStyle(document.querySelector('${jump}')).borderColor`);
          assert.notEqual((await tab(jump, true)).border, border);
          if (width === 480) await snapshot('focus-number');
          await tab(filter);
          if ([480, 600, 601, 1280].includes(width)) await snapshot('focus-' + width);
          for (const expected of [true, false]) {
            await key(' ', 32);
            assert.equal(await evaluate(`document.querySelector('${filter}').checked`), expected);
          }
          await tab(prev);
          await tab(next);
        }
        await resize(480);
        await pointer(prev);
        await until("!!document.querySelector('dialog[open] #unsaved-clip-title')");
        await pointer('dialog[open] .quiet');
        await until("!document.querySelector('dialog[open]')");
        await at(25);
        await pointer(prev);
        await apply(24);
        await pointer(next);
        await apply(25);
        await input(jump, '50');
        await enter();
        await at(50);
        await pointer(next);
        await until("document.querySelector('.heading-tag').textContent === '第 51 / 51 首' && !!document.querySelector('.save-status.saved')");
        await snapshot('added');
        const saved = await evaluate(`Object.values(qa.disk).map(({state:{project:p}}) => [p.player.name === qa.project.player.name,
          p.songs.length, p.songs[49].song_id, p.songs[50].index, p.play_order.at(-1).song_index])`);
        assert.deepEqual(saved, [[true, 51, 'qa50', 51, 51]]);
        console.log('TC_UI_V111_031 PASS', JSON.stringify(saved));
      };
      const generateDisabled = `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '开始生成').disabled`;
      await click('识别信息'); await at(1);
      if (process.env.QA_NAV_GESTURES) {
        const key = async (name, code, vk) => {
          await send('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code, windowsVirtualKeyCode: vk, ...(name === 'Enter' ? {text:'\r'} : name === ' ' ? {text:' '} : {}) });
          await send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: vk });
        };
        const pointFor = (label) => evaluate(`(() => { const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)}); b.scrollIntoView({block:'center'}); const r=b.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
        const pointer = async (label) => {
          const point = await pointFor(label);
          await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
          await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
          await delay(60);
        };
        const next = '下一首 →', previous = '← 上一首';
        await input(jump, '10'); await enter(); await at(10);
        const scenario = process.env.QA_NAV_GESTURES;
        if (scenario === 'pointer') {
          await input(jump, '11'); await pointer(previous); await at(11);
          await pointer(previous); await at(10);
          for (const [label, index] of [[next,11],[previous,10],[previous,9],[next,10]]) { await pointer(label); await at(index); }
        } else if (scenario === 'keyboard') {
          await evaluate(`window.qa.keys=[]; for(const name of ['keydown','keyup','click']) document.addEventListener(name,e=>window.qa.keys.push({type:e.type,key:e.key,target:e.target.textContent?.trim().slice(0,30),trusted:e.isTrusted}),true);`);
          await input(jump, '10');
          await key('Tab', 'Tab', 9); await key('Tab', 'Tab', 9);
          assert.equal(await evaluate('document.activeElement.textContent.trim()'), previous);
          await key('Enter', 'Enter', 13); console.log('键盘事件：', await evaluate('window.qa.keys')); await at(9);
          await key('Tab', 'Tab', 9);
          assert.equal(await evaluate('document.activeElement.textContent.trim()'), next);
          await key(' ', 'Space', 32); await at(10);
        } else if (scenario === 'cancel') {
          await input(jump, '8');
          const point = await pointFor(previous);
          await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
          await at(8);
          await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y + 100, buttons: 1 });
          await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y + 100, button: 'left', clickCount: 1 });
          await pointer(next); await at(9); await pointer(previous); await at(8);
        } else if (scenario === 'touch-cancel') {
          await evaluate(`window.qa.pointerCancels=0; document.addEventListener('pointercancel',()=>window.qa.pointerCancels++);`);
          await input(jump, '8'); const point = await pointFor(previous);
          await send('Emulation.setTouchEmulationEnabled', { enabled: true });
          await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{...point,id:1}] });
          await send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
          await delay(80);
          assert.equal(await evaluate('window.qa.pointerCancels'), 1, '必须产生真实 pointercancel');
          const moved = await evaluate(`document.querySelector('.heading-tag').textContent === '第 8 / 50 首'`);
          await pointer(next); await at(moved ? 9 : 8);
          await pointer(next); await at(moved ? 10 : 9);
        } else if (scenario === 'limits') {
          await evaluate(`document.querySelector('.review-toolbar input[type=checkbox]').click()`);
          await pointer(previous); await at(8);
          await pointer(next); await at(10);
          await pointer(next); await at(20);
          await pointer(next); await at(20);
          await evaluate(`document.querySelector('.review-toolbar input[type=checkbox]').click()`);
          await input(jump, '50'); await enter(); await at(50);
          await pointer('新增歌曲 →');
          await until(`document.querySelector('.heading-tag')?.textContent === '第 51 / 51 首'`);
          assert.equal(await evaluate(`document.querySelector('${jump}').value`), '51');
        } else if (scenario === 'draft') {
          const value = process.env.QA_NAV_DRAFT === 'empty' ? '' : process.env.QA_NAV_DRAFT;
          const label = process.env.QA_NAV_DIRECTION === 'previous' ? previous : next;
          await input(jump, value); await pointer(label);
          console.log('无有效数字跳转时点击下一首：', JSON.stringify({value, heading:await evaluate(`document.querySelector('.heading-tag').textContent`)}));
          if (process.env.QA_SCREENSHOT) { const shot = await send('Page.captureScreenshot'); await writeFile(process.env.QA_SCREENSHOT, Buffer.from(shot.result.data, 'base64')); }
          assert.equal(await evaluate(`document.querySelector('.heading-tag').textContent`), `第 ${label === next ? 11 : 9} / 50 首`, '无效或当前项未发生跳转时，相邻按钮仍应执行有效导航');
          assert.equal(await evaluate(`document.querySelector('${jump}').value`), label === next ? '11' : '9', '切歌后数字框必须同步当前项');
        } else throw Error(`未知导航专项：${scenario}`);
        assert.equal(await evaluate(`!!document.querySelector('dialog[open]')`), false);
        console.log(`PASS：独立导航专项 ${scenario}`);
        return;
      }
      if (process.env.QA_NAV_CLICK) {
        const target = process.env.QA_NAV_TARGET || '12';
        const label = process.env.QA_NAV_CLICK === 'previous' ? '← 上一首' : '下一首 →';
        await input(jump, target);
        const point = await evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)}); b.scrollIntoView({block:'center'}); const r=b.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
        await delay(100);
        console.log(`失焦并点击${label}：`, await evaluate(`JSON.stringify({heading:document.querySelector('.heading-tag')?.textContent, dialog:document.querySelector('dialog[open]')?.innerText, calls:window.qa.calls.filter(c=>['ConfirmVideoRange','CancelVideoPreparation'].includes(c.name))})`));
        if (process.env.QA_SCREENSHOT) { const shot = await send('Page.captureScreenshot'); await writeFile(process.env.QA_SCREENSHOT, Buffer.from(shot.result.data, 'base64')); }
        assert.equal(await evaluate(`!!document.querySelector('dialog[open]')`), false, '下载中无修改：输入失焦并点击下一首只能切换一次，不能在跳转后再次触发未保存提示');
        assert.equal(await evaluate(`document.querySelector('.heading-tag').textContent`), `第 ${target} / 50 首`);
        // 下一次独立手势仍应导航；同一次数字提交也不能绕过真实修改保护。
        await input(jump, '1'); await enter();
        if (target === '12') { await until(`!!document.querySelector('dialog[open]')`); await click('应用并切换'); }
        await at(1);
        await input('.clip-times label:nth-child(2) input', '0:02');
        const opens = await evaluate('window.qa.dialogOpens');
        await input(jump, target);
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
        await until(`!!document.querySelector('dialog[open]')`);
        assert.equal(await evaluate('window.qa.dialogOpens'), opens + 1);
        assert.equal(await evaluate(`document.querySelector('.heading-tag').textContent`), '第 1 / 50 首');
        await click('继续编辑');
        assert.equal(await evaluate(`document.querySelector('${jump}').value`), '1');
        assert.equal(await evaluate(`document.querySelector('.clip-times label:nth-child(2) input').value`), '0:02');
        console.log('PASS：后续独立导航可用，真实修改只触发一次保护，取消后输入和草稿保留');
        return;
      }
      await input(jump, '1'); await input(jump, '12');
      assert.equal(await evaluate(`document.querySelector('.heading-tag').textContent`), '第 1 / 50 首');
      assert.equal(await evaluate(`!!document.querySelector('dialog[open]')`), false);
      await enter(); await at(12);
      assert.equal(await evaluate(`window.qa.calls.filter((c) => ['ConfirmVideoRange', 'CancelVideoPreparation'].includes(c.name)).length`), 0);
      for (const value of ['', '0', '51', '12']) {
        await input(jump, value); await enter(); await at(12);
        assert.equal(await evaluate(`document.querySelector('${jump}').value`), '12');
        assert.equal(await evaluate(`!!document.querySelector('dialog[open]')`), false);
      }
      await input(jump, '5'); await input(jump, '50');
      assert.equal(await evaluate(`document.querySelector('.heading-tag').textContent`), '第 12 / 50 首');
      const opens = await evaluate('window.qa.dialogOpens');
      await enter(); await until(`!!document.querySelector('dialog[open]')`);
      assert.equal(await evaluate('window.qa.dialogOpens'), opens + 1);
      await click('继续编辑'); await at(12);
      assert.equal(await evaluate(`document.querySelector('${jump}').value`), '12');
      await input(jump, '50'); await evaluate(`document.querySelector('${jump}').blur()`);
      await click('应用并切换'); await at(50);
      assert.equal(await evaluate(`window.qa.calls.filter((c) => c.name === 'ConfirmVideoRange').at(-1).args[0].song_id`), 'qa12');
      await input(jump, '1'); await enter(); await at(1);
      assert.equal(await evaluate(`document.querySelector('.video-empty').textContent`), '下载素材中');
      await input('.clip-times label:nth-child(2) input', '0:02');
      await input('.right-stack > .video-card:nth-child(2) .field input', 'https://www.youtube.com/watch?v=qa-draft');
      await click('下一首 →'); await click('继续编辑'); await at(1);
      await click('下一首 →'); await click('保留草稿并切换'); await at(2);
      await click('生成视频'); await click('选择路径');
      assert.equal(await evaluate(generateDisabled), true, '保留草稿不能绕过生成确认');
      await click('识别信息');
      await input(jump, '1'); await enter(); await at(1);
      assert.equal(await evaluate(`document.querySelector('.right-stack > .video-card:nth-child(2) .field input').value`), 'https://www.youtube.com/watch?v=qa-draft');
      await input('.right-stack > .video-card:nth-child(2) .field input', 'https://www.youtube.com/watch?v=qa1');
      assert.equal(await evaluate(`document.querySelector('.clip-times label:nth-child(2) input').value`), '0:02');
      assert.equal(await evaluate(`window.qa.calls.filter((c) => c.name === 'ConfirmVideoRange' && c.args[0].song_id === 'qa1').length`), 0);
      await evaluate(`Object.assign(window.qa.states[0], { status: 'preview', preview_ready: true, confirmed: false }); window.qa.emit('video:event', window.qa.states[0])`);
      await until(`[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === '应用片段' && !b.disabled)`);
      await click('应用片段');
      await until(`window.qa.calls.some((c) => c.name === 'ConfirmVideoRange' && c.args[0].song_id === 'qa1')`);
      await click('下一首 →'); await at(2);
      await evaluate(`document.querySelector('[aria-label="片段预览进度"]').scrollIntoView({ block: 'center' })`);
      const slider = await evaluate(`(() => { const r = document.querySelector('[aria-label="片段预览进度"]').getBoundingClientRect(); return { x: r.x + r.width * 0.8, y: r.y + r.height / 2 }; })()`);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...slider, button: 'left', clickCount: 1 });
      await evaluate(`const video = document.querySelector('.video-card video'); video.currentTime = 0.1; video.dispatchEvent(new Event('timeupdate'));`);
      assert.ok(await evaluate(`Number(document.querySelector('[aria-label="片段预览进度"]').value) >= 0.6`), '拖动中旧 timeupdate 不得拉回滑条');
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...slider, button: 'left', clickCount: 1 });
      assert.ok(await evaluate(`document.querySelector('.video-card video').currentTime >= 0.6`), '松开后提交用户目标');
      await click('生成视频'); await click('选择路径'); await until(`!(${generateDisabled})`);
      assert.equal(await evaluate(`document.querySelectorAll('.material-row').length`), 0);
      await evaluate(`Object.assign(window.qa.states[0], { status: 'failed', material_ready: false, error: '已应用素材下载失败' }); window.qa.emit('video:event', window.qa.states[0])`);
      await until(`!!document.querySelector('.material-status')`);
      assert.equal(await evaluate(generateDisabled), true);
      assert.match(await evaluate(`document.querySelector('.material-status').textContent`), /已应用素材下载失败/);
      assert.equal(await evaluate(`document.querySelectorAll('.material-row').length`), 0);
      await click('重试');
      assert.equal(await evaluate(`window.qa.calls.filter((c) => c.name === 'RetryVideoPreparation').at(-1).args[0]`), 'qa1');
      assert.equal(await evaluate(generateDisabled), true, '重试排队期间仍禁止生成');
      await click('取消');
      await until(`document.querySelector('.material-status')?.textContent.includes('已取消')`);
      assert.equal(await evaluate(generateDisabled), true, '已应用但取消下载仍禁止生成');
      await click('重试');
      await evaluate(`Object.assign(window.qa.states[0], { status: 'ready', material_ready: true, error: '' }); window.qa.emit('video:event', window.qa.states[0])`);
      await until(`!(${generateDisabled})`);
      assert.equal(await evaluate(`document.querySelectorAll('.material-row').length`), 0);
      for (const width of [1600, 1280, 800, 480]) {
        await evaluate(`for (const state of window.qa.states) { Object.assign(state, { confirmed: false, material_ready: false }); window.qa.emit('video:event', state); }`);
        await resize(width);
        await until("document.querySelectorAll('.material-row').length === 50");
        const result = await evaluate('(' + measureGeneration.toString() + ')()');
        console.log('生成页', width, JSON.stringify(result));
        const { task, log, panel } = result;
        assert.equal(result.overflow, false, '横向溢出 ' + width);
        assert.ok(task.bottom <= log.top && task.left === log.left && task.right === log.right, '任务和日志上下同栏');
        if (width > 1150) {
          assert.ok(panel.left >= Math.max(task.right, log.right) && panel.top === task.top, '素材应独占右栏');
        } else {
          assert.ok(log.bottom <= panel.top && panel.left === task.left && panel.right === task.right, '素材应堆叠在日志下方');
        }
        assert.equal(result.count, 50);
        assert.deepEqual(result.missed, []);
        assert.equal(result.last, 'B50');
        assert.ok(result.travel > 0 && Math.abs(result.travel-result.max) <= 1 && result.lastVisible, '末行不可达');
        await snapshot(width + '-B50');
        await evaluate("document.querySelector('.main-area').scrollTop = document.querySelector('.material-summary').scrollTop = 0");
        await until("document.querySelector('.main-area').scrollTop===0 && document.querySelector('.material-summary').scrollTop===0");
        await snapshot(width);
        await pointer('.material-row:last-child button.text');
        await until("!!document.querySelector('dialog[open] #unsaved-clip-title')");
        if (width === 480 && process.env.QA_TOOLBAR) await snapshot('B50-dialog');
        await click(width === 480 ? '应用并切换' : '继续编辑');
        await at(width === 480 ? 50 : 2);
        if (width === 480) {
          await evaluate("document.querySelector('.main-area').scrollTop=0");
          await snapshot('B50-edit');
          if (process.env.QA_TOOLBAR) await toolbarActions();
        }
        await pointer('.nav-item:nth-child(5)');
        await until("!!document.querySelector('.material-summary')");
      }
      await click('设置');
      await until("document.querySelector('h1').textContent === '设置' && !!document.querySelector('.tool-list')");
      await evaluate("document.querySelector('.main-area').scrollTop=0");
      await snapshot('settings');
      assert.doesNotMatch(await evaluate('document.body.innerText'), /缓存：|素材 .* MB · 渲染/);
      console.log('PASS：12/50 延迟提交、Enter 不重复、失焦提交、取消/空值/越界/当前条目、下载中导航、链接与范围草稿保留、确认回写与生成门禁、已应用失败重试、50条列表四种窗口布局');
      return;
    }
    if (process.env.QA_QUERY_RACE) {
      await until(`typeof window.qa.resolveQuery === 'function'`);
      await evaluate(`Object.assign(window.qa.states[0], { status: 'ready', material_ready: true, progress: 1, error: '' }); window.qa.emit('video:event', window.qa.states[0]); window.qa.resolveQuery()`);
      await click('生成视频');
      await until(`!!document.querySelector('.material-summary')`);
      await click('选择路径');
      console.log(await evaluate(`document.querySelector('.material-summary').innerText`));
      if (process.env.QA_SCREENSHOT) {
        const screenshot = await send('Page.captureScreenshot');
        await writeFile(process.env.QA_SCREENSHOT, Buffer.from(screenshot.result.data, 'base64'));
      }
      assert.equal(await evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '开始生成').disabled`), false, '同 request_id 的完成事件被旧查询的 material_ready=false 覆盖');
      return;
    }
    await click('生成视频');
    await until(`!!document.querySelector('.material-summary')`);
    await click('选择路径');
    assert.equal(await evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '开始生成').disabled`), true);
    await click('重试');
    await until(`!!document.querySelector('progress')`);
    assert.equal(await evaluate(`document.querySelector('progress').hasAttribute('value')`), false);
    await evaluate(`window.qa.emit('video:event', { ...window.qa.states[0], request_id: '101', status: 'failed', error: '过期失败' })`);
    await delay(50);
    assert.equal(await evaluate(`document.querySelector('.material-summary').innerText.includes('过期失败')`), false);
    await click('取消');
    await until(`!![...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '重试')`);
    await click('重试');
    await evaluate(`Object.assign(window.qa.states[0], { status: 'ready', material_ready: true, progress: 1 }); window.qa.emit('video:event', window.qa.states[0])`);
    await until(`![...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '开始生成').disabled`);
    console.log('PASS：failed 重试可达；-1 不定进度；旧事件隔离；取消重试；素材门禁');
    await click('识别信息');
    await until(`!!document.querySelector('.clip-times input')`);
    assert.match(await evaluate(`document.querySelector('.video-owner').innerText`), /QA 发布者/);
    await evaluate(`(() => { const input = document.querySelectorAll('.clip-times input')[1]; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '0:02'); input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await click('下一首 →');
    await until(`!!document.querySelector('dialog[open]')`);
    await click('继续编辑');
    await click('应用片段');
    await until(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '应用片段')?.disabled && window.qa.calls.some((call) => call.name === 'ConfirmVideoRange')`);
    assert.equal(await evaluate(`window.qa.calls.filter((call) => call.name === 'ConfirmVideoRange').at(-1).args[1].duration_ms`), 2000);
    await click('下一首 →');
    await until(`document.querySelector('.song-title')?.textContent.includes('qa2')`);
    assert.equal(await evaluate(`!!document.querySelector('dialog[open]')`), false);
    await click('设置');
    await until(`!!document.querySelector('.cache-actions') || document.body.innerText.includes('清理渲染缓存')`);
    await until(`window.qa.calls.some((call) => call.name === 'ReleasePreview')`);
    await until(`![...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '清理渲染缓存').disabled`);
    await evaluate(`window.qa.previewCount = 1`);
    await until(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '清理渲染缓存').disabled`);
    assert.equal(await evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '清理全部缓存').disabled`), true);
    for (const flag of ['downloading', 'rendering', 'in_use']) {
      await evaluate(`window.qa.previewCount = 0; window.qa.cache = {rendering:false,downloading:false,in_use:false,${flag}:true}`);
      await until(`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='清理渲染缓存').disabled`);
      assert.equal(await evaluate(`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='清理全部缓存').disabled`), true, `${flag} 时禁止清理`);
    }
    await evaluate(`window.qa.cache = {rendering:false,downloading:false,in_use:false}`);
    await until(`![...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='清理渲染缓存').disabled`);
    console.log('PASS：真实组件保存回写、未保存切歌提醒、署名、预览释放和清理互斥');
    await click('生成视频');
    await click('开始生成');
    assert.equal(await evaluate(`window.qa.calls.filter((call) => call.name === 'StartRender').at(-1).args[0].songs[0].clip.duration_ms`), 2000);
    assert.equal(await evaluate(`window.qa.calls.filter((call) => call.name === 'StartRender').at(-1).args[0].songs[0].clip.confirmed_key`), 'new-saved');
    assert.equal(await evaluate(`window.qa.calls.filter((call) => call.name === 'StartRender').at(-1).args[0].songs[0].video.owner_name`), 'QA 发布者');
    await evaluate(`window.qa.emit('job:event', { stage: 'done', status: 'done' })`);
    await until(`document.body.innerText.includes('视频已生成')`);
    assert.match(await evaluate(`document.querySelector('.completed-file').innerText`), /result.mp4/);
    console.log('PASS：生成使用已保存范围，完成页显示产物；桥接替身未产生真实成片');
    const screenshot = await send('Page.captureScreenshot');
    if (process.env.QA_SCREENSHOT) await writeFile(process.env.QA_SCREENSHOT, Buffer.from(screenshot.result.data, 'base64'));
  } finally {
    socket?.close();
    chromium.kill('SIGTERM');
    await once(chromium, 'exit').catch(() => {});
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
