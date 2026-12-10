// ==UserScript==
// @name         DSH 做题助手
// @namespace    local.dsh
// @version      1.0.3
// @description  面板内直连大模型 API：读取页面题目、把答案填回页面。可选思考强度与模型，显示 token 与花销。不自动提交。
// @match        *://mooc1.chaoxing.com/*
// @match        *://mooc1-1.chaoxing.com/*
// @match        *://mooc2-ans.chaoxing.com/*
// @match        *://*.ulearning.cn/*
// @match        *://ulearning.cn/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      api.deepseek.com
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';
  if (window.__dshAiPanel) return;
  window.__dshAiPanel = true;

  const PANEL_ID = '__dsh_ai_panel__';
  const LETTERS = 'ABCDE';

  const K_BASE = 'dsh_ai_base';
  const K_MODEL = 'dsh_ai_model';
  const K_KEY = 'dsh_ai_key';
  const K_THINK = 'dsh_ai_think';
  const K_SPENT = 'dsh_ai_spent';
  const K_COUNT = 'dsh_ai_count';
  const K_POS = 'dsh_ai_pos';
  const K_MAXTOK = 'dsh_ai_maxtok';
  const K_RATE = 'dsh_v_rate';
  const K_AUTO = 'dsh_v_auto';
  const K_MUTE = 'dsh_v_mute';
  const K_CHAIN = 'dsh_chain';
  const K_PLAYED = 'dsh_chain_played';
  const K_PPT = 'dsh_ppt_gap';
  const K_SKIPDONE = 'dsh_skip_done';
  const K_ADV = 'dsh_advance';
  const K_LASTOPEN = 'dsh_chain_last';

  // 官方价格（元 / 百万 tokens）：[空闲时段, 高峰时段]
  // 高峰＝北京时间周一至周五 9:00-12:00、14:00-18:00，其余为空闲（半价）
  const PRICE = {
    flash: { hit: [0.02, 0.04], miss: [1, 2], out: [4, 8] },
    pro: { hit: [0.15, 0.30], miss: [4.5, 9.0], out: [13.5, 27.0] },
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const raw = (el) => (el ? String(el.innerText || el.textContent || '') : '').trim();
  const nrm = (s) => String(s == null ? '' : s)
    .replace(/[\s\u00a0\u3000]+/g, '')
    .replace(/\uff08/g, '(').replace(/\uff09/g, ')')
    .replace(/[\uff0c\u3001\u3002;\uff1b:\uff1a]/g, '');

  const pageWin = () => {
    try { return typeof unsafeWindow !== 'undefined' ? unsafeWindow : window; } catch (e) { return window; }
  };

  /* ================= 读页面 ================= */
  function controls() {
    let rs = Array.from(document.querySelectorAll('input[type=radio],input[type=checkbox]'));
    if (!rs.length) rs = Array.from(document.querySelectorAll('[role=radio],[role=checkbox]'));
    return rs.filter((r) => !(r.closest && r.closest('#' + PANEL_ID)));
  }
  const wrapOf = (r) => r.closest('label') || r.closest('li') || r.parentElement || r;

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
      if (i === undefined) { i = out.length; idx.set(k, i); out.push({ items: [] }); }
      out[i].items.push(r);
    }
    out.forEach((g) => {
      g.kind = g.items.some((r) => r.type === 'checkbox' || r.getAttribute('role') === 'checkbox') ? 'multi' : 'single';
    });
    return out;
  }

  // 公式/图片里的文字（很多站把公式渲染成 math 或 img，innerText 取不到）
  function richText(host) {
    if (!host) return '';
    const parts = [];
    try {
      host.querySelectorAll('math').forEach((m) => {
        const t = (m.textContent || '').replace(/\s+/g, '');
        if (t) parts.push(t);
      });
      host.querySelectorAll('img').forEach((im) => {
        const a = im.getAttribute('alt') || im.getAttribute('title') || '';
        if (a && a.length <= 60) parts.push(a);
      });
    } catch (e) {}
    return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  }

  function optText(r) {
    const w = wrapOf(r);
    let t = r.getAttribute && r.getAttribute('aria-label');
    if (!t) t = raw(w);
    t = String(t).replace(/^\s*[A-E]\s*[.、:：]?\s*/, '').replace(/选择$/, '').trim();
    if (!t) t = richText(w) || '';
    return t;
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
    const extra = richText(box);
    if (extra && t.indexOf(extra) < 0) t += ' 〔公式/图〕' + extra;
    return t.replace(/\s+/g, ' ').trim().slice(0, 400);
  }

  /* ================= 写页面 ================= */
  function isOn(r) {
    if (r.tagName === 'INPUT') return !!r.checked;
    return r.getAttribute('aria-checked') === 'true';
  }

  function clickOption(r) {
    // 关键保护：已经选中的选项不要再点。
    // 部分站点（含超星）点第二下会取消选择，会把用户已填的答案点掉。
    if (isOn(r)) return true;
    try { r.click(); } catch (e) {}
    if (isOn(r)) return true;
    try { wrapOf(r).click(); } catch (e) {}
    if (isOn(r)) return true;
    try {
      const w = wrapOf(r);
      ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach((t) => {
        try { w.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window })); } catch (e) {}
      });
    } catch (e) {}
    if (isOn(r)) return true;
    // 最后补一次：应对"点一下切换"的控件，避免停在被取消的状态
    try { r.click(); } catch (e) {}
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

  function editorOf(host) {
    const box = host && host.querySelector('.edui-editor');
    if (!box || !box.id) return null;
    const w = pageWin();
    const api = (w.$EDITORUI && w.$EDITORUI[box.id]) || null;
    return { id: box.id, api };
  }

  function setEditor(host, val) {
    const e = editorOf(host);
    if (e && e.api && typeof e.api.setContent === 'function') {
      try {
        e.api.setContent(val);
        const got = typeof e.api.getContent === 'function' ? String(e.api.getContent()) : '';
        if (got.indexOf(val) >= 0) return 'UEditor';
      } catch (err) {}
    }
    const ifr = host && host.querySelector('iframe');
    try {
      const doc = ifr && ifr.contentDocument;
      if (doc && doc.body) {
        doc.body.innerHTML = val;
        doc.body.dispatchEvent(new Event('input', { bubbles: true }));
        return '编辑器iframe';
      }
    } catch (err) {}
    return '';
  }

  const EDITOR_SEL = '.edui-editor, [contenteditable]:not([contenteditable="false"]), textarea, input[type=text]';

  function blankSlots() {
    const re = /^第\s*\d+\s*空$/;
    const marks = Array.from(document.querySelectorAll('span,div,p,label,em,i,b'))
      .filter((el) => el.children.length === 0 && re.test(raw(el)));
    const seen = new Set();
    const out = [];
    const push = (host) => {
      if (!host || seen.has(host)) return;
      seen.add(host);
      out.push({
        box: host,
        hid: host.querySelector('input[type=hidden]'),
        ed: host.querySelector('[contenteditable]:not([contenteditable="false"]), textarea, input[type=text]'),
        edui: editorOf(host),
      });
    };

    for (const m of marks) {
      push(m.closest('.questionLi') || m.closest('li') || m.parentElement);
    }

    // 没有"第N空"标记、但答题区是富文本编辑器的，本质仍是填空题
    Array.from(document.querySelectorAll('.questionLi, .mark_item, .TiMu')).forEach((b) => {
      if (seen.has(b)) return;
      if (b.querySelector('input[type=radio], input[type=checkbox]')) return;
      if (b.querySelector('input[type=file]') && !b.querySelector(EDITOR_SEL)) return;
      if (b.querySelector(EDITOR_SEL)) push(b);
    });

    return out;
  }

  function textInputs() {
    const sel = 'textarea, input[type=text], input:not([type]), [contenteditable]:not([contenteditable="false"]), [role="textbox"]';
    return Array.from(document.querySelectorAll(sel))
      .filter((el) => !(el.closest && el.closest('#' + PANEL_ID)))
      .filter((el) => el.getClientRects().length > 0 && el.getBoundingClientRect().width > 4);
  }

  async function revealBlanks() {
    const re = /^第\s*\d+\s*空$/;
    const marks = Array.from(document.querySelectorAll('span,div,p,label,em,i,b'))
      .filter((el) => el.children.length === 0 && re.test(raw(el)));
    for (const el of marks) {
      try { el.scrollIntoView({ block: 'center' }); } catch (e) {}
      await sleep(80);
    }
    if (marks.length) await sleep(300);
    return marks.length;
  }

  function stemOfBox(host) {
    const h = host && host.querySelector('h3.mark_name, .mark_name, h3');
    let t = raw(h || host).replace(/\s+/g, ' ').trim();
    const extra = richText(h || host);
    if (extra && t.indexOf(extra) < 0) t += ' 〔公式/图〕' + extra;
    return t.slice(0, 300);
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
    return (el.isContentEditable ? el.textContent : el.value) === v;
  }

  /* ================= 提取 / 应用 ================= */
  const MAX_IMAGES = 600;            // 官方单请求上限
  const MAX_IMAGE_BYTES = 24 * 1024 * 1024;   // 请求体 48MiB，留一半余量

  // 只排除明显的界面图标；不做尺寸猜测，老师常把符号截成很小的图
  function imgUsable(im) {
    const src = im.currentSrc || im.src || '';
    if (!src || src.indexOf('data:image/svg') === 0) return false;
    const cls = String(im.className || '') + ' ' + String(im.id || '') + ' ' + String(im.getAttribute('alt') || '');
    if (/icon|logo|avatar|emoji|badge|sprite/i.test(cls)) return false;
    const r = im.getBoundingClientRect();
    if (r.width < 16 || r.height < 12) return false;   // 只挡真正的装饰点
    return true;
  }

  // 把容器渲染成文本，遇到图片就换成〔图N〕，顺序与原页面一致
  function serializeWithImages(host, reg, skip) {
    const parts = [];
    let budget = 900;
    const walk = (node) => {
      if (!node || budget <= 0) return;
      if (node.nodeType === 3) {
        const t = node.nodeValue || '';
        if (t.trim()) {
          parts.push(t.replace(/\s+/g, ' '));
          budget -= t.length;
        }
        return;
      }
      if (node.nodeType !== 1) return;
      if (skip && skip.has(node)) return;
      const tag = node.tagName;
      if (tag === 'IMG') {
        const n = reg.take(node);
        if (n) { parts.push('〔图' + n + '〕'); budget -= 6; }
        return;
      }
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'svg' || tag === 'SVG') return;
      if (tag === 'BR') { parts.push(' '); return; }
      for (let i = 0; i < node.childNodes.length; i++) walk(node.childNodes[i]);
    };
    walk(host);
    return parts.join('').replace(/\s+/g, ' ').trim().slice(0, 600);
  }

  async function collect() {
    await revealBlanks();
    const gs = groups();
    const slots = blankSlots();
    const boxes = Array.from(document.querySelectorAll('.questionLi, .mark_item, .TiMu'));

    const reg = {
      list: [],
      seen: new Map(),
      take(im) {
        if (this.seen.has(im)) return this.seen.get(im);
        if (this.list.length >= MAX_IMAGES) return 0;
        if (!imgUsable(im)) return 0;
        const idx = this.list.length + 1;
        this.list.push({ src: im.currentSrc || im.src });
        this.seen.set(im, idx);
        return idx;
      },
    };

    const boxOf = (el) => {
      for (let i = 0; i < boxes.length; i++) {
        if (boxes[i].contains(el)) return boxes[i];
      }
      // 未知站点兜底：往上找第一个文字量像"一道题"的祖先
      let box = el;
      for (let k = 0; k < 10 && box && box.parentElement; k++) {
        box = box.parentElement;
        const t = (box.innerText || '').trim();
        if (t.length >= 12) return box;
      }
      return (el.closest && el.closest('.questionLi')) || (el.parentElement && el.parentElement.parentElement);
    };

    const questions = [];
    const usedBoxes = new Set();

    gs.forEach((g, i) => {
      const host = boxOf(g.items[0]);
      if (host) usedBoxes.add(host);
      const optList = wrapOf(g.items[0]).parentElement;
      const skip = host && optList && host !== optList && host.contains(optList) ? new Set([optList]) : null;
      const before = reg.list.length;
      const stem = host ? serializeWithImages(host, reg, skip) : stemOf(g);
      const options = g.items.map((r, j) => ({
        letter: LETTERS[j] || '',
        text: serializeWithImages(wrapOf(r), reg).replace(/^[A-E]\s*[.、:：]?\s*/, '').trim(),
      }));
      const imgs = [];
      for (let k = before + 1; k <= reg.list.length; k++) imgs.push(k);
      questions.push({ i: i + 1, type: g.kind, stem, options, imgs });
    });

    slots.forEach((s2, k) => {
      if (s2.box) usedBoxes.add(s2.box);
      const before = reg.list.length;
      const stem = s2.box ? serializeWithImages(s2.box, reg, null) : '';
      const imgs = [];
      for (let k2 = before + 1; k2 <= reg.list.length; k2++) imgs.push(k2);
      questions.push({ i: gs.length + k + 1, k: k + 1, type: 'blank', stem, imgs });
    });

    // 上传类题目：既没有选项也没有填空，以前会整个漏掉
    boxes.forEach((b) => {
      if (usedBoxes.has(b)) return;
      if (!b.querySelector('input[type=file]')) return;
      if (b.querySelector(EDITOR_SEL)) return;
      const before = reg.list.length;
      const stem = serializeWithImages(b, reg, null);
      const imgs = [];
      for (let k = before + 1; k <= reg.list.length; k++) imgs.push(k);
      questions.push({ i: questions.length + 1, type: 'file', stem, imgs });
    });

    return { groups: gs.length, blanks: slots.length, questions, images: reg.list };
  }
  // 用油猴的特权请求抓图，绕过跨域；再缩放到小尺寸，省 token
  function fetchImageDataUrl(src) {
    return new Promise((resolve) => {
      try {
        GM_xmlhttpRequest({
          method: 'GET',
          url: src,
          responseType: 'arraybuffer',
          timeout: 20000,
          onload: (r) => {
            if (r.status < 200 || r.status >= 300 || !r.response) { resolve(null); return; }
            try {
              const blob = new Blob([r.response]);
              const fr = new FileReader();
              fr.onload = () => resolve(String(fr.result));
              fr.onerror = () => resolve(null);
              fr.readAsDataURL(blob);
            } catch (e) { resolve(null); }
          },
          onerror: () => resolve(null),
          ontimeout: () => resolve(null),
        });
      } catch (e) { resolve(null); }
    });
  }

  function shrinkImage(dataUrl, maxSide) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
          const w = Math.max(1, Math.round(img.width * scale));
          const h = Math.max(1, Math.round(img.height * scale));
          const cv = document.createElement('canvas');
          cv.width = w;
          cv.height = h;
          cv.getContext('2d').drawImage(img, 0, 0, w, h);
          resolve(cv.toDataURL('image/jpeg', 0.8));
        } catch (e) { resolve(dataUrl); }
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  }

  async function buildUserContent(head, images, onProgress) {
    if (!images.length) return head;
    const parts = [{ type: 'text', text: head + '\n\n下面按编号附上题目里的图片，题目对象的 imgs 字段就是这些编号。' }];
    let bytes = 0;
    for (let k = 0; k < images.length; k++) {
      if (onProgress) onProgress(k + 1, images.length);
      const raw = await fetchImageDataUrl(images[k].src);
      if (!raw) {
        parts.push({ type: 'text', text: '【图片' + (k + 1) + '：取不到】' });
        continue;
      }
      const small = await shrinkImage(raw, 900);
      if (!small) {
        parts.push({ type: 'text', text: '【图片' + (k + 1) + '：转换失败】' });
        continue;
      }
      if (bytes + small.length > MAX_IMAGE_BYTES) {
        parts.push({ type: 'text', text: '【图片' + (k + 1) + '：超出单次请求体积上限，未发送】' });
        continue;
      }
      bytes += small.length;
      parts.push({ type: 'text', text: '【图片' + (k + 1) + '】' });
      parts.push({ type: 'image_url', image_url: { url: small } });
    }
    return parts;
  }


  function apply(answers) {
    const gs = groups();
    const slots = blankSlots();
    const out = [];
    for (const a of answers) {
      const n = Number(a.i);
      if (!Number.isFinite(n)) { out.push({ i: a.i, ok: false, msg: '题号非法' }); continue; }
      if (a.pick != null) {
        const g = gs[n - 1];
        if (!g) { out.push({ i: n, ok: false, msg: '无第 ' + n + ' 组选项' }); continue; }
        const picks = Array.isArray(a.pick) ? a.pick : [a.pick];
        let ok = true;
        const notes = [];
        for (const p of picks) {
          const hit = resolveOption(g, p);
          if (!hit) { ok = false; notes.push('未找到:' + p); continue; }
          // 已经是这个答案就跳过，避免"点第二下取消选择"把用户已填的点掉
          if (isOn(hit.r)) { notes.push('已是该项'); continue; }
          const prev = g.items.find((x) => isOn(x)) || null;
          const done = clickOption(hit.r);
          if (done) {
            notes.push(hit.how);
            continue;
          }
          ok = false;
          // 点击没生效，且整组变成了"都没选"：把原答案点回去，别把用户答案清空
          if (prev && !g.items.some((x) => isOn(x)) && clickOption(prev)) {
            notes.push('点击未生效，已恢复原答案');
          } else {
            notes.push('点击未生效');
          }
        }
        out.push({ i: n, ok, msg: notes.join('/') });
      } else if (a.text != null) {
        const k = a.k != null ? Number(a.k) : n - gs.length;
        const slot = slots[k - 1];
        if (!slot) { out.push({ i: n, ok: false, msg: '无第 ' + k + ' 个空位' }); continue; }
        const val = String(a.text);
        let done = setEditor(slot.box, val);
        if (!done && slot.hid) {
          slot.hid.value = val;
          ['input', 'change'].forEach((t) => slot.hid.dispatchEvent(new Event(t, { bubbles: true })));
          if (slot.hid.value === val) done = '隐藏字段';
        }
        if (!done && slot.ed) { if (setValue(slot.ed, val)) done = '原生输入框'; }
        out.push({ i: n, ok: !!done, msg: done || '写入失败' });
      } else {
        out.push({ i: n, ok: false, msg: '缺 pick/text' });
      }
    }
    return out;
  }

  /* ================= 计价 ================= */
  const pad = (n) => (n < 10 ? '0' + n : '' + n);

  function isPeak(d) {
    const day = d.getDay();
    if (day === 0 || day === 6) return false;
    const h = d.getHours() + d.getMinutes() / 60;
    return (h >= 9 && h < 12) || (h >= 14 && h < 18);
  }

  function priceOf(model) {
    return /pro/i.test(model) ? PRICE.pro : PRICE.flash;
  }

  function costOf(model, usage, when) {
    const p = priceOf(model);
    const idx = isPeak(when) ? 1 : 0;
    const hit = Number(usage.prompt_cache_hit_tokens || 0);
    const miss = Number(usage.prompt_cache_miss_tokens != null ? usage.prompt_cache_miss_tokens : (usage.prompt_tokens || 0) - hit) || 0;
    const out = Number(usage.completion_tokens || 0);
    const c = (hit * p.hit[idx] + Math.max(0, miss) * p.miss[idx] + out * p.out[idx]) / 1e6;
    return { cost: c, hit, miss, out, peak: idx === 1 };
  }

  const yuan = (v) => (v < 0.01 ? '¥' + v.toFixed(4) : '¥' + v.toFixed(3));
  const num = (v) => String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

  /* ================= 配置与接口 ================= */
  const cfg = () => ({
    base: (GM_getValue(K_BASE, 'https://api.deepseek.com') || '').replace(/\/+$/, ''),
    model: GM_getValue(K_MODEL, 'deepseek-flash') || 'deepseek-flash',
    key: GM_getValue(K_KEY, '') || '',
    think: GM_getValue(K_THINK, 'high') || 'high',
    maxtok: Number(GM_getValue(K_MAXTOK, 64000)) || 64000,
  });

  const SYSTEM = [
    '你是大学生作业助手。用户会把页面解析结果交给你：',
    '{ "questions": [...], "brief": "作业要求文字", "hasEditor": true/false }',
    '',
    '你要先判断这是哪种任务，再直接做掉。只输出一个 JSON 对象：',
    '{"reply":"给用户看的简短说明","type":"answers|essay|none","answers":[...],"essay":"正文"}',
    '',
    '判断规则：',
    '1. questions 非空 → type=answers，逐题作答：',
    '   - 选择题用 pick，值是 A/B/C/D 字母，必须在 options 的 letter 范围内；',
    '   - 填空题用 text；k 是第几空（从 1 开始）；',
    '   - 题号 i 必须与输入一致，不要重编号。',
    '2. questions 为空且 brief 非空且 hasEditor 为 true → type=essay，按 brief 写正文：',
    '   - essay 是可直接粘贴的纯文本，不要 Markdown 标记（#、*、- 都不要）；',
    '   - 第一行自拟一个具体题目；',
    '   - 论据真实可查，拿不准的数字不要编，改成定性表述；',
    '   - 篇幅按 brief 要求，不要套话注水。',
    '3. questions 为空且 brief 为空 → type=none，在 reply 里说明页面上看到了什么、缺什么。',
    '',
    '其他规则：',
    '- 题干的〔图N〕是题目配图编号，图片按编号附在消息末尾；看不清或不确定的题，必须在 reply 里点名说明，不要硬猜。',
    '- type 为 file 的题需要上传文件，脚本无法代替；若题目其实能文字作答就照常给答案，否则在 reply 里说明并留空。',
    '- 不要输出 JSON 以外的任何内容。',
  ].join('\n');

  let curReq = null;
  let aiAborted = false;
  function abortAI() {
    aiAborted = true;
    try { if (curReq && curReq.abort) curReq.abort(); } catch (e) {}
    curReq = null;
  }

  function callModel(userContent, onDelta, sysPrompt) {
    const c = cfg();
    if (!c.key) return Promise.reject(new Error('还没填 API key'));
    const body = {
      model: c.model,
      max_tokens: c.maxtok,
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        { role: 'system', content: sysPrompt || SYSTEM },
        { role: 'user', content: userContent },
      ],
    };
    if (c.think === 'off') {
      body.thinking = { type: 'disabled' };
      body.temperature = 0.1;
    } else {
      body.thinking = { type: 'enabled' };
      body.reasoning_effort = c.think;
    }

    const started = Date.now();
    let acc = '';
    let pend = '';
    let content = '';
    let reasoning = '';
    let usage = {};
    let finishReason = '';

    const eat = (chunk) => {
      pend += chunk;
      let nl;
      while ((nl = pend.indexOf('\n')) >= 0) {
        const line = pend.slice(0, nl).replace(/\r$/, '');
        pend = pend.slice(nl + 1);
        if (line.indexOf('data:') !== 0) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let j;
        try { j = JSON.parse(data); } catch (e) { continue; }
        if (j.usage) usage = j.usage;
        const ch = j.choices && j.choices[0];
        if (!ch) continue;
        if (ch.finish_reason) finishReason = ch.finish_reason;
        const d = ch.delta || ch.message || {};
        if (d.reasoning_content) {
          reasoning += d.reasoning_content;
          if (onDelta) onDelta({ reasoning: d.reasoning_content });
        }
        if (d.content) {
          content += d.content;
          if (onDelta) onDelta({ content: d.content, contentAll: content });
        }
      }
    };

    // 兼容两种进度回调：给累积全文，或只给新增片段
    const feed = (txt) => {
      if (typeof txt !== 'string' || !txt) return;
      if (txt.length >= acc.length && txt.slice(0, acc.length) === acc) {
        eat(txt.slice(acc.length));
        acc = txt;
      } else {
        eat(txt);
        acc += txt;
      }
    };

    const pack = () => ({ content, reasoning, usage, finishReason, ms: Date.now() - started, model: c.model });

    return new Promise((resolve, reject) => {
      curReq = GM_xmlhttpRequest({
        method: 'POST',
        url: c.base + '/chat/completions',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + c.key,
          Accept: 'text/event-stream',
        },
        data: JSON.stringify(body),
        timeout: 300000,
        onprogress: (r) => { if (r && r.responseText) feed(r.responseText); },
        onload: (r) => {
          if (r.status < 200 || r.status >= 300) {
            reject(new Error('HTTP ' + r.status + ' ' + String(r.responseText || '').slice(0, 240)));
            return;
          }
          feed(r.responseText);
          const out = pack();
          if (!out.content && !out.reasoning) {
            try {
              const j = JSON.parse(r.responseText);
              const m = (j.choices && j.choices[0] && j.choices[0].message) || {};
              resolve({ content: m.content || '', reasoning: m.reasoning_content || '', usage: j.usage || {}, finishReason: (j.choices && j.choices[0] && j.choices[0].finish_reason) || '', ms: Date.now() - started, model: j.model || c.model });
            } catch (e) {
              reject(new Error('返回内容为空'));
            }
            return;
          }
          resolve(out);
        },
        onerror: () => { curReq = null; reject(new Error('网络错误（地址或 key 是否正确）')); },
        ontimeout: () => reject(new Error('请求超时')),
      });
    });
  }

  function parseModel(text) {
    let s = String(text || '').trim();
    s = s.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    const a = s.indexOf('{');
    const b = s.lastIndexOf('}');
    if (a >= 0 && b > a) s = s.slice(a, b + 1);
    return JSON.parse(s);
  }

  const IS_TOP = (() => { try { return window.top === window.self; } catch (e) { return false; } })();

  function mount() {
    if (!IS_TOP) {
      // 子框架不画面板（否则重复），只负责让本框架里的视频自动播放
      setInterval(() => {
        try {
          if (!GM_getValue(K_CHAIN, false)) return;
          const v = document.querySelector('video');
          if (v && v.paused && v.currentTime <= 0.5) {
            const pr = v.play();
            if (pr && pr.catch) pr.catch(() => { try { v.muted = true; v.play().catch(() => {}); } catch (e) {} });
          }
          const adv = Number(GM_getValue(K_ADV, 0)) || 0;
          if (adv && adv !== window.__dshLastAdv) {
            window.__dshLastAdv = adv;
            const cands = Array.from(document.querySelectorAll('a,button,div,span,li'));
            for (let i = 0; i < cands.length; i++) {
              const el = cands[i];
              if (el.children.length > 2) continue;
              const tx = String(el.textContent || '').trim();
              if (!tx || tx.length > 10) continue;
              if (!/^(继续|下一页|下一张)$/.test(normBtn(tx))) continue;
              const rr = el.getBoundingClientRect();
              if (rr.width > 0 && rr.height > 0) { el.click(); break; }
            }
          }
        } catch (e) {}
      }, 1500);
      return;
    }

  /* ================= 界面 ================= */
  const old = document.getElementById(PANEL_ID);
  if (old) old.remove();

  const panel = document.createElement('div');
  panel.id = PANEL_ID;
  panel.style.cssText = [
    'position:fixed', 'left:16px', 'top:16px', 'width:392px', 'max-height:80vh',
    'background:#1b2230', 'color:#e6e8ee', 'border-radius:10px', 'z-index:2147483647',
    'box-shadow:0 8px 28px rgba(0,0,0,.45)', 'font:13px/1.5 system-ui,"Microsoft YaHei",sans-serif',
    'display:flex', 'flex-direction:column', 'overflow:hidden',
  ].join(';');

  const head = document.createElement('div');
  head.style.cssText = 'padding:9px 12px;background:#26324a;font-weight:600;display:flex;justify-content:space-between;align-items:center;cursor:move;user-select:none;touch-action:none';
  head.innerHTML = '<span style="flex:0 0 auto">DSH 做题助手 <span style="opacity:.5;font-weight:400;font-size:11px">v1.0.3</span></span>'
    + '<span id="dsh-tick" style="flex:1 1 auto;margin:0 10px;font-weight:400;font-size:11px;color:#8fa3c8;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;display:none"></span>'
    + '<span style="display:flex;gap:4px;align-items:center;margin-left:auto;flex:0 0 auto">'
    + '<span id="dsh-cfg" class="dsh-ctl" title="设置">设置</span>'
    + '<span id="dsh-min" class="dsh-ctl" title="折叠">▾</span>'
    + '<span id="dsh-x" class="dsh-ctl" title="关闭">✕</span></span>';
  head.querySelectorAll('.dsh-ctl').forEach((b) => {
    b.style.cssText = 'padding:1px 8px;border-radius:5px;cursor:pointer;opacity:.8;font-weight:400;font-size:13px;line-height:20px';
    b.onmouseenter = () => { b.style.background = 'rgba(255,255,255,.13)'; b.style.opacity = '1'; };
    b.onmouseleave = () => { b.style.background = 'transparent'; b.style.opacity = '.8'; };
  });

  // 头部单行进度：折叠时也能看到"正在动"，避免看起来卡死
  const tickEl = head.querySelector('#dsh-tick');
  let tickOn = false;
  let tickTimer = null;
  let tickLabel = '';
  let tickTail = '';
  let tickAt = 0;
  let tickPhase = false;

  function paintTick() {
    if (!tickOn) return;
    tickPhase = !tickPhase;
    const sec = Math.floor((Date.now() - tickAt) / 1000);
    tickEl.textContent = tickLabel + ' ' + sec + 's' + (tickTail ? ' · ' + tickTail : '') + (tickPhase ? '▍' : ' ');
  }

  function tickStart() {
    tickOn = true;
    tickLabel = '请求中';
    tickTail = '';
    tickAt = Date.now();
    tickEl.style.display = 'block';
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = setInterval(paintTick, 400);
    paintTick();
  }

  function tickSet(label, tail) {
    tickLabel = label;
    if (tail != null) tickTail = String(tail).replace(/\s+/g, ' ').slice(-30);
    paintTick();
  }

  function tickStop() {
    tickOn = false;
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    tickEl.style.display = 'none';
    tickEl.textContent = '';
  }

  const cfgBox = document.createElement('div');
  cfgBox.style.cssText = 'display:none;padding:10px 12px;background:#141a26;border-bottom:1px solid #2b3648';

  const fieldLabel = (t) => {
    const d = document.createElement('div');
    d.textContent = t;
    d.style.cssText = 'font-size:11px;color:#7f8ba0;margin:6px 0 2px';
    return d;
  };

  const mkInput = (ph, val, pw) => {
    const i = document.createElement('input');
    i.type = pw ? 'password' : 'text';
    i.placeholder = ph;
    i.value = val;
    i.style.cssText = 'width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid #33415a;border-radius:5px;background:#0f131b;color:#e6e8ee;font-size:12px';
    return i;
  };

  const inBase = mkInput('API 地址', cfg().base, false);
  const inKey = mkInput('API key（只存在本机浏览器）', cfg().key, true);

  const MODELS = ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-chat'];
  const selModel = document.createElement('select');
  selModel.style.cssText = 'width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid #33415a;border-radius:5px;background:#0f131b;color:#e6e8ee;font-size:12px';
  const modelList = MODELS.indexOf(cfg().model) < 0 ? MODELS.concat([cfg().model]) : MODELS;
  modelList.forEach((m) => {
    const o = document.createElement('option');
    o.value = m;
    o.textContent = m;
    if (cfg().model === m) o.selected = true;
    selModel.appendChild(o);
  });

  const selThink = document.createElement('select');
  selThink.style.cssText = 'width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid #33415a;border-radius:5px;background:#0f131b;color:#e6e8ee;font-size:12px';
  ['off', 'low', 'high', 'max'].forEach((v) => {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = v;
    if (cfg().think === v) o.selected = true;
    selThink.appendChild(o);
  });

  const inMax = mkInput('输出上限 max_tokens（默认 64000）', String(cfg().maxtok), false);
  const inPpt = mkInput('PPT 翻页间隔（秒，默认 2）', String(Number(GM_getValue(K_PPT, 2)) || 2), false);
  inPpt.inputMode = 'numeric';
  inMax.inputMode = 'numeric';

  const saveBtn = document.createElement('button');
  saveBtn.textContent = '保存';
  saveBtn.style.cssText = 'width:100%;margin-top:10px;padding:6px 0;border:0;border-radius:5px;background:#3b6ea5;color:#fff;cursor:pointer;font-size:12.5px';

  const hint = document.createElement('div');
  hint.style.cssText = 'font-size:11px;color:#6b7690;margin-top:6px;line-height:1.5';
  hint.textContent = 'off 不思考（最快最便宜），low / high / max 依次更强更贵。';

  const diagBtn = document.createElement('button');
  diagBtn.textContent = '诊断页面结构';
  diagBtn.style.cssText = 'width:100%;margin-top:6px;padding:5px 0;border:1px solid #3a4a66;border-radius:5px;background:transparent;color:#8b95a8;cursor:pointer;font-size:12px';
  diagBtn.onclick = () => {
    const n = (sel) => document.querySelectorAll(sel).length;
    sys('诊断：radio=' + n('input[type=radio]') + ' · checkbox=' + n('input[type=checkbox]')
      + ' · textarea=' + n('textarea') + ' · text-input=' + n('input[type=text]')
      + ' · contenteditable=' + n('[contenteditable]') + ' · ueditor=' + n('.edui-editor')
      + ' · video=' + n('video') + ' · iframe=' + n('iframe'), '#9fb4d8');
    const texts = Array.from(document.querySelectorAll('a,button'))
      .map((b) => String(b.textContent || '').trim())
      .filter((t) => t && t.length <= 8);
    sys('按钮：' + Array.from(new Set(texts)).slice(0, 24).join(' / '), '#9fb4d8');
  };

  const skipWrap = document.createElement('label');
  skipWrap.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:12px;color:#c8d3e4;margin-top:8px;cursor:pointer';
  const inSkip = document.createElement('input');
  inSkip.type = 'checkbox';
  inSkip.checked = GM_getValue(K_SKIPDONE, true) !== false;
  skipWrap.append(inSkip, document.createTextNode('连播跳过已完成的专题（进度 100%）'));

  cfgBox.append(fieldLabel('API 地址'), inBase, fieldLabel('模型'), selModel,
    fieldLabel('思考强度'), selThink, fieldLabel('输出上限 max_tokens'), inMax,
    fieldLabel('PPT 翻页间隔（秒）'), inPpt, skipWrap,
    fieldLabel('API key'), inKey, saveBtn, diagBtn, hint);

  const row = document.createElement('div');
  row.style.cssText = 'padding:10px 12px;display:flex;gap:8px';
  const ask = document.createElement('input');
  ask.type = 'text';
  ask.placeholder = '让 AI 做什么…（回车发送）';
  ask.style.cssText = 'flex:1;padding:7px 9px;border:1px solid #33415a;border-radius:6px;background:#0f131b;color:#e6e8ee;font-size:12.5px';
  const sendBtn = document.createElement('button');
  sendBtn.textContent = '发送';
  sendBtn.style.cssText = 'padding:7px 14px;border:0;border-radius:6px;background:#2f7d4f;color:#fff;cursor:pointer;font-size:12.5px';
  const stopBtn = document.createElement('button');
  stopBtn.textContent = '停止';
  stopBtn.style.cssText = 'display:none;flex:0 0 52px;padding:0 6px;border:0;border-radius:6px;background:#8a3b3b;color:#fff;cursor:pointer;font-size:12.5px';
  stopBtn.title = '中断当前回答；再次发送会自动中断并接着问';
  row.append(ask, sendBtn, stopBtn);

  const quick = document.createElement('div');
  quick.style.cssText = 'padding:0 12px 8px;display:flex;gap:8px';
  const doAll = document.createElement('button');
  doAll.textContent = '一键完成';
  doAll.style.cssText = 'flex:1;padding:7px 0;border:0;border-radius:6px;background:#3d4a63;color:#fff;cursor:pointer;font-size:12.5px';
  doAll.title = '自动判断：有题目就答题，只有作业要求就写正文';
  quick.append(doAll);

  // ---------- 视频控制（倍速 / 自动下一节 / 静音） ----------
  const videoBar = document.createElement('div');
  videoBar.style.cssText = 'display:none;padding:0 12px 8px;gap:8px;align-items:center;font-size:12px;color:#8b95a8';

  const vLabel = document.createElement('span');
  vLabel.textContent = '视频';

  const rateSel = document.createElement('select');
  rateSel.style.cssText = 'padding:2px 6px;border:1px solid #33415a;border-radius:5px;background:#0f131b;color:#e6e8ee;font-size:12px';
  ['0.75', '1', '1.25', '1.5', '1.75', '2', '2.5', '3', '4', '6', '8', '12', '16'].forEach((v) => {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = v + 'x';
    rateSel.appendChild(o);
  });
  const savedRate = String(Number(GM_getValue(K_RATE, 1)) || 1);
  rateSel.value = savedRate;
  if (!rateSel.value) rateSel.value = '1';

  const mkChk = (text, val) => {
    const l = document.createElement('label');
    l.style.cssText = 'display:flex;align-items:center;gap:3px;cursor:pointer';
    const c = document.createElement('input');
    c.type = 'checkbox';
    c.checked = !!val;
    const sp = document.createElement('span');
    sp.textContent = text;
    l.append(c, sp);
    l._box = c;
    return l;
  };
  const autoChk = mkChk('自动下一节', GM_getValue(K_AUTO, true));
  const muteChk = mkChk('静音', GM_getValue(K_MUTE, false));
  const playBtn = document.createElement('button');
  playBtn.textContent = '暂停';
  playBtn.style.cssText = 'padding:2px 8px;border:0;border-radius:5px;background:#2f5d8a;color:#fff;cursor:pointer;font-size:12px';
  playBtn.onclick = () => {
    const v = currentVideo();
    if (!v) return;
    try {
      if (v.paused) {
        manualPaused = false;
        const pr = v.play();
        if (pr && pr.catch) pr.catch(() => { try { v.muted = true; v.play().catch(() => {}); } catch (e) {} });
      } else {
        manualPaused = true;
        v.pause();
        sys('已暂停（点播放恢复）', '#ffb454');
      }
    } catch (e) {}
  };
  videoBar.append(vLabel, playBtn, rateSel, autoChk, muteChk);

  rateSel.onchange = () => { GM_setValue(K_RATE, Number(rateSel.value) || 1); };
  autoChk._box.onchange = () => { GM_setValue(K_AUTO, autoChk._box.checked); };
  muteChk._box.onchange = () => { GM_setValue(K_MUTE, muteChk._box.checked); };

  // ---------- 跨专题连播 ----------
  const chainBar = document.createElement('div');
  chainBar.style.cssText = 'display:none;padding:0 12px 8px;gap:8px;align-items:center;font-size:12px;color:#8b95a8';
  const chainBtn = document.createElement('button');
  chainBtn.style.cssText = 'flex:1;padding:6px 0;border:0;border-radius:6px;background:#2f5d8a;color:#fff;cursor:pointer;font-size:12.5px';
  const chainStat = document.createElement('span');
  chainBar.append(chainBtn, chainStat);

  function byText(re, norm) {
    let best = { el: null, area: Infinity };
    const cands = Array.from(document.querySelectorAll('a,button,div,span,li'));
    for (let i = 0; i < cands.length; i++) {
      const el = cands[i];
      if (el.children.length > 2) continue;
      if (el.closest && el.closest('#' + PANEL_ID)) continue;
      const raw = String(el.textContent || '').trim();
      if (!raw || raw.length > 12) continue;
      const t = norm ? norm(raw) : raw;
      if (!re.test(t)) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const area = r.width * r.height;
      if (area < best.area) { best.el = el; best.area = area; }
    }
    return best.el;
  }

  function chainRows() {
    const btns = Array.from(document.querySelectorAll('a,button,div,span'))
      .filter((el) => {
        if (el.children.length) return false;
        if (el.closest && el.closest('#' + PANEL_ID)) return false;
        const t = String(el.textContent || '').trim();
        return t === '继续学习' || t === '开始学习';
      });
    return btns.map((b) => {
      let row = b;
      for (let k = 0; k < 7 && row && row.parentElement; k++) {
        row = row.parentElement;
        const t = row.innerText || '';
        if (/专题|第\s*[一二三四五六七八九十\d]+\s*[章讲课节]/.test(t) && t.length < 500) break;
      }
      return { btn: b, row };
    });
  }

  function rowName(r) {
    return r.row ? String(r.row.innerText || '').split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, 40) : '';
  }

  function playedSet() {
    try { return new Set(JSON.parse(GM_getValue(K_PLAYED, '[]'))); } catch (e) { return new Set(); }
  }

  function savePlayed(set) {
    try { GM_setValue(K_PLAYED, JSON.stringify(Array.from(set))); } catch (e) {}
  }

  // 跳过规则：已完成（进度 100%）的专题默认跳过，可在设置里关掉
  function pendingRows() {
    const done = playedSet();
    const skipDone = GM_getValue(K_SKIPDONE, true) !== false;
    return chainRows().filter((r) => {
      if (done.has(rowName(r))) return false;
      if (!skipDone) return true;
      const t = r.row ? (r.row.innerText || '') : '';
      return !/100\s*%/.test(t);
    });
  }

  function chainOn() { return !!GM_getValue(K_CHAIN, false); }

  function onCoursewarePage() {
    try {
      if (currentVideo()) return true;
      if (byText(/^(继续|下一页|下一张)$/)) return true;
      if (byText(/^(继续下一章|下一章)$/)) return true;
    } catch (e) {}
    return false;
  }

  function updateChainUI() {
    const rows = chainRows();
    const on = chainOn();
    if (!rows.length && !on && !onCoursewarePage()) { chainBar.style.display = 'none'; return; }
    chainBar.style.display = 'flex';
    const pend = pendingRows();
    chainBtn.textContent = on ? '停止自动推进' : (rows.length ? '连播剩余专题' : '开始自动推进');
    chainBtn.style.background = on ? '#8a3b3b' : '#2f5d8a';
    chainStat.textContent = rows.length
      ? ('共 ' + rows.length + ' 个 · 本轮已打开 ' + (rows.length - pend.length) + ' 个')
      : (on ? '自动推进中' : '未开启');
  }

  // 点按钮的瞬间把 window.open 改成固定窗口名：浏览器只会保留一个，
  // 第二次调用是"导航已存在的窗口"，物理上不可能多开。
  const LEARN_WIN = 'dsh_learn_window';
  const K_LEARN_TPL = 'dsh_learn_tpl';

  // 点按钮 -> 劫持 window.open 最长 6 秒（页面可能是延迟打开），
  // 强制固定窗口名，并记录它真正想打开的 URL
  function openInSingleWindow(btn) {
    return new Promise((resolve) => {
      const orig = window.open;
      let called = false;
      let gotUrl = '';
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        try { window.open = orig; } catch (e) {}
        resolve({ ok: ok, url: gotUrl });
      };
      try {
        window.open = function (url, name, feat) {
          called = true;
          gotUrl = String(url || '');
          try {
            return orig.call(window, url === undefined ? 'about:blank' : url, LEARN_WIN, feat);
          } catch (e) {
            return null;
          }
        };
      } catch (e) {}
      try { btn.click(); } catch (e) {}
      const t0 = Date.now();
      const poll = () => {
        if (called) return finish(true);
        if (Date.now() - t0 > 6000) return finish(false);
        setTimeout(poll, 200);
      };
      poll();
    });
  }

  let chainBusy = false;
  let chainArmed = false;
  let chainOpenedHere = false;   // 兜底：点页面按钮时每页只跳一次
  let learnWin = null;           // 我们自己打开的固定窗口句柄
  async function chainOpenNext() {
    if (!chainArmed) return;
    if (chainOpenedHere) return;
    if (learnWin && !learnWin.closed) return;   // 学习窗口还开着，等它关
    if (!chainOn() || chainBusy) return;
    const last = Number(GM_getValue(K_LASTOPEN, 0)) || 0;
    if (Date.now() - last < 25000) return;   // 冷却，防止连续开一堆页
    if (!chainRows().length) return;
    const pend = pendingRows();
    if (!pend.length) {
      GM_setValue(K_CHAIN, false);
      savePlayed(new Set());
      updateChainUI();
      sys('本轮跑完，已停止', '#7fd18b');
      return;
    }
    chainBusy = true;
    chainOpenedHere = true;
    GM_setValue(K_LASTOPEN, Date.now());
    const name = rowName(pend[0]) || '下一个专题';

    // 优先：用学习页记录的模板自己拼地址，固定窗口名 -> 只可能有一个学习窗口
    let courseKey = '';
    try {
      const cm = /[?&#]courseId=(\d+)/.exec(location.href);
      if (cm) courseKey = cm[1];
    } catch (e) {}
    const tpl = courseKey ? String(GM_getValue(K_LEARN_TPL + '_' + courseKey, '') || '') : '';
    let chapterId = '';
    try {
      const tr = pend[0].btn.closest('tr');
      const m = /chapterTr(\d+)/.exec((tr && tr.id) || '');
      if (m) chapterId = m[1];
    } catch (e) {}
    if (tpl && chapterId && tpl.indexOf('__ID__') >= 0) {
      const url = tpl.replace('__ID__', chapterId);
      let w = null;
      try { w = window.open(url, LEARN_WIN); } catch (e) {}
      if (w) learnWin = w;
      if (w) {
        const done0 = playedSet();
        done0.add(name);
        savePlayed(done0);
        sys('打开 ' + name);
        setTimeout(() => { chainBusy = false; }, 1500);
        return;
      }
      sys('弹窗被拦，改点页面按钮', '#ffb454');
    }

    const r = await openInSingleWindow(pend[0].btn);
    if (!r.ok) {
      GM_setValue(K_CHAIN, false);
      updateChainUI();
      sys('按钮未走 window.open，已停止连播', '#ffb454');
    } else {
      const done = playedSet();
      done.add(name);
      savePlayed(done);
      if (r.url) {
        try {
          if (courseKey) GM_setValue(K_LEARN_TPL + '_' + courseKey, r.url.replace(/chapterId=\d+/, 'chapterId=__ID__'));
        } catch (e) {}
      }
      sys('打开 ' + name);
    }
    setTimeout(() => { chainBusy = false; }, 1500);
  }

  chainBtn.onclick = () => {
    const next = !chainOn();
    GM_setValue(K_CHAIN, next);
    if (next) {
      if (learnWin && !learnWin.closed) {
        sys('学习窗口还开着，等它关闭', '#ffb454');
        updateChainUI();
        return;
      }
      savePlayed(new Set());
      GM_setValue(K_LASTOPEN, 0);
      chainOpenedHere = false;
      chainBusy = false;
      chainArmed = true;
      manualPaused = false;
      sys('连播已开启', '#7fd18b');
      updateChainUI();
      chainOpenNext();
    } else {
      GM_setValue(K_CHAIN, false);
      savePlayed(new Set());
      updateChainUI();
      const v = currentVideo();
      if (v) {
        try { v.pause(); } catch (e) {}
        sys('已停止，视频已暂停', '#ffb454');
      } else {
        sys('连播已停止', '#ffb454');
      }
    }
  };

  // 按页面类型点亮/置灰按钮：答题写作页用「一键完成」，课件栏用「连播」
  function updateButtons() {
    let chainable = false;
    try { chainable = chainRows().length > 0; } catch (e) {}
    let editable = false;
    try { editable = !!findEditor(); } catch (e) {}
    let answerish = false;
    try {
      answerish = document.querySelectorAll('input[type=radio], input[type=checkbox]').length > 0;
    } catch (e) {}

    let courseware = false;
    try { courseware = onCoursewarePage(); } catch (e) {}
    const oneKey = !chainable && !courseware && (answerish || editable);
    doAll.disabled = !oneKey;
    doAll.style.opacity = oneKey ? '1' : '.4';
    doAll.style.cursor = oneKey ? 'pointer' : 'not-allowed';
    doAll.title = oneKey
      ? '自动判断：有题目就答题，只有作业要求就写正文'
      : (chainable ? '当前是课件栏，用下面的「连播」' : '当前页面没有可答题或可写作的内容');

    if (chainable) {
      chainBtn.disabled = false;
      chainBtn.style.opacity = '1';
      chainBtn.style.cursor = 'pointer';
    }
  }

  function currentVideo() {
    const vs = deepVideos();
    if (!vs.length) return null;
    const vis = vs.filter((v) => {
      const r = v.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const pool = vis.length ? vis : vs;
    pool.sort((a, b) => (b.videoWidth || 0) * (b.videoHeight || 0) - (a.videoWidth || 0) * (a.videoHeight || 0));
    return pool[0] || null;
  }

  function nextControl() {
    const cands = Array.from(document.querySelectorAll('a,button,div,span,li'));
    for (let i = 0; i < cands.length; i++) {
      const el = cands[i];
      if (el.children.length > 2) continue;
      const t = String(el.textContent || '').trim();
      if (!t || t.length > 10) continue;
      if (!/^(下一节|下一章|下一课|下一个|下一讲|下一节视频|继续学习|下一幻灯片|下一张)$/.test(t)) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return el;
    }
    return null;
  }

  let lastNext = 0;
  function hookVideo(v) {
    if (!v || v.dataset.dshHooked === '1') return;
    v.dataset.dshHooked = '1';
    try {
      v.addEventListener('ended', () => {
        try { v.dataset.dshEnded = '1'; } catch (e) {}
      });
    } catch (e) {}
  }

  let lastVideoSeenAt = 0;
  function videoTick() {
    const v = currentVideo();
    if (!v) {
      if (Date.now() - lastVideoSeenAt > 20000) videoBar.style.display = 'none';
      return;
    }
    lastVideoSeenAt = Date.now();
    hookVideo(v);
    videoBar.style.display = 'flex';
    try { playBtn.textContent = v.paused ? '播放' : '暂停'; } catch (e) {}
    // 自动播放：每 3 秒重试一次，第三次起先静音（静音自动播放才不会被浏览器拦）
    if (chainOn() && !manualPaused && v.paused && v.dataset.dshEnded !== '1' && !byText(/^已看完$/, normBtn)) {
      if (Date.now() - lastPlayTry > 3000) {
        lastPlayTry = Date.now();
        const tries = Number(v.dataset.dshTries || 0) + 1;
        v.dataset.dshTries = String(tries);
        try {
          if (tries >= 3 && !v.muted) v.muted = true;
          const pr = v.play();
          if (pr && pr.catch) {
            pr.catch(() => {
              try { v.muted = true; const p2 = v.play(); if (p2 && p2.catch) p2.catch(() => {}); } catch (e) {}
            });
          }
          if (tries === 1 || tries % 10 === 0) {
            sys('自动播放尝试 #' + tries, '#8b95a8');
          }
        } catch (e) {}
      }
    }
    const rate = Number(rateSel.value) || 1;
    try {
      if (Math.abs(v.playbackRate - rate) > 0.01) v.playbackRate = rate;
      if (Math.abs(v.playbackRate - rate) > 0.05) rateSel.title = '实际 ' + v.playbackRate + 'x（被浏览器或页面限制）';
      else rateSel.title = '实际 ' + v.playbackRate + 'x';
    } catch (e) { rateSel.title = '该倍速不被支持'; }
    try { v.muted = muteChk._box.checked; } catch (e) {}
    if (!chainOn() && v.duration > 5 && (v.ended || v.duration - v.currentTime < 1.2)) {
      if (Date.now() - lastNext > 8000) {
        // 连播模式：看完回课程列表，由列表页接着开下一个专题
        const back = chainOn() ? byText(/^(返回课程列表|返回|返回列表|课程列表)$/) : null;
        const b = back || (autoChk._box.checked ? nextControl() : null);
        if (b) {
          lastNext = Date.now();
          try { b.click(); } catch (e) {}
        }
      }
    }
  }

  let lastPptAt = 0;
  let lastVideoTime = -1;
  let lastVideoAt = 0;
  let lastWhyLog = 0;
  let lastPlayTry = 0;
  let manualPaused = false;   // 用面板暂停键暂停时，不自动续播
  let lastDoneKey = '';

  function fireClick(el) {
    try {
      ['mousedown', 'mouseup', 'click'].forEach((t) => {
        el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
      });
    } catch (e) {}
    try { el.click(); } catch (e) {}
  }

  // 页面上"下一页"常常是裸 span，点击处理器绑在 cursor:pointer 的祖先上
  function advanceClick(el) {
    let node = el;
    for (let k = 0; k < 4 && node && node.parentElement; k++) {
      let cur = 'auto';
      try { cur = window.getComputedStyle(node).cursor; } catch (e) {}
      if (cur === 'pointer' || node.tagName === 'A' || node.tagName === 'BUTTON' || typeof node.onclick === 'function') break;
      node = node.parentElement;
      if (!node || node.tagName === 'BODY') { node = el; break; }
    }
    fireClick(node || el);
    if (node && node !== el) fireClick(el);
  }

  let nextBtnEl = null;
  function clickNextPage() {
    if (nextBtnEl && nextBtnEl.isConnected) {
      advanceClick(nextBtnEl);
      return true;
    }
    const el = byText(/^(继续|下一页|下一张)$/, normBtn);
    if (el) {
      nextBtnEl = el;
      advanceClick(el);
      return true;
    }
    return false;
  }

  let lastChainState = null;
  function autoAdvanceTick() {
    const chainNow = chainOn();
    if (lastChainState === true && !chainNow) {
      const v0 = currentVideo();
      if (v0) {
        try { v0.pause(); } catch (e) {}
        sys('已关闭，视频已暂停', '#ffb454');
      } else {
        sys('自动推进已关闭', '#ffb454');
      }
    }
    lastChainState = chainNow;
    if (!chainNow) return;

    // 1) 章节结束弹窗：完整完成、部分完成都会弹，一律点「继续下一章」。
    //    弹窗的遮罩会挡住底层页面，此时点「下一页」是无效的。
    let dlgOpen = false;
    try {
      const wraps = Array.from(document.querySelectorAll('.el-dialog__wrapper, .el-dialog, .ul-dialog__wrapper, [role=dialog]'));
      dlgOpen = wraps.some((el) => {
        const r = el.getBoundingClientRect();
        if (r.width < 200 || r.height < 100) return false;
        const cs = window.getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || 1) > 0.05;
      });
    } catch (e) {}
    const bodyText = document.body ? (document.body.innerText || '') : '';
    if (dlgOpen && /完成本章|未完成学习|继续下一章/.test(bodyText)) {
      const go = byText(/^(继续下一章|下一章)$/, normBtn);
      if (go && Date.now() - lastNext > 1000) {
        lastNext = Date.now();
        sys('章节结束，下一章');
        fireClick(go);
        return;
      }
      // 没有"继续下一章"了 = 整门课跑完，关掉自己让课件栏接着开下一个
      if (!go && Date.now() - lastNext > 8000) {
        lastNext = Date.now();
        GM_setValue(K_CHAIN, false);
        sys('全部完成，关闭窗口', '#7fd18b');
        setTimeout(() => { try { window.close(); } catch (e) {} }, 2000);
      }
      return;
    }

    // 0) 平台会自己打「已看完」标签，直接以它为准，不猜播放状态
    const doneEl = byText(/^已看完$/, normBtn);
    if (doneEl) {
      const v0 = currentVideo();
      const key = String(document.title || '') + '|' + (v0 ? String(v0.currentSrc || v0.src || '') : '');
      if (key !== lastDoneKey && Date.now() - lastNext > 1000) {
        lastDoneKey = key;
        lastNext = Date.now();
        if (clickNextPage()) sys('已看完，翻页');
        else sys('已看完，没找到翻页按钮', '#ffb454');
      }
      return;
    }

    // 2) 有视频：播放中不翻页；播完（含时长未知/卡住）后翻页
    const v = currentVideo();
    if (v) {
      hookVideo(v);
      const t = Number(v.currentTime) || 0;
      const dur = Number(v.duration);
      const finiteDur = isFinite(dur) && dur > 0;

      // 换视频时清掉上一个的结束标记
      try {
        const src = String(v.currentSrc || v.src || '');
        if (v.dataset.dshSrc !== src) {
          v.dataset.dshSrc = src;
          v.dataset.dshEnded = '';
          v.dataset.dshSeenAt = '';
        }
      } catch (e) {}

      if (t !== lastVideoTime) { lastVideoTime = t; lastVideoAt = Date.now(); }

      // 卡顿/坏视频跳过：
      //  1) 已经在播但进度 5 秒没变 -> 卡顿
      //  2) 见了 10 秒还是 t=0 -> 根本没播起来（视频损坏/地址失效）
      try { if (!v.dataset.dshSeenAt) v.dataset.dshSeenAt = String(Date.now()); } catch (e) {}
      const seenFor = Date.now() - Number(v.dataset.dshSeenAt || 0);
      const stalled = t > 0.5 && (Date.now() - lastVideoAt > 5000);
      const neverStarted = t <= 0.5 && seenFor > 10000;
      if ((stalled || neverStarted) && !manualPaused && !document.hidden) {
        if (Date.now() - lastNext > 1000) {
          lastNext = Date.now();
          const why = neverStarted ? '视频 10 秒未能开始播放' : '视频卡住超过 5 秒';
          if (clickNextPage()) sys(why + '，跳过');
          else sys(why + '，但没找到翻页按钮', '#ffb454');
        }
        return;
      }

      // 只看 ended：原生事件，或事件监听打上的标记。手动暂停不会误判。
      const endedNow = v.ended || v.dataset.dshEnded === '1';
      if (!endedNow) {
        if (Date.now() - lastWhyLog > 20000) {
          lastWhyLog = Date.now();
          sys('视频等待中 t=' + t.toFixed(1) + '/' + (finiteDur ? dur.toFixed(1) : '?'), '#6b7690');
        }
        return;
      }
      if (Date.now() - lastNext < 1000) {
        if (Date.now() - lastWhyLog > 20000) {
          lastWhyLog = Date.now();
          sys('冷却中', '#6b7690');
        }
        return;
      }
      lastNext = Date.now();
      GM_setValue(K_ADV, Date.now());
      if (clickNextPage()) sys('视频结束，翻页');
      else {
        const back = byText(/^(返回课程列表|返回课程章节|返回|返回列表)$/);
        if (back) { sys('视频结束，返回'); try { back.click(); } catch (e) {} }
        else sys('视频结束，没找到翻页按钮', '#ffb454');
      }
      return;
    }

    // 3) 没有视频 = PPT，按间隔翻页
    const gap = Math.max(1, Number(GM_getValue(K_PPT, 2)) || 2) * 1000;
    if (Date.now() - lastPptAt > gap) {
      if (clickNextPage()) {
        lastPptAt = Date.now();
        sys('翻页');
      }
    }
  }

  const status = document.createElement('div');
  status.style.cssText = 'padding:0 12px 6px;color:#8b95a8;font-size:12px';

  const msgs = document.createElement('div');
  msgs.style.cssText = 'flex:1 1 auto;min-height:180px;max-height:42vh;margin:0 8px 10px;padding:6px;overflow:auto;background:#111823;border-radius:8px';

  function bubble(who, text) {
    const rowEl = document.createElement('div');
    rowEl.style.cssText = 'display:flex;margin:5px 0;justify-content:' + (who === 'me' ? 'flex-end' : 'flex-start');
    const b = document.createElement('div');
    b.textContent = text;
    b.style.cssText = 'max-width:86%;padding:7px 10px;border-radius:9px;white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.65;'
      + (who === 'me'
        ? 'background:#2f4566;color:#dce7f7'
        : 'background:#1f2b3d;color:#e2e9f5;border:1px solid #2e3f58');
    rowEl.appendChild(b);
    msgs.appendChild(rowEl);
    msgs.scrollTop = msgs.scrollHeight;
  }

  function sys(text, color) {
    const d = document.createElement('div');
    d.textContent = '· ' + text;
    d.style.cssText = 'padding:2px 4px;font-size:11.5px;color:' + (color || '#8b95a8') + ';white-space:pre-wrap';
    msgs.appendChild(d);
    while (msgs.childElementCount > 120) msgs.removeChild(msgs.firstChild);
    msgs.scrollTop = msgs.scrollHeight;
  }

  // 思考过程：默认折叠，可边流边追加
  function thinkBox() {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'margin:4px 0;font-size:11.5px';
    const t = document.createElement('div');
    t.style.cssText = 'cursor:pointer;color:#8fa3c8;padding:3px 4px';
    const body = document.createElement('div');
    body.style.cssText = 'display:none;white-space:pre-wrap;word-break:break-word;color:#8b98ad;'
      + 'border-left:2px solid #33415a;padding:4px 8px;margin:2px 0 6px 6px;max-height:180px;overflow:auto';
    let open = false;
    let buf = '';
    const title = () => { t.textContent = (open ? '▾ ' : '▸ ') + '思考过程（' + num(buf.length) + ' 字）'; };
    t.onclick = () => {
      open = !open;
      body.style.display = open ? 'block' : 'none';
      title();
      if (open) body.scrollTop = body.scrollHeight;
    };
    title();
    wrap.append(t, body);
    msgs.appendChild(wrap);
    msgs.scrollTop = msgs.scrollHeight;
    return {
      push(chunk) {
        buf += chunk;
        body.textContent = buf;
        title();
        if (open) body.scrollTop = body.scrollHeight;
      },
      get text() { return buf; },
    };
  }

  // 醒目告警块：比一行小字显眼，用于需要用户处理的情况
  function warn(title, lines) {
    const box = document.createElement('div');
    box.style.cssText = 'margin:6px 0;padding:8px 10px;border:1px solid #7a3b3b;border-radius:8px;background:#2a1a1a;color:#ffc0c0;font-size:12px;line-height:1.65';
    const h = document.createElement('div');
    h.textContent = '⚠ ' + title;
    h.style.cssText = 'font-weight:600;margin-bottom:4px;color:#ff9a9a';
    box.appendChild(h);
    lines.forEach((t) => {
      const d = document.createElement('div');
      d.textContent = t;
      box.appendChild(d);
    });
    msgs.appendChild(box);
    msgs.scrollTop = msgs.scrollHeight;
  }

  function refreshStatus() {
    const c = cfg();
    const spent = Number(GM_getValue(K_SPENT, 0)) || 0;
    const cnt = Number(GM_getValue(K_COUNT, 0)) || 0;
    const tail = cnt ? ' · 累计 ' + yuan(spent) + '/' + cnt + ' 次' : '';
    if (!c.key) {
      status.textContent = '未配置：点右上“设置”填 API key';
      status.style.color = '#ffb454';
    } else {
      status.textContent = c.model + ' · ' + c.think + tail;
      status.style.color = '#8b95a8';
    }
  }

  head.querySelector('#dsh-cfg').onclick = () => {
    cfgBox.style.display = cfgBox.style.display === 'none' ? 'block' : 'none';
  };

  saveBtn.onclick = () => {
    GM_setValue(K_BASE, inBase.value.trim() || 'https://api.deepseek.com');
    GM_setValue(K_MODEL, selModel.value || 'deepseek-flash');
    GM_setValue(K_THINK, selThink.value);
    GM_setValue(K_MAXTOK, Math.max(1000, Number(inMax.value) || 64000));
    GM_setValue(K_PPT, Math.max(1, Number(inPpt.value) || 2));
    GM_setValue(K_SKIPDONE, !!inSkip.checked);
    GM_setValue(K_KEY, inKey.value.trim());
    refreshStatus();
    sys('设置已保存', '#7fd18b');
  };

  let busy = false;

  const WRITE_SYSTEM = [
    '你是中文写作助手，为大学生的课程作业写初稿。',
    '用户会给你作业要求，请直接输出可以粘贴的正文：',
    '1. 不要输出 JSON，不要用 Markdown 标记（#、*、- 这类符号都不要）。',
    '2. 第一行自拟一个具体、不空泛的题目。',
    '3. 分段写作，论点明确；论据要真实可查，拿不准的具体数字不要编，改成定性表述。',
    '4. 篇幅按作业要求，不要用套话注水。',
    '5. 不要出现“作为 AI”“以下是”这类话。',
  ].join('\n');

  const normBtn = (t) => String(t || '').replace(/[\s>»›→\u2192<«‹←]+/g, '');

  const cleanText = (t) => String(t || '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();

  // 取编辑框上方/前面的文字：题目直接写在编辑框上面时，这是最准的来源
  function textAbove(el) {
    const parts = [];
    let node = el;
    let hops = 0;
    while (node && hops < 5) {
      hops += 1;
      let sib = node.previousSibling;
      let guard = 0;
      while (sib && guard < 60) {
        guard += 1;
        if (parts.join('').length > 3000) break;
        if (sib.nodeType === 1) {
          if (!(sib.closest && sib.closest('#' + PANEL_ID))) {
            const t = (sib.innerText || '').trim();
            if (t) parts.unshift(t);
          }
        } else if (sib.nodeType === 3) {
          const t = (sib.nodeValue || '').trim();
          if (t) parts.unshift(t);
        }
        sib = sib.previousSibling;
      }
      node = node.parentElement;
    }
    return parts.join('\n').trim();
  }

  let cachedBrief = '';

  // 判断读到的"作业要求"是不是界面文字（比如整页兜底抓到的按钮和工具栏）
  function briefIsJunk(t) {
    if (!t) return true;
    if (t.length < 80) return true;
    const hasAsk = /不少于|请以|自拟|论述|谈谈|分析|说明|论文|短文|报告|字数/.test(t);
    const uiOnly = /上传附件|保存草稿|提交作业|录音/.test(t) && !hasAsk;
    return uiOnly;
  }

  // 模态框"点外部即关闭"，所以要趁它开着的时候先把文字抓下来
  function captureBriefOnce() {
    if (cachedBrief) return;
    let best = null;
    try {
      const els = Array.from(document.querySelectorAll('div,section,article,dialog,form,main'));
      for (let i = 0; i < els.length; i++) {
        const el = els[i];
        if (el.closest && el.closest('#' + PANEL_ID)) continue;
        const t = el.innerText || '';
        if (t.length < 120 || t.length > 8000) continue;
        if (!/作业详情|题目要求|作业要求|考核作业|不少于|请以|自拟/.test(t)) continue;
        if (!best || t.length < best.length) best = t;
      }
    } catch (e) {}
    if (best) {
      cachedBrief = cleanText(best).slice(0, 4000);
      try { sys('已捕获作业详情 ' + cachedBrief.length + ' 字', '#7fd18b'); } catch (e) {}
    }
  }

  // 要求可能被拆成两处：编辑框上方的简要说明 + 作业详情里的完整题目
  function mergeBrief(a, b) {
    const A = String(a || '').trim();
    const B = String(b || '').trim();
    if (!A) return B;
    if (!B) return A;
    const flat = (t) => t.replace(/\s+/g, '');
    if (flat(A).indexOf(flat(B)) >= 0) return A;
    if (flat(B).indexOf(flat(A)) >= 0) return B;
    return (A + '\n\n' + B).slice(0, 4000);
  }

  // 自动点开「作业详情」-> 读文字 -> 关掉。返回读到的文字，失败返回 ''
  async function autoOpenBrief() {
    if (cachedBrief) return cachedBrief;
    let btn = null;
    try { btn = byText(/^作业详情$/, normBtn); } catch (e) {}
    if (!btn) return '';
    fireClick(btn);
    for (let i = 0; i < 14; i++) {
      await sleep(250);
      captureBriefOnce();
      if (cachedBrief) break;
    }
    // 关掉弹窗，避免挡着页面
    try {
      const closeBtn = document.querySelector('.el-dialog__headerbtn, .el-dialog__close, .ul-dialog__close, .close-btn');
      if (closeBtn) fireClick(closeBtn);
      else {
        const esc = new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, which: 27, bubbles: true });
        document.dispatchEvent(esc);
      }
    } catch (e) {}
    return cachedBrief;
  }

  function readBrief(ed) {
    const out = readBriefRaw(ed);
    if (briefIsJunk(out)) return '';
    return out;
  }

  function readBriefRaw(ed) {
    if (cachedBrief) return cachedBrief;
    // 1) 作业详情弹窗（优先，最完整）
    // 容器文字不一定以「作业详情」开头（前面可能有图标/标题栏/关闭按钮），
    // 所以用"包含 + 长度够大"，再取其中最小的一个（越小越贴近弹窗本体）。
    const dlgs = Array.from(document.querySelectorAll('div,section,article,dialog,form,main'))
      .filter((el) => {
        if (el.closest && el.closest('#' + PANEL_ID)) return false;
        const t = el.innerText || '';
        if (t.length < 120 || t.length > 8000) return false;
        return /作业详情|题目要求|作业要求|考核作业/.test(t);
      })
      .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
    if (dlgs.length) return cleanText(dlgs[0].innerText).slice(0, 4000);

    // 2) 编辑框上方的文字（题目就写在答题框上面）
    if (ed && ed.el) {
      const above = textAbove(ed.el);
      if (above.length >= 20) return cleanText(above).slice(0, 4000);
    }

    // 3) 再退一步：全页找含要求字样的块
    const cands = Array.from(document.querySelectorAll('div,section,article'))
      .filter((el) => {
        if (el.closest && el.closest('#' + PANEL_ID)) return false;
        const t = el.innerText || '';
        return t.length > 80 && t.length < 6000 && /题目|要求|字数|不少于|请以|论述|谈谈/.test(t);
      })
      .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
    if (cands.length) return cleanText(cands[0].innerText).slice(0, 4000);

    // 4) 最后兜底：整页文字（剔除自己的面板）
    try {
      const clone = document.body.cloneNode(true);
      const own = clone.querySelector('#' + PANEL_ID);
      if (own) own.remove();
      return cleanText(clone.innerText || '').slice(0, 4000);
    } catch (e) { return ''; }
  }

  const boxArea = (el) => {
    const r = el.getBoundingClientRect();
    return Math.max(0, r.width) * Math.max(0, r.height);
  };

  function findEditor() {
    const ces = Array.from(document.querySelectorAll('[contenteditable="true"], [contenteditable=""]'))
      .filter((el) => !(el.closest && el.closest('#' + PANEL_ID)))
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 200 && r.height > 60;
      })
      .sort((a, b) => boxArea(b) - boxArea(a));
    if (ces.length) return { kind: 'ce', el: ces[0] };

    const frames = Array.from(document.querySelectorAll('iframe'));
    for (let i = 0; i < frames.length; i++) {
      try {
        const d = frames[i].contentDocument;
        const b = d && (d.body || d.documentElement);
        if (!b) continue;
        const r = frames[i].getBoundingClientRect();
        if (r.width < 200 || r.height < 60) continue;
        if (b.isContentEditable || d.designMode === 'on' || b.getAttribute('contenteditable') === 'true') {
          return { kind: 'iframe', el: b };
        }
      } catch (e) {}
    }

    const tas = Array.from(document.querySelectorAll('textarea'))
      .filter((el) => boxArea(el) > 4000)
      .sort((a, b) => boxArea(b) - boxArea(a));
    if (tas.length) return { kind: 'ta', el: tas[0] };
    return null;
  }

  function editorText(ed) {
    try {
      if (ed.kind === 'ta') return String(ed.el.value || '');
      return String(ed.el.innerText || '');
    } catch (e) { return ''; }
  }

  const escapeHtml = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  function writeEditor(ed, text, mode) {
    const paras = text.split(/\n{2,}/).map((p) => '<p>' + escapeHtml(p).replace(/\n/g, '<br>') + '</p>').join('');
    try {
      if (ed.kind === 'ta') {
        const old = String(ed.el.value || '');
        ed.el.value = mode === 'append' ? old + '\n\n' + text : text;
        ed.el.dispatchEvent(new Event('input', { bubbles: true }));
        ed.el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }

      const el = ed.el;
      const doc = el.ownerDocument || document;

      if (ed.kind === 'ce') {
        el.focus();
        try {
          const sel = doc.getSelection();
          const range = doc.createRange();
          range.selectNodeContents(el);
          if (mode === 'append') range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
          const ok = doc.execCommand('insertText', false, text);
          if (ok) {
            el.dispatchEvent(new Event('input', { bubbles: true }));
            return true;
          }
        } catch (e) {}
      }

      const old = String(el.innerHTML || '');
      el.innerHTML = mode === 'append' ? old + paras : paras;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    } catch (e) { return false; }
  }
  async function run(instruction) {
    if (busy) { abortAI(); busy = false; }
    const c = cfg();
    if (!c.key) {
      cfgBox.style.display = 'block';
      sys('请先在“设置”里填 API key', '#ffb454');
      return;
    }
    busy = true;
    aiAborted = false;
    sendBtn.disabled = false;
    stopBtn.style.display = 'block';
    doAll.disabled = true;
    sendBtn.style.opacity = '.6';
    const t0 = Date.now();

    let tb = null;
    let live = null;
    const ensureThink = () => { if (!tb) tb = thinkBox(); return tb; };
    const ensureLive = () => {
      if (!live) {
        const rowEl = document.createElement('div');
        rowEl.style.cssText = 'display:flex;margin:5px 0;justify-content:flex-start';
        const b = document.createElement('div');
        b.style.cssText = 'max-width:86%;padding:7px 10px;border-radius:9px;white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.65;background:#1f2b3d;color:#e2e9f5;border:1px solid #2e3f58';
        rowEl.appendChild(b);
        msgs.appendChild(rowEl);
        live = { set(tv) { b.textContent = tv; msgs.scrollTop = msgs.scrollHeight; } };
      }
      return live;
    };

    try {
      status.textContent = '读取页面…';
      const r = await collect();
      const ed = findEditor();
      let brief = readBrief(ed);
      if (!r.questions.length && ed) {
        const fromDialog = await autoOpenBrief();
        if (fromDialog) {
          const before = brief.length;
          brief = mergeBrief(brief, fromDialog);
          if (briefIsJunk(brief)) {
            brief = '';
          } else {
            sys('作业要求 ' + brief.length + ' 字（上方 ' + before + ' + 详情 ' + fromDialog.length + '）');
          }
        }
      }
      const nFile = r.questions.filter((q) => q.type === 'file').length;

      if (!r.questions.length && !brief) {
        status.textContent = '没找到内容';
        sys('没找到题目，也没读到作业要求', '#ffb454');
        sys('写作页请先打开「作业详情」', '#ffb454');
        return;
      }

      if (r.questions.length) {
        sys('读到 ' + r.groups + ' 组选择 / ' + r.blanks + ' 个填空' + (nFile ? ' / ' + nFile + ' 题需上传（跳过）' : ''));
      } else {
        sys('按写作任务处理');
      }
      if (brief) sys('作业要求 ' + num(brief.length) + ' 字');
      if (!ed) sys('没有编辑框，结果只显示在这里', '#ffb454');

      const payload = { questions: r.questions, brief: brief || '', hasEditor: !!ed };
      const headText = instruction + '\n\n页面数据：\n' + JSON.stringify(payload);

      let userContent;
      if (r.images.length && /pro/i.test(c.model)) {
        sys('注意：' + c.model + ' 不支持图片输入，本次带图可能直接报错，建议换 deepseek-flash。', '#ffb454');
      }
      if (r.images.length) {
        status.textContent = '抓取图片 0/' + r.images.length;
        tickStart();
        tickSet('抓图', '0/' + r.images.length);
        sys('题目里含 ' + r.images.length + ' 张图片，正在抓取（会额外消耗 token）');
        userContent = await buildUserContent(headText, r.images, (k, n) => {
          status.textContent = '抓取图片 ' + k + '/' + n;
          tickSet('抓图', k + '/' + n);
        });
        tickStop();
      } else {
        userContent = await buildUserContent(headText, [], null);
      }

      status.textContent = c.think === 'off' ? '请求中…' : '思考中…';
      sys('已发送 · ' + c.model + ' · 思考 ' + c.think);

      tickStart();
      const res = await callModel(userContent, (d) => {
        if (d.reasoning) {
          ensureThink().push(d.reasoning);
          status.textContent = '思考中… ' + num(tb.text.length) + ' 字';
          tickSet('思考中', tb.text);
        }
        if (d.content) {
          ensureLive().set(d.contentAll);
          status.textContent = '生成中… ' + num(d.content.length) + ' 字';
          tickSet('生成中', d.contentAll);
        }
      });
      tickStop();
      if (res.reasoning && !tb) ensureThink().push(res.reasoning);

      let obj = null;
      try { obj = parseModel(res.content); } catch (e) {}
      if (!obj) {
        const text = String(res.content || '');
        const truncated = res.finishReason === 'length';
        if (!text.trim() || truncated) {
          warn('输出被截断：思考把输出上限吃光了', [
            '本次上限 max_tokens = ' + num(c.maxtok),
            '模型实际写了：思考 ' + num((res.reasoning || '').length) + ' 字，正文 ' + num(text.length) + ' 字',
            text.trim() ? '结果：正文不完整，JSON 解析失败，没有填入任何内容。' : '结果：正文为空，没有填入任何内容。',
            '怎么处理（任选其一）：',
            '① 思考强度降到 low 或 off —— 最直接',
            '② 右上「设置」把「输出上限 max_tokens」调大，例如 128000',
            '③ 换更省 token 的模型',
          ]);
          if (live) live.set('（输出被截断，' + (text.trim() ? '正文不完整' : '正文为空') + '）');
          status.textContent = '输出被截断';
        } else {
          warn('模型返回的不是合法 JSON', [
            '正文长度 ' + num(text.length) + ' 字',
            '可能是模型跑偏或格式问题，下面是原文开头。',
          ]);
          if (live) live.set(text.slice(0, 700));
          status.textContent = '解析失败';
        }
        return;
      }
      if (res.finishReason === 'length') {
        sys('输出达到上限，内容可能不完整', '#ffb454');
      }

      const finalText = obj.reply || '';
      if (finalText) {
        if (live) live.set(finalText); else bubble('ai', finalText);
      }

      const u = res.usage || {};
      const ci = costOf(c.model, u, new Date());
      const spent = (Number(GM_getValue(K_SPENT, 0)) || 0) + ci.cost;
      const cnt = (Number(GM_getValue(K_COUNT, 0)) || 0) + 1;
      GM_setValue(K_SPENT, spent);
      GM_setValue(K_COUNT, cnt);
      sys('本次 ' + yuan(ci.cost)
        + ' · 入 ' + num(u.prompt_tokens || 0) + '（命中 ' + num(ci.hit) + '）'
        + ' · 出 ' + num(ci.out)
        + ' · ' + ((res.ms / 1000).toFixed(1)) + 's'
        + ' · ' + (ci.peak ? '高峰价' : '空闲价')
        + ' · 累计 ' + yuan(spent) + '/' + cnt + ' 次', '#9fb4d8');

      const essay = String(obj.essay || '').trim();
      if (essay) {
        if (!ed) {
          bubble('ai', essay.length > 1200 ? essay.slice(0, 1200) + '\n…（共 ' + num(essay.length) + ' 字）' : essay);
          sys('没有可写入的编辑框，请手动复制上面的正文。', '#ffb454');
          status.textContent = '写作完成（未写入）';
          return;
        }
        const old = editorText(ed).trim();
        let mode = 'replace';
        if (old) {
          mode = window.confirm('编辑器里已有 ' + num(old.length) + ' 字。\n确定 = 覆盖\n取消 = 追加到末尾') ? 'replace' : 'append';
        }
        const ok = writeEditor(ed, essay, mode);
        bubble('ai', essay.length > 900 ? essay.slice(0, 900) + '\n…（全文 ' + num(essay.length) + ' 字）' : essay);
        sys('⚠ 以上内容由 AI 生成，提交前请自行核对与修改，风险自负。', '#ffb454');
        sys(ok ? ('已写入编辑器（' + (mode === 'append' ? '追加' : '覆盖') + '），共 ' + num(essay.length) + ' 字')
               : '写入编辑器失败，请手动复制上面的正文', ok ? '#7fd18b' : '#ff6b6b');
        status.textContent = ok ? '写作完成（未提交）' : '写入失败';
        return;
      }

      const typeByI = new Map(r.questions.map((q) => [q.i, q.type]));
      const answers = (Array.isArray(obj.answers) ? obj.answers : []).filter((a) => {
        if (typeByI.get(Number(a.i)) === 'file') {
          sys('第' + a.i + '题需要上传文件，已跳过。', '#ffb454');
          return false;
        }
        return true;
      });
      if (!answers.length) {
        status.textContent = '未作答';
        sys('模型没有给出可填的答案。', '#ffb454');
        return;
      }
      const rs = apply(answers);
      const okN = rs.filter((x) => x.ok).length;
      rs.filter((x) => !x.ok).forEach((x) => sys('第' + x.i + '题失败：' + x.msg, '#ff9a5a'));
      status.textContent = '已填 ' + okN + '/' + rs.length + '（未提交）';
      sys('已填 ' + okN + '/' + rs.length + '，用时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's，请自行核对后提交', '#7fd18b');
    } catch (err) {
      if (aiAborted) {
        sys('已中断', '#ffb454');
        status.textContent = '已中断';
      } else {
        sys('出错：' + (err && err.message ? err.message : String(err)), '#ff6b6b');
        status.textContent = '出错';
      }
    } finally {
      tickStop();
      busy = false;
      sendBtn.disabled = false;
      doAll.disabled = false;
      sendBtn.style.opacity = '1';
      stopBtn.style.display = 'none';
    }
  }
  sendBtn.onclick = () => {
    const t = ask.value.trim();
    if (!t) return;
    if (busy) {
      abortAI();
      busy = false;
      sys('已中断上一条', '#ffb454');
      status.textContent = '已中断';
    }
    bubble('me', t);
    ask.value = '';
    run(t);
  };
  stopBtn.onclick = () => {
    if (!busy) return;
    abortAI();
    busy = false;
    sendBtn.disabled = false;
    stopBtn.style.display = 'none';
    tickStop();
    sys('已中断', '#ffb454');
    status.textContent = '已中断';
  };
  ask.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendBtn.click(); });
  doAll.onclick = () => {
    const t = '请根据页面数据自行判断：有题目就逐题作答，只有作业要求就写正文。';
    sys('一键完成');
    run(t);
  };

  const bodyWrap = document.createElement('div');
  bodyWrap.style.cssText = 'display:flex;flex-direction:column;overflow:hidden;flex:1 1 auto;min-height:0';
  bodyWrap.append(cfgBox, row, quick, videoBar, chainBar, status, msgs);
  panel.append(head, bodyWrap);

  head.querySelector('#dsh-x').onclick = (e) => { e.stopPropagation(); panel.remove(); };
  head.querySelector('#dsh-min').onclick = (e) => {
    e.stopPropagation();
    const hide = bodyWrap.style.display !== 'none';
    bodyWrap.style.display = hide ? 'none' : 'flex';
    panel.style.width = hide ? '300px' : '392px';
    panel.style.maxHeight = hide ? 'none' : '80vh';
    e.currentTarget.textContent = hide ? '▸' : '▾';
    e.currentTarget.title = hide ? '展开' : '折叠';
  };

  // 按住标题栏拖动，位置记在本地
  (function draggable() {
    let drag = false;
    let sx = 0;
    let sy = 0;
    let ox = 0;
    let oy = 0;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    head.addEventListener('mousedown', (e) => {
      if (e.target.closest && e.target.closest('#dsh-cfg,#dsh-x,#dsh-min')) return;
      const r = panel.getBoundingClientRect();
      drag = true;
      sx = e.clientX;
      sy = e.clientY;
      ox = r.left;
      oy = r.top;
      panel.style.left = r.left + 'px';
      panel.style.top = r.top + 'px';
      panel.style.right = 'auto';
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!drag) return;
      const w = Math.min(panel.offsetWidth || 200, 180);
      const h = Math.min(panel.offsetHeight || 40, 40);
      panel.style.left = clamp(ox + e.clientX - sx, 0, Math.max(0, window.innerWidth - w)) + 'px';
      panel.style.top = clamp(oy + e.clientY - sy, 0, Math.max(0, window.innerHeight - h)) + 'px';
    });
    const stop = () => {
      if (!drag) return;
      drag = false;
      try {
        GM_setValue(K_POS, JSON.stringify({
          left: parseInt(panel.style.left, 10) || 0,
          top: parseInt(panel.style.top, 10) || 0,
        }));
      } catch (e) {}
    };
    window.addEventListener('mouseup', stop);
    window.addEventListener('blur', stop);

    try {
      const saved = JSON.parse(GM_getValue(K_POS, '') || 'null');
      if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
        panel.style.left = clamp(saved.left, 0, Math.max(0, window.innerWidth - 180)) + 'px';
        panel.style.top = clamp(saved.top, 0, Math.max(0, window.innerHeight - 40)) + 'px';
        panel.style.right = 'auto';
      }
    } catch (e) {}
  })();
  document.documentElement.appendChild(panel);
  refreshStatus();
  sys('就绪。只有页面内容会发给模型。');
  setInterval(videoTick, 600);
  setInterval(() => { updateChainUI(); updateButtons(); if (chainOn() && !currentVideo()) chainOpenNext(); }, 3000);
  setInterval(autoAdvanceTick, 400);
  setInterval(captureBriefOnce, 1200);
  setTimeout(captureBriefOnce, 600);
  setTimeout(updateButtons, 800);
  }

  // 只在真正的答题页挂面板。
  // 判据顺序：先排除列表/课程页，再看"有没有一道题的痕迹"（一题也算）。
  // 页面上有没有"提交"按钮（叶子节点、有尺寸、文字很短）。
  // 只有真正在作答的页面才有，课程页/作业列表/章节/考试列表都没有。
  function hasSubmitBar() {
    const cands = document.querySelectorAll('a, button, span, div, input[type=button], input[type=submit]');
    for (let i = 0; i < cands.length; i++) {
      const el = cands[i];
      if (el.tagName !== 'BUTTON' && el.children.length > 0) continue;
      let t = el.tagName === 'INPUT' ? el.value : el.textContent;
      t = String(t || '').trim();
      if (!t || t.length > 8) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.width > 300) continue;
      if (/^提交(作业|试卷)?$/.test(t) || t === '交卷' || /^Submit$/i.test(t)) return true;
    }
    return false;
  }

  // 跨同源 iframe 找 video（很多课件播放器藏在框里）
  function deepVideos() {
    const out = [];
    const walk = (doc, depth) => {
      if (!doc || depth > 3) return;
      try {
        Array.prototype.forEach.call(doc.querySelectorAll('video'), (v) => out.push(v));
        Array.prototype.forEach.call(doc.querySelectorAll('iframe'), (f) => {
          try { if (f.contentDocument) walk(f.contentDocument, depth + 1); } catch (e) {}
        });
      } catch (e) {}
    };
    walk(document, 0);
    return out;
  }

  function hasPlayer() {
    if (deepVideos().length) return true;
    try {
      if (document.querySelector('.vjs-tech, .prism-player, .dplayer, video-js, .plyr, #player, .player, .video-js')) return true;
    } catch (e) {}
    const frames = Array.from(document.querySelectorAll('iframe'));
    return frames.some((f) => /player|video|vod|media|mp4|courseware/i.test(f.src || ''));
  }

  function hasLearnRows() {
    try {
      const list = document.querySelectorAll('a,button');
      for (let i = 0; i < list.length; i++) {
        const t = String(list[i].textContent || '').trim();
        if (t === '继续学习' || t === '开始学习') return true;
      }
    } catch (e) {}
    return false;
  }

  function hasQuestions() {
    // 判据：有"提交"按钮 = 作答页；有大视频 = 播放页（需要倍速/连播控制）。
    const u = location.href;
    if (/\/work\/list|studentcourse|chapter\/list/i.test(u)) return false;
    // 优学院：只在下列页面挂载，登录页、课程列表首页不弹
    if (/ulearning\.cn$/i.test(location.hostname)) {
      // 课件栏 / 专题页 / 作业写作页
      if (/\/course\/textbook/i.test(u)) return hasLearnRows() || hasSubmitBar() || hasPlayer();
      if (/\/learnCourse\/|\/selfwork\/|stuWriting|\/work\/dowork|exam/i.test(u)) return true;
      return hasSubmitBar() || hasPlayer();
    }
    return hasSubmitBar() || hasPlayer();
  }

  // 学习页把自己的 URL 存成模板，课件栏据此自己拼地址打开（避免多窗口）
  if (/\/learnCourse\//i.test(location.href)) {
    try {
      // 学习页的 returnUrl 里带着课件栏的 courseId，用它对每门课分别记模板
      let key = '';
      const mm = /returnUrl=([^&]+)/.exec(location.href);
      if (mm) {
        const dec = decodeURIComponent(mm[1]);
        const mm2 = /courseId=(\d+)/.exec(dec);
        if (mm2) key = mm2[1];
      }
      const tpl = location.href.replace(/chapterId=\d+/, 'chapterId=__ID__');
      if (key) {
        if (GM_getValue('dsh_learn_tpl_' + key, '') !== tpl) {
          GM_setValue('dsh_learn_tpl_' + key, tpl);
          console.log('[dsh-ai] 已记录课程 ' + key + ' 的学习页模板');
        }
      } else if (GM_getValue('dsh_learn_tpl', '') !== tpl) {
        GM_setValue('dsh_learn_tpl', tpl);
      }
    } catch (e) {}
  }

  let mounted = false;
  function mountOnce() {
    if (mounted) return;
    mounted = true;
    mount();
  }

  (async () => {
    const forced = /#dsh/i.test(location.href);
    if (forced) { mountOnce(); return; }
    // 课件页/SPA 往往是点进去才渲染播放器，所以多等一会儿（60 秒）
    for (let i = 0; i < 75; i++) {
      if (hasQuestions()) break;
      await sleep(800);
    }
    if (!hasQuestions()) {
      console.log('[dsh-ai] 暂未发现答题区或播放器。地址后加 #dsh 可强制显示面板。');
      return;
    }
    mountOnce();
  })();

  // 播放一旦开始，说明肯定是播放页，立刻补挂面板
  document.addEventListener('play', () => { if (!mounted) mountOnce(); }, true);
})();
