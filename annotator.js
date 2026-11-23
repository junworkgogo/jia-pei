'use strict';
// 圖片標註（2026-11-23 取代疊圖比對）
// 上傳原圖 → 拖曳框出空間 → 選空間名稱 → 下載原尺寸 PNG＋複製 AI 說明。圖片只在瀏覽器內處理，不上傳、不存檔。
// 操作：拖曳空白處或方框內部＝新增方框（可畫在其他方框裡）；拖曳邊線或標籤＝移動；拖曳角點＝調整大小；
//       點方框＝修改；滾輪／雙指＝縮放；空白鍵、滑鼠中鍵、「移動畫布」按鈕、雙指＝拖動畫布。
// 標籤大小以原圖像素計算，畫面上看到的就是匯出 PNG 的樣子。
(() => {
  const $ = id => document.getElementById(id);
  const dialog = $('annotator'), editor = $('ann-editor'), copyDialog = $('ann-copy-dialog');
  const stage = $('ann-stage'), canvas = $('ann-canvas'), ctx = canvas.getContext('2d');
  const PRESETS = ['客廳', '餐廳', '廚房', '主臥', '次臥', '浴室', '陽台', '衣櫃', '收納櫃', '玄關', '樓梯', '其他'];
  const PALETTE = ['#194bea', '#be2365', '#007a62', '#8f3ac8', '#a34c00'];
  const FONT = '"PingFang TC","Noto Sans TC","Microsoft JhengHei",sans-serif';
  const MIN_ZOOM = 0.02, MAX_ZOOM = 12;
  const coarse = window.matchMedia ? matchMedia('(pointer: coarse)') : { matches: false };

  let image = null, imgW = 0, imgH = 0, filename = '', loadTicket = 0;
  let boxes = [], selected = null, hovered = null, pending = null, past = [], future = [];
  let zoom = 1, ox = 0, oy = 0, needsFit = false, frame = 0;
  let gesture = null, spaceDown = false, panMode = false;
  const pointers = new Map(), labels = new Map();

  const clone = x => JSON.parse(JSON.stringify(x));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const byId = id => boxes.find(b => b.id === id);
  const colorOf = b => PALETTE[boxes.indexOf(b) % PALETTE.length];
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
  const status = text => { $('ann-status').textContent = text; };
  const corners = b => [[b.x, b.y], [b.x + b.w, b.y], [b.x, b.y + b.h], [b.x + b.w, b.y + b.h]];

  function checkpoint() { past.push(clone(boxes)); if (past.length > 100) past.shift(); future = []; }

  // ---------- 繪製（座標一律是原圖像素） ----------
  function metrics() { const m = Math.min(imgW, imgH); return { line: Math.max(2, m / 450), font: Math.max(14, m / 45) }; }

  function wrap(c, text, maxWidth) {
    const rows = [];
    for (const para of String(text).split('\n')) {
      let row = '';
      for (const ch of para) {
        if (row && c.measureText(row + ch).width > maxWidth) { rows.push(row); row = ch; } else row += ch;
      }
      rows.push(row);
    }
    return rows;
  }

  // 標籤：編號＋名稱一行、補充說明在下方；寬度跟著方框（至少約 10 個字），放在方框上緣外側，放不下就放進方框內
  const layoutCache = new Map();
  function labelLayout(c, b, i) {
    const key = `${imgW}x${imgH}|${i}|${Math.round(b.w)}|${b.name}|${b.note}`;
    if (layoutCache.has(key)) return { ...layoutCache.get(key) };
    if (layoutCache.size > 500) layoutCache.clear();
    let size = Math.min(metrics().font, Math.max(6, imgH / 8)), L;
    for (let attempt = 0; attempt < 14; attempt++) {
      const pad = size * 0.4, lh = size * 1.4, noteSize = size * 0.86, noteLh = noteSize * 1.45;
      const maxW = Math.max(size * 2, Math.min(imgW - pad * 2, Math.max(b.w - pad * 2, size * 10)));
      c.font = `600 ${size}px ${FONT}`;
      const title = wrap(c, `${i + 1}. ${b.name}`, maxW);
      let widest = Math.max(...title.map(t => c.measureText(t).width));
      let note = [];
      if (b.note) {
        c.font = `400 ${noteSize}px ${FONT}`;
        note = wrap(c, b.note, maxW);
        widest = Math.max(widest, ...note.map(t => c.measureText(t).width));
      }
      const w = Math.min(imgW, widest + pad * 2), h = title.length * lh + note.length * noteLh + pad * 2;
      L = { w, h, size, pad, lh, noteSize, noteLh, title, note };
      if (h <= imgH * 0.6 || size <= 6) break;
      size *= 0.85;
    }
    layoutCache.set(key, L);
    return { ...L };
  }

  // 標籤位置：依序試「框上緣外側 → 框內左上 → 框下緣外側 → 右側對應位置」，避開前面已放好的標籤
  function layoutLabels(c) {
    const placed = [];
    const overlap = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    return boxes.map((b, i) => {
      const L = labelLayout(c, b, i), right = b.x + b.w - L.w;
      const spots = [[b.x, b.y - L.h], [b.x, b.y], [b.x, b.y + b.h], [right, b.y - L.h], [right, b.y], [b.x, b.y + b.h - L.h], [right, b.y + b.h]]
        .filter(([, y], k) => k !== 0 && k !== 3 || y >= 0)
        .map(([x, y]) => ({ x: clamp(x, 0, Math.max(0, imgW - L.w)), y: clamp(y, 0, Math.max(0, imgH - L.h)) }));
      let best = spots[0], bestCost = Infinity;
      for (const s of spots) {
        const cost = placed.reduce((sum, p) => sum + overlap({ ...s, w: L.w, h: L.h }, p), 0);
        if (cost < bestCost) { best = s; bestCost = cost; }
        if (cost === 0) break;
      }
      L.x = best.x; L.y = best.y; placed.push(L);
      return L;
    });
  }

  function paintBox(c, b, i) {
    const color = PALETTE[i % PALETTE.length], { line } = metrics();
    c.save();
    c.fillStyle = color + '14';
    c.fillRect(b.x, b.y, b.w, b.h);
    c.strokeStyle = color; c.lineWidth = line; c.setLineDash([]);
    c.strokeRect(b.x, b.y, b.w, b.h);
    c.restore();
  }
  function paintLabel(c, b, i, L) {
    const color = PALETTE[i % PALETTE.length];
    c.save();
    c.fillStyle = color; c.fillRect(L.x, L.y, L.w, L.h);
    c.textBaseline = 'middle'; c.fillStyle = '#fff';
    c.font = `600 ${L.size}px ${FONT}`;
    L.title.forEach((t, j) => c.fillText(t, L.x + L.pad, L.y + L.pad + j * L.lh + L.lh / 2));
    if (L.note.length) {
      const top = L.y + L.pad + L.title.length * L.lh;
      c.font = `400 ${L.noteSize}px ${FONT}`; c.fillStyle = 'rgba(255,255,255,.94)';
      L.note.forEach((t, j) => c.fillText(t, L.x + L.pad, top + j * L.noteLh + L.noteLh / 2));
    }
    c.restore();
  }
  // 先畫全部方框、再畫全部標籤，標籤不會被後面的方框蓋住
  function paintAll(c) {
    const Ls = layoutLabels(c);
    boxes.forEach((b, i) => paintBox(c, b, i));
    boxes.forEach((b, i) => paintLabel(c, b, i, Ls[i]));
    return Ls;
  }

  // 選取與滑過時的角點（只在畫面上顯示，不會出現在匯出圖）
  function paintHandles(b, strong) {
    const s = 1 / zoom, r = (coarse.matches ? 7 : 5) * s;
    ctx.save();
    ctx.lineWidth = 1.5 * s; ctx.strokeStyle = strong ? '#111' : colorOf(b);
    ctx.setLineDash([5 * s, 4 * s]); ctx.strokeRect(b.x, b.y, b.w, b.h); ctx.setLineDash([]);
    for (const [x, y] of corners(b)) { ctx.fillStyle = '#fff'; ctx.fillRect(x - r, y - r, r * 2, r * 2); ctx.strokeRect(x - r, y - r, r * 2, r * 2); }
    ctx.restore();
  }

  function draw() {
    frame = 0;
    const dpr = window.devicePixelRatio || 1, w = stage.clientWidth, h = stage.clientHeight;
    if (!w || !h) return;
    const cw = Math.round(w * dpr), ch = Math.round(h * dpr);
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!image) return;
    ctx.translate(ox, oy); ctx.scale(zoom, zoom);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, 0, 0, imgW, imgH);
    labels.clear();
    paintAll(ctx).forEach((L, i) => labels.set(boxes[i].id, L));
    const hov = hovered !== selected ? byId(hovered) : null, sel = byId(selected);
    if (hov) paintHandles(hov, false);
    if (sel) paintHandles(sel, true);
    if (pending) {
      ctx.save(); ctx.strokeStyle = '#194bea'; ctx.lineWidth = 2 / zoom; ctx.setLineDash([6 / zoom, 4 / zoom]);
      ctx.fillStyle = '#194bea14'; ctx.fillRect(pending.x, pending.y, pending.w, pending.h);
      ctx.strokeRect(pending.x, pending.y, pending.w, pending.h); ctx.restore();
    }
  }
  const requestDraw = () => { if (!frame) frame = requestAnimationFrame(draw); };

  // ---------- 側欄與按鈕狀態 ----------
  function renderList() {
    $('ann-list').replaceChildren(...boxes.map((b, i) => {
      const item = document.createElement('button');
      item.type = 'button'; item.className = 'ann-item'; item.setAttribute('aria-pressed', String(b.id === selected));
      const title = document.createElement('strong'), dot = document.createElement('i');
      dot.className = 'ann-dot'; dot.style.background = PALETTE[i % PALETTE.length]; dot.setAttribute('aria-hidden', 'true');
      title.append(dot, `${i + 1}. ${b.name}`); item.append(title);
      if (b.note) { const note = document.createElement('span'); note.textContent = b.note; item.append(note); }
      item.addEventListener('click', () => { selected = b.id; update(); edit(b); });
      return item;
    }));
  }

  function update() {
    $('ann-count').textContent = boxes.length;
    $('ann-list-empty').hidden = boxes.length > 0;
    $('ann-empty').hidden = !!image;
    $('ann-undo').disabled = !past.length;
    $('ann-redo').disabled = !future.length;
    for (const id of ['ann-minus', 'ann-plus', 'ann-fit', 'ann-export', 'ann-pan']) $(id).disabled = !image;
    $('ann-copy').disabled = !boxes.length;
    $('ann-pan').setAttribute('aria-pressed', String(panMode));
    $('ann-zoom').textContent = Math.round(zoom * 100) + '%';
    renderList();
    setCursor();
    draw();
  }

  function setCursor(c) { canvas.style.cursor = c || (!image ? 'pointer' : (spaceDown || panMode) ? 'grab' : 'crosshair'); }

  function setHint() {
    $('ann-hint').textContent = coarse.matches
      ? '單指拖曳新增方框（可畫在其他方框裡）· 拖曳邊線或標籤移動 · 拖曳角點調整大小 · 點方框修改 · 雙指縮放、移動畫布'
      : '拖曳新增方框（可畫在其他方框裡）· 拖曳邊線或標籤移動 · 拖曳角點調整大小 · 點方框修改 · 滾輪縮放 · 按住空白鍵或用「移動畫布」拖動';
  }

  // ---------- 縮放與畫布位置 ----------
  function fit() {
    if (!image) return;
    const w = stage.clientWidth, h = stage.clientHeight;
    if (w <= 32 || h <= 32) { needsFit = true; return; }
    needsFit = false;
    const pad = w < 500 ? 12 : 24;
    zoom = clamp(Math.min((w - pad * 2) / imgW, (h - pad * 2) / imgH, 1), MIN_ZOOM, MAX_ZOOM);
    ox = (w - imgW * zoom) / 2; oy = (h - imgH * zoom) / 2;
    update();
  }

  function zoomAt(factor, x = stage.clientWidth / 2, y = stage.clientHeight / 2) {
    if (!image) return;
    const next = clamp(zoom * factor, MIN_ZOOM, MAX_ZOOM), ratio = next / zoom;
    ox = x - (x - ox) * ratio; oy = y - (y - oy) * ratio; zoom = next;
    $('ann-zoom').textContent = Math.round(zoom * 100) + '%';
    requestDraw();
  }

  // 螢幕座標 → 原圖座標（clampToImage=false 時給命中判斷用）
  function point(e, clampToImage = true) {
    const r = canvas.getBoundingClientRect();
    const x = (e.clientX - r.left - ox) / zoom, y = (e.clientY - r.top - oy) / zoom;
    return clampToImage ? { x: clamp(x, 0, imgW), y: clamp(y, 0, imgH) } : { x, y };
  }

  // 命中順序：角點 → 標籤 → 邊線 → 方框內部（取最小的那個）
  function hitTest(p, touch) {
    const tol = (touch ? 16 : 7) / zoom, ctol = (touch ? 22 : 10) / zoom;
    const order = [...boxes].reverse(), sel = byId(selected);
    if (sel) { order.splice(order.indexOf(sel), 1); order.unshift(sel); }
    for (const b of order) {
      const corner = corners(b).findIndex(([x, y]) => Math.hypot(x - p.x, y - p.y) <= ctol);
      if (corner >= 0) return { box: b, mode: 'resize', corner };
    }
    for (const b of order) {
      const L = labels.get(b.id);
      if (L && p.x >= L.x && p.x <= L.x + L.w && p.y >= L.y && p.y <= L.y + L.h) return { box: b, mode: 'move' };
    }
    for (const b of order) {
      const near = p.x >= b.x - tol && p.x <= b.x + b.w + tol && p.y >= b.y - tol && p.y <= b.y + b.h + tol;
      if (near && (Math.abs(p.x - b.x) <= tol || Math.abs(p.x - b.x - b.w) <= tol || Math.abs(p.y - b.y) <= tol || Math.abs(p.y - b.y - b.h) <= tol)) return { box: b, mode: 'move' };
    }
    const inside = boxes.filter(b => p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h).sort((a, b) => a.w * a.h - b.w * b.h)[0];
    return inside ? { box: inside, mode: 'inside' } : null;
  }

  // ---------- 指標操作（滑鼠、觸控、觸控筆共用） ----------
  function cancelGesture() {
    const g = gesture;
    if (!g) return;
    gesture = null;
    if (g.before) boxes = g.before;
    if (g.mode === 'new') pending = null;
    update();
  }

  function pinchCenter() {
    const [a, b] = [...pointers.values()], r = canvas.getBoundingClientRect();
    return { x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top, d: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
  }
  function startPinch() {
    if (gesture && gesture.mode !== 'pinch') cancelGesture();
    const m = pinchCenter();
    gesture = { mode: 'pinch', dist: m.d, zoom, ix: (m.x - ox) / zoom, iy: (m.y - oy) / zoom };
  }
  function movePinch() {
    if (pointers.size < 2) return;
    const g = gesture, m = pinchCenter();
    zoom = clamp(g.zoom * m.d / g.dist, MIN_ZOOM, MAX_ZOOM);
    ox = m.x - g.ix * zoom; oy = m.y - g.iy * zoom;
    $('ann-zoom').textContent = Math.round(zoom * 100) + '%';
    requestDraw();
  }

  canvas.addEventListener('pointerdown', e => {
    if (!image) return;
    if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return;
    e.preventDefault();
    stage.focus({ preventScroll: true });
    try { canvas.setPointerCapture(e.pointerId); } catch { /* 部分瀏覽器在指標已離開時會丟錯，忽略即可 */ }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (e.pointerType === 'touch' && pointers.size >= 2) { startPinch(); return; }
    if (gesture) return;
    if (spaceDown || panMode || e.button === 1) {
      gesture = { mode: 'pan', id: e.pointerId, sx: e.clientX, sy: e.clientY, ox, oy };
      setCursor('grabbing');
      return;
    }
    const hit = hitTest(point(e, false), e.pointerType !== 'mouse');
    if (hit && hit.mode !== 'inside') {
      selected = hit.box.id;
      gesture = { mode: hit.mode, id: e.pointerId, boxId: hit.box.id, corner: hit.corner, start: point(e), original: clone(hit.box), before: clone(boxes), sx: e.clientX, sy: e.clientY, moved: false };
    } else {
      const p = point(e);
      gesture = { mode: 'new', id: e.pointerId, start: p, sx: e.clientX, sy: e.clientY, moved: false, inside: hit ? hit.box.id : null };
      pending = { id: uid(), x: p.x, y: p.y, w: 0, h: 0 };
    }
    update();
  });

  canvas.addEventListener('pointermove', e => {
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture;
    if (!g) { if (image && e.pointerType === 'mouse') hover(e); return; }
    if (g.mode === 'pinch') { movePinch(); return; }
    if (e.pointerId !== g.id) return;
    if (g.mode === 'pan') { ox = g.ox + e.clientX - g.sx; oy = g.oy + e.clientY - g.sy; requestDraw(); return; }
    if (!g.moved && Math.hypot(e.clientX - g.sx, e.clientY - g.sy) < 4) return;
    g.moved = true;
    const p = point(e);
    if (g.mode === 'new') {
      pending.x = Math.min(p.x, g.start.x); pending.y = Math.min(p.y, g.start.y);
      pending.w = Math.abs(p.x - g.start.x); pending.h = Math.abs(p.y - g.start.y);
    } else {
      const b = byId(g.boxId), o = g.original;
      if (!b) return;
      if (g.mode === 'move') {
        b.x = clamp(o.x + p.x - g.start.x, 0, imgW - o.w);
        b.y = clamp(o.y + p.y - g.start.y, 0, imgH - o.h);
      } else {
        const anchor = corners(o)[3 - g.corner], min = Math.min(8 / zoom, imgW, imgH);
        b.w = Math.max(min, Math.abs(p.x - anchor[0])); b.h = Math.max(min, Math.abs(p.y - anchor[1]));
        b.x = clamp(p.x < anchor[0] ? anchor[0] - b.w : anchor[0], 0, imgW - b.w);
        b.y = clamp(p.y < anchor[1] ? anchor[1] - b.h : anchor[1], 0, imgH - b.h);
      }
    }
    requestDraw();
  });

  function hover(e) {
    if (spaceDown || panMode) { setCursor(); return; }
    const hit = hitTest(point(e, false), false);
    const id = hit && hit.mode !== 'inside' ? hit.box.id : null;
    setCursor(!hit || hit.mode === 'inside' ? 'crosshair' : hit.mode === 'move' ? 'move' : (hit.corner === 0 || hit.corner === 3 ? 'nwse-resize' : 'nesw-resize'));
    if (id !== hovered) { hovered = id; requestDraw(); }
  }

  function endPointer(e) {
    pointers.delete(e.pointerId);
    const g = gesture;
    if (!g) return;
    if (g.mode === 'pinch') { if (pointers.size < 2) gesture = null; update(); return; }
    if (e.pointerId !== g.id) return;
    gesture = null;
    if (g.mode === 'pan') { setCursor(); return; }
    if (g.mode === 'new') {
      if (g.moved && pending && pending.w * zoom >= 8 && pending.h * zoom >= 8) { update(); edit(pending, true); return; }
      pending = null;
      if (!g.moved && g.inside) { selected = g.inside; update(); edit(byId(g.inside)); return; }
      if (!g.moved) selected = null;
      update();
      if (g.moved) status('方框太小，請拖曳大一點的範圍。');
      return;
    }
    if (g.moved) {
      past.push(g.before); if (past.length > 100) past.shift(); future = [];
      update();
      status(g.mode === 'move' ? '已移動方框，可按「復原」退回。' : '已調整方框大小，可按「復原」退回。');
    } else { update(); edit(byId(g.boxId)); }
  }
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', e => { pointers.delete(e.pointerId); cancelGesture(); });
  canvas.addEventListener('lostpointercapture', e => {
    if (gesture && gesture.mode !== 'pinch' && gesture.id === e.pointerId) cancelGesture();
    pointers.delete(e.pointerId);
  });
  canvas.addEventListener('pointerleave', () => { if (hovered && !gesture) { hovered = null; requestDraw(); } });
  canvas.addEventListener('click', () => { if (!image) $('ann-file').click(); });

  stage.addEventListener('wheel', e => {
    if (!image) return;
    e.preventDefault();
    const r = stage.getBoundingClientRect();
    zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });

  // ---------- 載入圖片 ----------
  async function load(file) {
    if (!file) return;
    const ok = ['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || (!file.type && /\.(png|jpe?g|webp)$/i.test(file.name));
    if (!ok) { status('請選擇 PNG、JPG 或 WebP 圖片。'); $('ann-file').value = ''; return; }
    if (image && boxes.length && !confirm('更換原圖會清除目前的標註，確定要更換嗎？')) { $('ann-file').value = ''; return; }
    const ticket = ++loadTicket, url = URL.createObjectURL(file), next = new Image();
    status('圖片讀取中…');
    try {
      await new Promise((resolve, reject) => { next.onload = resolve; next.onerror = reject; next.src = url; });
      if (ticket !== loadTicket) return;
      if (!next.naturalWidth || !next.naturalHeight) throw new Error('empty image');
      cancelGesture();
      image = next; imgW = next.naturalWidth; imgH = next.naturalHeight;
      filename = file.name.replace(/\.[^.]+$/, '') || '圖片';
      boxes = []; past = []; future = []; selected = null; hovered = null; pending = null;
      fit(); update();
      status(`原圖 ${imgW} × ${imgH} px，可以直接拖曳框出空間。`);
    } catch {
      if (ticket === loadTicket) status('圖片讀取失敗，請換一張有效的 PNG、JPG 或 WebP。');
    } finally {
      URL.revokeObjectURL(url);
      $('ann-file').value = '';
    }
  }
  $('ann-file').addEventListener('change', e => load(e.target.files[0]));
  const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
  dialog.addEventListener('dragover', e => { if (!hasFiles(e)) return; e.preventDefault(); stage.classList.add('is-drop'); });
  dialog.addEventListener('dragleave', e => { if (!e.relatedTarget || !dialog.contains(e.relatedTarget)) stage.classList.remove('is-drop'); });
  dialog.addEventListener('drop', e => { if (!hasFiles(e)) return; e.preventDefault(); stage.classList.remove('is-drop'); load(e.dataTransfer.files[0]); });

  // ---------- 開關視窗 ----------
  $('open-annotator').addEventListener('click', () => {
    setHint();
    dialog.showModal();
    requestAnimationFrame(() => (image && needsFit ? fit() : update()));
  });
  $('ann-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { spaceDown = false; hovered = null; cancelGesture(); pointers.clear(); });
  new ResizeObserver(() => { if (dialog.open) (needsFit ? fit() : requestDraw()); }).observe(stage);

  // ---------- 名稱與補充說明 ----------
  for (const name of PRESETS) {
    const button = document.createElement('button');
    button.type = 'button'; button.textContent = name; button.dataset.name = name;
    button.addEventListener('click', () => {
      if (name === '其他') { $('ann-name').value = ''; markPreset(); $('ann-name').focus(); return; }
      saveEdit(name);
    });
    $('ann-presets').append(button);
  }
  function markPreset() {
    const v = $('ann-name').value.trim();
    for (const b of $('ann-presets').children) b.setAttribute('aria-pressed', String(b.dataset.name === v));
  }
  $('ann-name').addEventListener('input', markPreset);

  function edit(b, isNew = false) {
    if (!b) return;
    cancelGesture();
    pending = isNew ? b : null;
    if (!isNew) selected = b.id;
    $('ann-editor-title').textContent = isNew ? '這裡是什麼空間？' : '修改標註';
    $('ann-name').value = b.name || '';
    $('ann-note').value = b.note || '';
    $('ann-delete').hidden = isNew;
    markPreset();
    editor.showModal();
    if (!isNew && !coarse.matches) $('ann-name').focus();
    requestDraw();
  }

  function saveEdit(presetName) {
    const name = (presetName ?? $('ann-name').value).trim(), note = $('ann-note').value.trim();
    if (!name) { $('ann-name').focus(); return; }
    if (pending) {
      checkpoint();
      boxes.push({ id: pending.id, x: pending.x, y: pending.y, w: pending.w, h: pending.h, name, note });
      selected = pending.id; pending = null;
      status(`已新增「${name}」，可以直接框選下一個空間。`);
    } else {
      const b = byId(selected);
      if (b && (b.name !== name || b.note !== note)) { checkpoint(); b.name = name; b.note = note; }
      status('已更新標註。');
    }
    editor.close();
    update();
  }
  $('ann-edit-form').addEventListener('submit', e => { e.preventDefault(); saveEdit(); });
  $('ann-cancel').addEventListener('click', () => editor.close());
  editor.addEventListener('close', () => { pending = null; update(); stage.focus({ preventScroll: true }); });

  function removeSelected() {
    const b = byId(selected);
    if (!b) return;
    checkpoint();
    boxes = boxes.filter(x => x.id !== b.id); selected = null; hovered = null;
    update();
    status(`已刪除「${b.name}」，可按「復原」找回。`);
  }
  $('ann-delete').addEventListener('click', () => { removeSelected(); editor.close(); });

  // ---------- 復原／重做、縮放按鈕 ----------
  function keepSelection() { if (!byId(selected)) selected = null; if (!byId(hovered)) hovered = null; }
  function undo() { cancelGesture(); if (!past.length) return; future.push(clone(boxes)); boxes = past.pop(); keepSelection(); update(); status('已復原。'); }
  function redo() { cancelGesture(); if (!future.length) return; past.push(clone(boxes)); boxes = future.pop(); keepSelection(); update(); status('已重做。'); }
  $('ann-undo').addEventListener('click', undo);
  $('ann-redo').addEventListener('click', redo);
  $('ann-minus').addEventListener('click', () => zoomAt(1 / 1.25));
  $('ann-plus').addEventListener('click', () => zoomAt(1.25));
  $('ann-fit').addEventListener('click', fit);
  $('ann-pan').addEventListener('click', () => {
    panMode = !panMode; update();
    status(panMode ? '移動畫布：拖曳可移動圖片，再按一次「移動畫布」回到框選。' : '已回到框選，拖曳即可新增方框。');
  });

  window.addEventListener('keydown', e => {
    if (!dialog.open || editor.open || copyDialog.open || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
    if (e.code === 'Space' && e.target === stage) { e.preventDefault(); if (!spaceDown) { spaceDown = true; setCursor(); } return; }
    const mod = e.metaKey || e.ctrlKey, key = e.key.toLowerCase();
    if (mod && key === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
    if (mod && key === 'y') { e.preventDefault(); redo(); return; }
    if ((e.key === 'Delete' || e.key === 'Backspace') && byId(selected)) { e.preventDefault(); cancelGesture(); removeSelected(); }
  });
  window.addEventListener('keyup', e => { if (e.code === 'Space' && spaceDown) { spaceDown = false; setCursor(); } });
  window.addEventListener('blur', () => { spaceDown = false; cancelGesture(); pointers.clear(); });

  // ---------- 匯出與複製 ----------
  $('ann-export').addEventListener('click', () => {
    if (!image) return;
    cancelGesture();
    let out;
    try {
      out = document.createElement('canvas');
      out.width = imgW; out.height = imgH;
      const c = out.getContext('2d');
      c.drawImage(image, 0, 0, imgW, imgH);
      paintAll(c);
    } catch {
      status('匯出失敗，請確認圖片可以正常開啟，或縮小原圖後再試。');
      return;
    }
    status('正在產生 PNG…');
    out.toBlob(blob => {
      if (!blob) { status('匯出失敗：圖片太大，這個瀏覽器無法產生，請縮小原圖後再試。'); return; }
      const url = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = url; a.download = `${filename}-標註.png`;
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      status(`已下載標註 PNG（${out.width} × ${out.height} px，與原圖相同）。`);
    }, 'image/png');
  });

  function aiText() {
    return '【使用者已確認的圖片標註】\n原圖尺寸：' + imgW + ' × ' + imgH + ' px。座標以原圖左上角為原點。\n'
      + boxes.map((b, i) => `${i + 1}. ${b.name}｜左上 (${Math.round(b.x)}, ${Math.round(b.y)})，範圍 ${Math.round(b.w)} × ${Math.round(b.h)} px${b.note ? '\n補充：' + b.note : ''}`).join('\n\n')
      + '\n\n請依標註判讀空間，保留原圖格局與物件配置。彩色方框、編號及說明僅供判讀，生成圖片時請移除，不要轉成實體或裝飾。此說明搭配「完整咒語」及標註 PNG 一起使用。';
  }
  $('ann-copy').addEventListener('click', async () => {
    if (!image || !boxes.length) return;
    const text = aiText();
    try {
      await navigator.clipboard.writeText(text);
      status('已複製 AI 說明，請搭配完整咒語與標註 PNG 使用。');
    } catch {
      $('ann-copy-text').value = text;
      copyDialog.showModal();
      $('ann-copy-text').select();
    }
  });
  $('ann-copy-close').addEventListener('click', () => copyDialog.close());

  setHint();
  update();
})();
