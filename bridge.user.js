// ==UserScript==
// @name         DSH 作业桥
// @namespace    local.dsh
// @version      0.1.4
// @description  agent 与网页之间的读写桥：提取题目、接收答案并填充。脚本本身不含任何答案。
// @match        *://mooc1.chaoxing.com/*
// @match        *://mooc1-1.chaoxing.com/*
// @match        *://mooc2-ans.chaoxing.com/*
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';
  if (window.__dshBridgeLoaded) return;
  window.__dshBridgeLoaded = true;

  const API = 'http://127.0.0.1:8788';
  const PANEL_ID = '__dsh_bridge__';
  const LETTERS = 'ABCDE';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const raw = (el) => (el ? String(el.innerText || el.textContent || '') : '').trim();
  const nrm = (s) => String(s == null ? '' : s)
    .replace(/[\s\u00a0\u3000]+/g, '')
    .replace(/\uff08/g, '(').replace(/\uff09/g, ')')
    .replace(/[\uff0c\u3001\u3002;\uff1b:\uff1a]/g, '');

  /* ---------------- 网络 ---------------- */
  function api(method, p, data) {
    const body = data ? JSON.stringify(data) : null;
    return new Promise((resolve) => {
      if (typeof GM_xmlhttpRequest === 'function') {
        GM_xmlhttpRequest({
          method,
          url: API + p,
          data: body,
          headers: body ? { 'Content-Type': 'application/json' } : {},
          timeout: 4000,
          onload: (r) => { try { resolve(JSON.parse(r.responseText)); } catch (e) { resolve(null); } },
          onerror: () => resolve(null),
          ontimeout: () => resolve(null),
        });
      } else {
        fetch(API + p, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body })
          .then((r) => r.json())
          .then(resolve)
          .catch(() => resolve(null));
      }
    });
  }

  /* ---------------- 选择类 ---------------- */
  function controls() {
    let rs = Array.from(document.querySelectorAll('input[type=radio],input[type=checkbox]'));
    if (!rs.length) rs = Array.from(document.querySelectorAll('[role=radio],[role=checkbox]'));
    return rs.filter((r) => !(r.closest && r.closest('#' + PANEL_ID)));
  }

  function wrapOf(r) {
    return r.closest('label') || r.closest('li') || r.parentElement || r;
  }

  function keyOf(r) {
    if (r.name) return 'name:' + r.name;
    const w = wrapOf(r);
    return r.closest('ul,ol') || (w && w.parentElement) || document.body;
  }

  function groups() {
    const out = [];
    const idx = new Map();
    for (const r of controls()) {
      const k = keyOf(r);
      let i = idx.get(k);
      if (i === undefined) {
        i = out.length;
        idx.set(k, i);
        out.push({ items: [] });
      }
      out[i].items.push(r);
    }
    out.forEach((g) => {
      g.kind = g.items.some((r) => (r.type === 'checkbox' || r.getAttribute('role') === 'checkbox')) ? 'multi' : 'single';
    });
    return out;
  }

  function optText(r) {
    let t = r.getAttribute && r.getAttribute('aria-label');
    if (!t) t = raw(wrapOf(r));
    return String(t).replace(/^\s*[A-E]\s*[.、:：]?\s*/, '').replace(/选择$/, '').trim();
  }

  function stemOf(g) {
    let box = wrapOf(g.items[0]).parentElement;
    for (let k = 0; k < 8 && box && box.parentElement; k++) {
      const t = raw(box);
      const optLen = g.items.reduce((a, r) => a + optText(r).length, 0);
      if (t.length - optLen >= 6) break;
      box = box.parentElement;
    }
    let t = raw(box);
    g.items.forEach((r) => {
      const o = optText(r);
      if (o) t = t.split(o).join('');
    });
    return t.replace(/\s+/g, ' ').trim().slice(0, 400);
  }

  function isOn(r) {
    if (r.tagName === 'INPUT') return !!r.checked;
    return r.getAttribute('aria-checked') === 'true';
  }

  function clickOption(r) {
    try { r.click(); } catch (e) {}
    if (!isOn(r)) { try { wrapOf(r).click(); } catch (e) {} }
    if (!isOn(r)) {
      const w = wrapOf(r);
      ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach((t) => {
        try { w.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window })); } catch (e) {}
      });
    }
    return isOn(r);
  }

  function resolveOption(g, pick) {
    const want = nrm(pick);
    const cands = g.items.map((r) => ({ r, t: nrm(optText(r)) }));
    let hit = cands.filter((c) => want && c.t === want);
    if (hit.length !== 1) hit = cands.filter((c) => want && c.t && (c.t.includes(want) || want.includes(c.t)));
    if (hit.length === 1) return { r: hit[0].r, how: '按文字' };
    const li = LETTERS.indexOf(String(pick).trim().toUpperCase());
    if (li >= 0 && g.items[li]) return { r: g.items[li], how: '按字母' };
    return null;
  }

  /* ---------------- 填空类 ---------------- */
  function textInputs() {
    const sel = 'textarea, input[type=text], input:not([type]), [contenteditable]:not([contenteditable="false"]), [role="textbox"]';
    return Array.from(document.querySelectorAll(sel))
      .filter((el) => !(el.closest && el.closest('#' + PANEL_ID)))
      .filter((el) => el.getClientRects().length > 0 && el.getBoundingClientRect().width > 4);
  }

  // 有些站点的填空框是"先点占位符才变成输入框"，这里把占位符点一遍
  async function revealBlanks() {
    const re = /^第\s*\d+\s*空$/;
    const marks = Array.from(document.querySelectorAll('span,div,p,label,em,i,b,font'))
      .filter((el) => el.children.length === 0 && re.test(raw(el)));
    for (const el of marks) {
      try { el.scrollIntoView({ block: 'center' }); } catch (e) {}
      await sleep(110);
      try { el.click(); } catch (e) {}
    }
    if (marks.length) await sleep(450);
    return marks.length;
  }

  // UEditor（edui）实例通常挂在全局 $EDITORUI 上，可直接 setContent
  function editorOf(host) {
    const box = host && host.querySelector('.edui-editor');
    if (!box || !box.id) return null;
    const api = (typeof window.$EDITORUI !== 'undefined' && window.$EDITORUI[box.id]) || null;
    return { id: box.id, api };
  }

  function setEditor(host, val) {
    const e = editorOf(host);
    if (e && e.api && typeof e.api.setContent === 'function') {
      try {
        e.api.setContent(val);
        const got = typeof e.api.getContent === 'function' ? String(e.api.getContent()) : '';
        return got.indexOf(val) >= 0 ? 'UEditor' : '';
      } catch (err) {}
    }
    const ifr = host && host.querySelector('iframe');
    try {
      const doc = ifr && ifr.contentDocument;
      if (doc && doc.body) {
        doc.body.innerHTML = val;
        doc.body.dispatchEvent(new Event('input', { bubbles: true }));
        return 'iframe';
      }
    } catch (err) {}
    return '';
  }

  // 填空槽位：每个题干容器下的"第N空"占位符 + 隐藏答案字段 + 富文本编辑器
  function blankSlots() {
    const re = /^第\s*\d+\s*空$/;
    const marks = Array.from(document.querySelectorAll('span,div,p,label,em,i,b'))
      .filter((el) => el.children.length === 0 && re.test(raw(el)));
    const seen = new Set();
    const out = [];
    for (const m of marks) {
      const host = m.closest('.questionLi') || m.closest('li') || m.parentElement;
      if (!host || seen.has(host)) continue;
      seen.add(host);
      out.push({
        mark: m,
        box: host,
        hid: host.querySelector('input[type=hidden]'),
        ed: host.querySelector('[contenteditable]:not([contenteditable="false"]), textarea, input[type=text]'),
        edui: editorOf(host),
      });
    }
    return out;
  }

  function stemOfBox(host) {
    const h = host && host.querySelector('h3.mark_name, .mark_name, h3, .type_tit');
    return raw(h || host).replace(/\s+/g, ' ').trim().slice(0, 300);
  }

  function blankStem(el) {
    let box = el.parentElement;
    for (let k = 0; k < 5 && box && box.parentElement; k++) {
      const t = raw(box).replace(/\s+/g, ' ').trim();
      if (t.length > 6 && t.length < 400) return t;
      box = box.parentElement;
    }
    return '';
  }

  function setValue(el, v) {
    if (el.isContentEditable) {
      el.textContent = v;
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
    } else {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const d = Object.getOwnPropertyDescriptor(proto, 'value');
      if (d && d.set) d.set.call(el, v); else el.value = v;
      ['input', 'change'].forEach((t) => el.dispatchEvent(new Event(t, { bubbles: true })));
    }
    const got = el.isContentEditable ? el.textContent : el.value;
    return got === v;
  }

  // 探针：把填空占位符附近的真实标签结构报回去，便于判断该站点用什么控件
  function probeBlanks() {
    const re = /^第\s*\d+\s*空$/;
    const marks = Array.from(document.querySelectorAll('*'))
      .filter((el) => el.children.length === 0 && re.test(raw(el)));
    const out = [];
    const seen = new Set();
    marks.slice(0, 6).forEach((m) => {
      let box = m;
      for (let lvl = 0; lvl < 4 && box; lvl++) {
        box = box.parentElement;
        if (!box) break;
        Array.from(box.children).forEach((c) => {
          if (seen.has(c)) return;
          seen.add(c);
          const r = c.getBoundingClientRect();
          out.push({
            tag: c.tagName,
            cls: String(c.className || '').slice(0, 60),
            ce: c.getAttribute('contenteditable'),
            role: c.getAttribute('role'),
            type: c.getAttribute('type'),
            w: Math.round(r.width),
            h: Math.round(r.height),
            kids: c.children.length,
            txt: raw(c).slice(0, 40),
          });
        });
      }
    });
    const sample = marks.length ? (marks[0].closest('.questionLi') || marks[0].parentElement.parentElement) : null;
    return { items: out.slice(0, 40), sample: sample ? String(sample.outerHTML).slice(0, 2500) : '' };
  }

  /* ---------------- 提取 ---------------- */
  async function collect() {
    const revealed = await revealBlanks();
    const gs = groups();
    const ins = textInputs();
    const slots = blankSlots();
    const questions = gs.map((g, i) => ({
      i: i + 1,
      type: g.kind,
      stem: stemOf(g),
      options: g.items.map((r, j) => ({ letter: LETTERS[j] || '', text: optText(r) })),
    }));
    const nBlank = Math.max(slots.length, ins.length);
    for (let k = 0; k < nBlank; k++) {
      questions.push({
        i: gs.length + k + 1,
        k: k + 1,
        type: 'blank',
        stem: slots[k] ? stemOfBox(slots[k].box) : blankStem(ins[k]),
        hasEditor: !!(slots[k] && (slots[k].ed || (slots[k].edui && slots[k].edui.api))),
        hasHidden: !!(slots[k] && slots[k].hid),
      });
    }
    return { revealed, groups: gs.length, blanks: nBlank, questions };
  }

  /* ---------------- 应用 ---------------- */
  function apply(answers) {
    const gs = groups();
    const ins = textInputs();
    const out = [];
    for (const a of answers) {
      const n = Number(a.i);
      if (a.pick != null) {
        const g = gs[n - 1];
        if (!g) { out.push({ i: n, ok: false, msg: '无第 ' + n + ' 组选项' }); continue; }
        const picks = Array.isArray(a.pick) ? a.pick : [a.pick];
        let ok = true;
        const notes = [];
        for (const p of picks) {
          const hit = resolveOption(g, p);
          if (!hit) { ok = false; notes.push('未找到:' + p); continue; }
          const done = clickOption(hit.r);
          if (!done) ok = false;
          notes.push(hit.how);
        }
        out.push({ i: n, ok, msg: notes.join('/') });
      } else if (a.text != null) {
        const slots = blankSlots();
        const slot = a.k != null ? slots[Number(a.k) - 1] : slots[n - gs.length - 1];
        const fallback = a.k != null ? ins[Number(a.k) - 1] : ins[n - gs.length - 1];
        if (!slot && !fallback) { out.push({ i: n, ok: false, msg: '无对应填空位' }); continue; }
        const val = String(a.text);
        let ok = false;
        const notes = [];
        if (slot) {
          const m = setEditor(slot.box, val);
          if (m) { ok = true; notes.push(m); }
        }
        if (slot && slot.hid) {
          slot.hid.value = val;
          ['input', 'change'].forEach((t) => slot.hid.dispatchEvent(new Event(t, { bubbles: true })));
          if (slot.hid.value === val) { ok = true; notes.push('隐藏字段'); }
        }
        if (!ok && slot && slot.ed) {
          ok = setValue(slot.ed, val);
          notes.push('原生输入框');
        }
        if (!ok && fallback) {
          ok = setValue(fallback, val);
          notes.push('回退输入框');
        }
        out.push({ i: n, ok, msg: ok ? notes.join('+') + '（未被提交验证）' : '写入失败' });
      } else {
        out.push({ i: n, ok: false, msg: '指令缺 pick/text' });
      }
    }
    return out;
  }

  /* ---------------- 界面 ---------------- */
  const old = document.getElementById(PANEL_ID);
  if (old) old.remove();

  const panel = document.createElement('div');
  panel.id = PANEL_ID;
  panel.style.cssText = [
    'position:fixed', 'left:16px', 'top:16px', 'width:360px', 'max-height:70vh',
    'background:#18202c', 'color:#e6e8ee', 'border-radius:10px', 'z-index:2147483646',
    'box-shadow:0 8px 28px rgba(0,0,0,.45)', 'font:13px/1.5 system-ui,"Microsoft YaHei",sans-serif',
    'display:flex', 'flex-direction:column', 'overflow:hidden',
  ].join(';');

  const head = document.createElement('div');
  head.style.cssText = 'padding:9px 12px;background:#243044;font-weight:600;display:flex;justify-content:space-between;align-items:center';
  head.innerHTML = '<span>DSH 作业桥 <span style="opacity:.55;font-weight:400;font-size:11px">v0.1.4</span></span><span style="cursor:pointer;opacity:.7">X</span>';
  head.lastChild.onclick = () => panel.remove();

  const bar = document.createElement('div');
  bar.style.cssText = 'padding:9px 12px;display:flex;gap:8px';

  const out = document.createElement('div');
  out.style.cssText = 'padding:0 12px 10px;overflow:auto;font-size:12px;line-height:1.6;color:#c8cfdd';

  const status = document.createElement('div');
  status.style.cssText = 'padding:0 12px 6px;color:#8b95a8;font-size:12px';
  status.textContent = '未连接';

  function log(s) {
    const line = document.createElement('div');
    line.textContent = '· ' + s;
    out.appendChild(line);
    while (out.childElementCount > 40) out.removeChild(out.firstChild);
    out.scrollTop = out.scrollHeight;
  }

  function mk(label, bg, fn) {
    const b = document.createElement('button');
    b.textContent = label;
    b.style.cssText = 'flex:1;padding:7px 0;border:0;border-radius:6px;cursor:pointer;color:#fff;font-size:12.5px;background:' + bg;
    b.onclick = fn;
    return b;
  }

  let syncing = false;
  let timer = null;
  let lastSeq = 0;

  async function pushQuestions() {
    status.textContent = '正在提取…';
    const r = await collect();
    const payload = {
      url: location.href,
      title: document.title,
      ts: Date.now(),
      revealed: r.revealed,
      groups: r.groups,
      blanks: r.blanks,
      probe: probeBlanks(),
      questions: r.questions,
    };
    const res = await api('POST', '/hw', payload);
    if (res) {
      status.textContent = '已提交 ' + r.groups + ' 组选择 / ' + r.blanks + ' 空';
      log('提取完成：' + r.groups + ' 组选择题、' + r.blanks + ' 个填空框');
    } else {
      status.textContent = '提交失败，本地服务没起来？';
      log('POST /hw 失败 —— 检查 http://127.0.0.1:8788/health');
    }
  }

  async function tick() {
    const cmd = await api('GET', '/cmd');
    if (!cmd) { status.textContent = '服务未连接'; return; }
    if (typeof cmd.seq === 'number' && cmd.seq > lastSeq) {
      lastSeq = cmd.seq;
      const answers = cmd.answers || [];
      log('收到 seq=' + cmd.seq + '，' + answers.length + ' 条');
      const rs = apply(answers);
      const okN = rs.filter((x) => x.ok).length;
      status.textContent = '已应用 ' + okN + '/' + rs.length;
      rs.filter((x) => !x.ok).forEach((x) => log('第' + x.i + '题失败：' + x.msg));
      await api('POST', '/result', { seq: cmd.seq, url: location.href, results: rs });
    }
  }

  bar.appendChild(mk('提取题目', '#3d4a63', pushQuestions));
  const syncBtn = mk('开始同步', '#2f7d4f', () => {
    syncing = !syncing;
    syncBtn.textContent = syncing ? '停止同步' : '开始同步';
    syncBtn.style.background = syncing ? '#8a3b3b' : '#2f7d4f';
    if (syncing) {
      if (timer) clearInterval(timer);
      timer = setInterval(tick, 2000);
      status.textContent = '同步中，等待指令…';
      log('开始轮询 /cmd');
      tick();
    } else {
      if (timer) clearInterval(timer);
      timer = null;
      status.textContent = '已停止';
      log('停止轮询');
    }
  });
  bar.appendChild(syncBtn);

  panel.append(head, bar, status, out);
  document.documentElement.appendChild(panel);

  log('已加载，服务地址 ' + API);
})();
