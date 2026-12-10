const VERSION = '2.5.0';
const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/2.16.105/';
const DEFAULT_MODEL = 'gemini-flash-latest';

/* ---------- helpers ---------- */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const todayStr = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const parseD = s => { if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return null; const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const daysTo = s => { const d = parseD(s); if (!d) return null; return Math.round((d - parseD(todayStr())) / 864e5); };
const fmtD = s => { const d = parseD(s); return d ? d.getDate() + '/' + (d.getMonth() + 1) : '—'; };
// Arabic number agreement
const days = k => k === 1 ? 'يوم واحد' : k === 2 ? 'يومين' : k <= 10 ? k + ' أيام' : k + ' يوماً';
const nBills = n => n === 1 ? 'بوليصة واحدة' : n === 2 ? 'بوليصتان' : n <= 10 ? n + ' بوالص' : n + ' بوليصة';
const v2 = (n, one, two) => n === 2 ? two : one;
const newId = () => 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const clean = o => JSON.parse(JSON.stringify(o));
const toast = m => { const t = $('#toast'); t.textContent = m; t.classList.add('on'); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('on'), 3200); };
const show = id => { $(id).hidden = false; document.body.style.overflow = 'hidden'; };
const hide = id => { $(id).hidden = true; if ($$('.ov:not([hidden])').length === 0) document.body.style.overflow = ''; };
const blobToB64 = b => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1]); r.onerror = no; r.readAsDataURL(b); });
const blobToURL = b => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = no; r.readAsDataURL(b); });
const lsGet = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch (e) { } };

let bills = [], filter = 'active', editing = null, store = null, settings = {}, syncState = 'load';
const userName = () => (settings.name || '').trim();
const ya = () => userName() ? ' يا ' + userName() : '';

/* ---------- store: Google Sheet through Apps Script ---------- */
// Every change shows on screen at once, is kept on the phone, and is sent to the sheet in the background.
// The private link carries the script address and the secret key after "#", so they never reach any server log.
// They stay in the address, so "Add to Home Screen" keeps them too.
function readCfg() {
  const h = new URLSearchParams(location.hash.slice(1));
  if (h.get('u') && h.get('k')) lsSet('dafter-cfg', JSON.stringify({ u: h.get('u'), k: h.get('k') }));
  try { return JSON.parse(lsGet('dafter-cfg') || 'null'); } catch (e) { return null; }
}
const CFG = readCfg();
function sheetStore() {
  // A weak connection can hang for minutes, so every request gives up after a while (reading and photos get longer).
  const run = async (fn, ...a) => {
    const ctl = new AbortController(), slow = /read|File/.test(fn);
    const timer = setTimeout(() => ctl.abort(), slow ? 100000 : 40000);
    try {
      const r = await fetch(CFG.u, { method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ fn: fn.replace(/^api_/, ''), k: CFG.k, a }) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (j.err) { if (j.err === 'الرابط غير صحيح') badLink(); const er = new Error(j.err); er.server = true; throw er; }
      return j.v;
    } catch (e) { if (e.name === 'AbortError') throw new Error('انقطع الاتصال أو كان بطيئاً جداً'); throw e; }
    finally { clearTimeout(timer); }
  };
  const QK = 'dafter-queue', CK = 'dafter-cache';
  let cb = null, local = [], queue = [], busy = false, online = true, changes = 0;
  try { local = JSON.parse(lsGet(CK) || '[]'); queue = JSON.parse(lsGet(QK) || '[]'); } catch (e) { }
  const save = () => { lsSet(CK, JSON.stringify(local)); lsSet(QK, JSON.stringify(queue)); };
  const emit = () => cb && !gone() && cb(local, { pending: queue.length > 0, offline: !online });
  const s = { kind: 'sheet', sheetUrl: '' };
  let firstSettings;
  const settingsReady = new Promise(r => { firstSettings = r; });
  async function flush() {
    if (busy || !queue.length) return;
    busy = true;
    try {
      while (queue.length) {
        const item = queue[0], [fn, arg] = item; let v;
        try { v = await run(fn, arg); }
        catch (e) {
          // The sheet answered but refused this change (not a connection problem): after 3 refusals it is dropped, so it cannot block the others.
          if (!e.server || /lock|timeout|limit|service|busy/i.test(e.message)) throw e;
          item[2] = (item[2] || 0) + 1; console.error(e);
          if (item[2] < 3) throw e;
          queue.shift(); save(); continue;
        }
        queue.shift();
        // The sheet already had this bill number (saved twice, or from another phone): drop the extra copy here too.
        if (fn === 'api_put' && v === 'dup') { local = local.filter(b => b.id !== arg.id); if (arg.fileId) queue.push(['api_delFile', arg.fileId]); if (s.onDup) s.onDup(arg); setTimeout(() => { if (!queue.length) refresh(); }, 500); }
        save(); online = true; emit();
      }
    } catch (e) { console.error(e); online = false; emit(); setTimeout(flush, 15000); }
    finally { busy = false; }
  }
  async function refresh() {
    try {
      const at = changes;
      const r = await run('api_list'); online = true; s.sheetUrl = r.sheetUrl || '';
      firstSettings(r.settings || {});
      // A change made while the list was on its way is newer than the list, so the list waits for the next refresh.
      if (!queue.length && at === changes) { local = r.bills; save(); }
      emit(); return r;
    } catch (e) { console.error(e); online = false; firstSettings(JSON.parse(lsGet('dafter-settings') || '{}')); emit(); }
  }
  const enqueue = (fn, arg) => { changes++; queue.push([fn, arg]); save(); emit(); flush(); };
  s.listen = f => {
    cb = f; emit(); refresh().then(flush);
    setInterval(() => { if (!document.hidden) { flush(); if (!queue.length) refresh(); } }, 60000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { flush(); if (!queue.length) refresh(); } });
    addEventListener('online', () => { flush(); });
  };
  s.put = b => { const i = local.findIndex(x => x.id === b.id); if (i < 0) local.push(b); else local[i] = b; enqueue('api_put', clean(b)); };
  s.del = id => { local = local.filter(b => b.id !== id); enqueue('api_del', id); };
  s.putFile = pages => run('api_putFile', pages);          // returns the Drive file ids
  s.getFile = ids => run('api_getFile', ids);
  s.delFile = ids => { if (ids) enqueue('api_delFile', ids); };
  s.getSettings = () => settingsReady;
  s.setSettings = v => { v = clean(v); delete v.geminiKey; lsSet('dafter-settings', JSON.stringify(v)); enqueue('api_setSettings', v); };
  s.setKey = key => run('api_setKey', key);
  s.read = (parts, testKey) => run('api_read', parts, testKey || '');
  return s;
}

/* ---------- filters ---------- */
// «تم التجريم» is the very last step: the bill leaves every list except its own, and after 20 days the app offers to delete it.
const open = b => b.delivery !== 'delivered' && !b.doneAt;
const CLEAN_DAYS = 20;
const addDays = n => { const d = new Date(); d.setDate(d.getDate() + n); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const dueClean = b => b.doneAt && -daysTo(b.doneAt) >= CLEAN_DAYS && (!b.keepUntil || daysTo(b.keepUntil) <= 0);
const isStale = b => !b.lastTracked || -daysTo(b.lastTracked) > 2;
const tests = {
  active: open,
  stale: b => open(b) && isStale(b) && !(daysTo(b.eta) !== null && daysTo(b.eta) < 0),
  week: b => { const n = daysTo(b.eta); return open(b) && n !== null && n >= 0 && n <= 7; },
  arrived: b => { const n = daysTo(b.eta); return open(b) && n !== null && n < 0; },
  arrnodo: b => { const n = daysTo(b.eta); return open(b) && n !== null && n <= 0 && (b.delivery || 'none') === 'none'; },
  collect: b => open(b) && b.freight === 'collect' && !b.freightPaid,
  nodo: b => open(b) && (b.delivery || 'none') === 'none',
  done: b => !open(b) && !b.doneAt,
  cleared: b => !!b.doneAt,
  all: () => true,
};
const TITLES = { active: 'البوالص الجارية', stale: 'تحتاج إلى متابعة موعد الوصول', week: 'تصل خلال ٧ أيام', arrived: 'وصلت', arrnodo: 'وصلت ولم يصدر إذن التسليم',
  collect: 'ناولون يُدفع عند الوصول ولم يُدفع بعد', nodo: 'لم يصدر إذن التسليم', done: 'تم استلامها', cleared: 'تم التجريم', all: 'كل البوالص' };

/* ---------- guidance ---------- */
const amountTxt = b => b.freightAmount ? ' (' + b.freightAmount + ' ' + (b.currency || '') + ')' : '';
function nextStep(b) {
  if (!open(b)) return '';
  const n = daysTo(b.eta);
  if (n === null) return 'أضف تاريخ الوصول المتوقع، أو اضغط «متابعة» لمعرفته من موقع الشركة.';
  if (n > 0) {
    if (!b.lastTracked) return 'تأكّد من موعد الوصول من موقع شركة الشحن: اضغط «متابعة» في الأسفل.';
    if (isStale(b)) return 'تابع موعد وصول الباخرة، فقد مضى أكثر من يومين على آخر متابعة.';
    const when = 'تصل الباخرة ' + (n === 1 ? 'غداً' : 'بعد ' + days(n)) + '.';
    return b.freight === 'collect' && !b.freightPaid ? when + ' جهّز الناولون' + amountTxt(b) + ' قبل وصولها.' : 'لا شيء مطلوب الآن. ' + when;
  }
  if (b.freight === 'collect' && !b.freightPaid) return 'ادفع الناولون' + amountTxt(b) + '، ثم اطلب إذن التسليم.';
  if ((b.delivery || 'none') === 'none') return 'اطلب إذن التسليم من الوكيل الملاحي.';
  return 'استلم البضاعة، ثم افتح البوليصة واختر «تم استلام البضاعة».';
}
function renderToday() {
  const box = $('#today');
  if (!bills.length) { box.hidden = true; return; }
  const items = [];
  const st = bills.filter(tests.stale).length, an = bills.filter(tests.arrnodo).length, co = bills.filter(tests.collect).length;
  if (an) items.push(['arrnodo', `${nBills(an)} ${v2(an, 'وصلت', 'وصلتا')} ولم يصدر إذن التسليم`]);
  if (co) items.push(['collect', `${nBills(co)} ${v2(co, 'تحتاج', 'تحتاجان')} إلى دفع الناولون`]);
  if (st) items.push(['stale', `${nBills(st)} ${v2(st, 'تحتاج', 'تحتاجان')} إلى متابعة موعد الوصول`]);
  box.hidden = false;
  box.innerHTML = '<h2>المطلوب اليوم</h2>' + (items.length
    ? items.map(([f, t]) => `<button class="todo" data-todo="${f}"><span>${esc(t)}</span><span class="arr">عرض ←</span></button>`).join('')
    : '<p class="calm">لا يوجد شيء عاجل اليوم. كل شيء على ما يرام ✓</p>');
}

function renderClean() {
  const box = $('#clean'), due = bills.filter(dueClean);
  box.hidden = !due.length; if (!due.length) return;
  box.innerHTML = '<h2>بوالص انتهت منذ ' + CLEAN_DAYS + ' يوماً</h2><p class="note">هل تريد حذفها؟ إن احتجت إليها بعد، اضغط «أبقِها».</p>'
    + due.map(b => `<div class="cl"><div><b class="ltr">${esc(b.bl)}</b><div class="who">${esc(b.consignee || '—')}</div></div><div class="clb"><button class="btn danger" data-cdel="${esc(b.id)}">احذفها</button><button class="btn ghost" data-keep="${esc(b.id)}">أبقِها</button></div></div>`).join('');
}

/* ---------- list ---------- */
function render() {
  $('#s-week').textContent = bills.filter(tests.week).length;
  $('#s-collect').textContent = bills.filter(tests.collect).length;
  $('#s-nodo').textContent = bills.filter(tests.nodo).length;
  $$('[data-f]').forEach(b => b.setAttribute('aria-pressed', b.dataset.f === filter));
  renderToday(); renderClean();
  const q = $('#q').value.trim().toLowerCase();
  let rows = q ? bills.filter(b => ['bl', 'vessel', 'consignee', 'shipper', 'containers', 'goods', 'line', 'notes', 'voyage', 'phone'].some(k => String(b[k] || '').toLowerCase().includes(q)))
    : bills.filter(tests[filter]);
  rows.sort((a, b) => (a.eta || '9999').localeCompare(b.eta || '9999'));
  $('#count').textContent = q ? `نتائج البحث: ${rows.length}` : `${TITLES[filter]}: ${rows.length}`;
  if (!rows.length) {
    $('#list').innerHTML = bills.length
      ? `<div class="empty">${q ? 'لم نجد بوليصة بهذا البحث. تأكّد من الرقم أو الاسم.' : 'لا توجد بوالص في هذا القسم.'}</div>`
      : `<div class="empty">أهلاً بك${esc(ya())}.<br>لا توجد بوالص بعد.<br>اضغط على الزر البرتقالي <b>«إضافة بوليصة»</b> في الأسفل،<br>ثم صوّر البوليصة الورقية.<br><br>وإذا وصلتك البوليصة على واتساب: افتحها هناك، ثم اضغط <b>«مشاركة»</b> واختر <b>«دفتر البوالص»</b>.</div>`;
    return;
  }
  $('#list').innerHTML = rows.map(b => {
    const n = daysTo(b.eta); let cls = '', big = '—', small = 'بلا تاريخ';
    if (b.doneAt) { cls = 'in'; big = '✓'; small = 'تم التجريم'; }
    else if (!open(b)) { cls = 'in'; big = '✓'; small = 'تم الاستلام'; }
    else if (n !== null) {
      small = fmtD(b.eta);
      if (n < 0) { cls = 'in'; big = 'وصلت'; small = 'منذ ' + days(-n); }
      else if (n === 0) { cls = 'soon'; big = 'اليوم'; }
      else if (n === 1) { cls = 'soon'; big = 'غداً'; }
      else { cls = n <= 7 ? 'soon' : ''; big = 'بعد ' + days(n); }
    }
    const fr = b.freight === 'prepaid' ? '<span class="tag ok">ناولون مدفوع مسبقاً</span>'
      : b.freight === 'collect' ? (b.freightPaid ? '<span class="tag ok">تم دفع الناولون</span>' : `<span class="tag warn">ناولون عند الوصول${b.freightAmount ? ': ' + esc(b.freightAmount) + ' ' + esc(b.currency || '') : ''}</span>`)
      : '<span class="tag">الناولون غير محدد</span>';
    const dl = b.delivery === 'issued' ? '<span class="tag ok">صدر إذن التسليم</span>' : !open(b) ? '' : '<span class="tag warn">لم يصدر إذن التسليم</span>';
    const ago = b.lastTracked ? -daysTo(b.lastTracked) : null;
    const seen = ago === null ? '<span class="seen old">لم تُتابَع بعد</span>' : ago <= 0 ? '<span class="seen">آخر متابعة: اليوم</span>'
      : `<span class="seen${ago > 2 ? ' old' : ''}">آخر متابعة: ${ago === 1 ? 'أمس' : 'منذ ' + days(ago)}</span>`;
    const c = carrierOf(b), ns = nextStep(b);
    const foot = (open(b) ? `<div class="foot">${seen}<button class="trk" data-trk="${esc(b.id)}">متابعة${c ? ' ' + esc(c.n) : ''}</button></div>` : '')
      + (b.doneAt ? `<div class="foot"><span class="seen">تم التجريم يوم ${esc(fmtD(b.doneAt))}</span><button class="trk" data-undo="${esc(b.id)}">تراجع</button></div>`
        : `<button class="clr" data-clr="${esc(b.id)}">✓ تم التجريم</button>`);
    return `<div class="bill" role="button" tabindex="0" data-id="${esc(b.id)}"><div class="top"><div><div class="bl">${esc(b.bl || 'بلا رقم')}</div><div class="who">${esc(b.consignee || '—')}${b.vessel ? ' · الباخرة ' + esc(b.vessel) : ''}</div></div><div class="eta ${cls}"><b>${esc(big)}</b>${esc(small)}</div></div><div class="tags">${fr}${dl}${b.qty ? '<span class="tag">' + esc(b.qty) + '</span>' : ''}${b.fileId ? '<span class="tag">مرفق</span>' : ''}</div>${ns ? `<div class="next"><b>الخطوة التالية:</b> ${esc(ns)}</div>` : ''}${foot}</div>`;
  }).join('');
}

function renderHello() {
  const h = new Date().getHours();
  $('#hello').textContent = (h < 12 ? 'صباح الخير' : 'مساء الخير') + ya();
}
function renderSync() {
  const el = $('#sync'), t = $('#syncTxt');
  el.className = 'sync';
  if (store && store.kind === 'local') { el.classList.add('wait'); t.textContent = 'محفوظ على هذا الجهاز'; return; }
  if (!navigator.onLine) { el.classList.add('off'); t.textContent = 'لا يوجد إنترنت. التعديلات محفوظة، وستُرفع عند عودة الاتصال.'; return; }
  if (syncState === 'offline') { el.classList.add('off'); t.textContent = 'تعذّر الوصول إلى الجدول. التعديلات محفوظة على الهاتف، وستُرفع تلقائياً.'; return; }
  if (syncState === 'pending') { el.classList.add('wait'); t.textContent = 'جارٍ الحفظ…'; return; }
  if (syncState === 'load') { t.textContent = 'جارٍ التحميل…'; return; }
  t.textContent = 'كل شيء محفوظ ✓';
}
addEventListener('online', renderSync); addEventListener('offline', renderSync);
function applyFont() { document.body.classList.toggle('big', settings.font === 'big'); }
if (lsGet('dafter-font') === 'big') document.body.classList.add('big');

/* ---------- reading the bill (Gemini) ---------- */
let pdfReady = null;
function loadScript(src) { return new Promise((ok, no) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = no; document.head.appendChild(s); }); }
function getPdf() {
  if (!pdfReady) pdfReady = loadScript(PDFJS + 'pdf.min.js').then(() => { window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.js'; return window.pdfjsLib; })
    .catch(e => { pdfReady = null; throw e; });
  return pdfReady;
}
// Keep every page under ~650 KB, so saving the photos stays quick on a weak connection.
async function canvasBlob(c, limit = 650000) {
  for (const q of limit < 650000 ? [.6, .5, .4] : [.72, .55, .4]) { const b = await new Promise(r => c.toBlob(r, 'image/jpeg', q)); if (b.size < limit) return b; }
  const s = document.createElement('canvas'); s.width = Math.round(c.width * .7); s.height = Math.round(c.height * .7);
  s.getContext('2d').drawImage(c, 0, 0, s.width, s.height); return new Promise(r => s.toBlob(r, 'image/jpeg', .5));
}
async function imageToJpeg(file, max = 1600, limit) {
  let src;
  try { src = await createImageBitmap(file); }
  catch (e) { src = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = URL.createObjectURL(file); }); }
  const w = src.width || src.naturalWidth, h = src.height || src.naturalHeight, k = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas'); c.width = Math.round(w * k); c.height = Math.round(h * k);
  const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(src, 0, 0, c.width, c.height);
  return canvasBlob(c, limit);
}
// What is sent to be read must be small, so it travels fast on a weak connection, and must keep every page:
// some bills write the freight on the second page. A small PDF goes as it is; a big one goes as small page pictures.
const toReadJpeg = b => imageToJpeg(b, 1400, 300000);
const SMALL_PDF = 400000;
async function pdfToImages(file, maxPages = 3) {
  const lib = await getPdf();
  const pdf = await lib.getDocument({ data: await file.arrayBuffer() }).promise; const out = [];
  for (let p = 1; p <= Math.min(maxPages, pdf.numPages); p++) {
    const page = await pdf.getPage(p); const v0 = page.getViewport({ scale: 1 });
    const v = page.getViewport({ scale: 1600 / Math.max(v0.width, v0.height) });
    const c = document.createElement('canvas'); c.width = v.width; c.height = v.height;
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: x, viewport: v }).promise; out.push(await canvasBlob(c));
  }
  return out;
}
const PROMPT = `هذه بوليصة شحن بحري (Bill of Lading)، قد تكون بالإنكليزية أو العربية، وقد تكون مصوّرة بالهاتف.
استخرج الحقول التالية وأعد JSON فقط بهذا الشكل:
{"bl":"رقم البوليصة B/L No","vessel":"اسم الباخرة","voyage":"رقم الرحلة","line":"الخط الملاحي/شركة الشحن","pol":"ميناء التحميل","pod":"ميناء التفريغ","consignee":"اسم المرسل إليه فقط، بلا العنوان والهاتف","shipper":"الشاحن","qty":"عدد الحاويات أو الطرود مع نوعها مثل 2x40HC","containers":"أرقام الحاويات مفصولة بفواصل","goods":"وصف البضاعة باختصار","eta":"تاريخ الوصول المتوقع بصيغة YYYY-MM-DD إن وُجد وإلا فارغ","freight":"prepaid أو collect أو فارغ","freightAmount":"مبلغ الناولون رقماً إن وُجد","currency":"عملة الناولون"}
قواعد: FREIGHT PREPAID = prepaid، FREIGHT COLLECT أو PAYABLE AT DESTINATION = collect. لا تخترع أي قيمة غير مكتوبة، اترك الحقل "". اكتب الأسماء كما هي مكتوبة، وضع مسافة بين الكلمات إذا كانت على سطرين.`;
const KEYS = ['bl', 'vessel', 'voyage', 'line', 'pol', 'pod', 'consignee', 'shipper', 'qty', 'containers', 'goods', 'eta', 'freight', 'freightAmount', 'currency'];

// Gemini is asked by the sheet, not by the phone: it works where Gemini is blocked, and the key never reaches the phone.
const gemini = (parts, testKey) => store.read(parts, testKey);
async function readBill(images, pdf) {
  const parts = [{ text: PROMPT }];
  if (pdf) parts.push({ inline_data: { mime_type: 'application/pdf', data: await blobToB64(pdf) } });
  else for (const im of images) parts.push({ inline_data: { mime_type: 'image/jpeg', data: await blobToB64(im) } });
  const txt = await gemini(parts);
  const m = txt.match(/\{[\s\S]*\}/); const v = m ? JSON.parse(m[0]) : {};
  const o = {}; for (const k of KEYS) { const x = v[k]; o[k] = x == null ? '' : String(x).trim(); }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.eta)) o.eta = '';
  o.freight = o.freight.toLowerCase(); if (!['prepaid', 'collect'].includes(o.freight)) o.freight = '';
  return o;
}

let pendingPages = null; // pages of the attachment being added, saved on "حفظ"
async function onFile(file) {
  if (!file) return;
  openForm({}, true);
  const me = editing, still = () => editing === me && !$('#dlg').hidden; // the form may be closed while the bill is read
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  const busy = t => { $('#busyTxt').textContent = t; $('#busy').hidden = false; };
  const canRead = settings.hasKey && navigator.onLine;
  const wrap = p => p.then(v => ({ v }), e => ({ e }));
  try {
    busy(canRead ? 'جارٍ قراءة البوليصة… انتظر قليلاً' : 'جارٍ تجهيز الملف…');
    // The reading starts as soon as the first page is ready, while the other pages are prepared for the attachment.
    let reading = null, images;
    if (isPdf) {
      if (canRead && file.size <= SMALL_PDF) reading = wrap(readBill(null, file)); // starts at once, while the pages are prepared
      images = await pdfToImages(file);
      if (canRead && !reading) reading = wrap(Promise.all(images.map(toReadJpeg)).then(readBill));
    } else {
      images = [await imageToJpeg(file)];
      if (canRead) reading = wrap(toReadJpeg(images[0]).then(b => readBill([b])));
    }
    const pages = await Promise.all(images.map(blobToURL));
    if (!still()) return;
    pendingPages = pages;
    if (editing.fileId && editing.fileId !== 'new' && !editing._oldFile) editing._oldFile = editing.fileId;
    editing.fileId = 'new'; editing.filePages = pendingPages.length; showFile();
    if (settings.hasKey) {
      if (!canRead) { $('#formHint').textContent = 'لا يوجد إنترنت الآن، لذلك لم تُقرأ البوليصة تلقائياً. اكتب رقم البوليصة على الأقل، ثم اضغط «حفظ».'; return; }
      busy('جارٍ قراءة البوليصة… انتظر قليلاً');
      let got;
      const r = await reading; if (r.e) throw r.e; got = r.v;
      if (!still()) return;
      fillForm(got, true);
      $('#formHint').textContent = 'قرأ التطبيق البوليصة. راجع المعلومات، وصحّح أي خطأ، ثم اضغط «حفظ» في الأسفل.';
      const dup = findDup(got.bl, editing.id);
      if (dup) warnDup(dup);
    } else $('#formHint').textContent = 'أُرفقت البوليصة. اكتب رقمها على الأقل، ثم اضغط «حفظ» في الأسفل.';
  } catch (e) {
    console.error(e);
    if (!still()) return;
    $('#formHint').textContent = 'لم يتمكّن التطبيق من قراءة البوليصة هذه المرة. اكتب رقمها على الأقل، ثم اضغط «حفظ».';
  } finally { if (editing === me) $('#busy').hidden = true; }
}

/* ---------- the same bill twice ---------- */
// Bill numbers are compared without spaces, dashes or letter case, so "MSCU 123-4" and "mscu1234" are the same bill.
const blKey = s => String(s || '').toUpperCase().replace(/[\s\-_./]/g, '');
const findDup = (bl, id) => { const k = blKey(bl); return k ? bills.find(x => blKey(x.bl) === k && x.id !== id) : null; };
function warnDup(dup) {
  ask('هذه البوليصة محفوظة من قبل' + ya(), 'رقمها ⁦' + dup.bl + '⁩' +(dup.consignee ? '، لصاحب البضاعة ' + dup.consignee : '') + '. لا حاجة إلى حفظها مرة ثانية.',
    'افتح البوليصة المحفوظة', 'إلغاء', false,
    () => { pendingPages = null; hide('#dlg'); openForm(dup); },
    () => { pendingPages = null; hide('#dlg'); });
}
// One clear question that stays on screen until a button is pressed.
let askYesFn = null, askNoFn = null;
function ask(title, sub, yes, no, danger, onYes, onNo) {
  $('#askTxt').textContent = title; $('#askSub').textContent = sub || '';
  $('#askYes').textContent = yes; $('#askNo').textContent = no;
  $('#askYes').className = 'btn ' + (danger ? 'danger' : 'primary');
  askYesFn = onYes; askNoFn = onNo || null; show('#ask');
}

/* ---------- form ---------- */
const F = $('#form');
function setSeg(k, v) {
  $$(`.seg[data-k="${k}"] button`).forEach(b => b.setAttribute('aria-pressed', b.dataset.v === (v || '')));
  editing[k] = v || '';
  $('#frRow').hidden = !editing.freight;
  $('#paidRow').hidden = editing.freight !== 'collect';
}
function fillForm(o, onlyIfFound) {
  for (const k of KEYS.concat(['notes', 'phone'])) {
    if (k === 'freight') continue; const el = F.elements[k]; if (!el) continue;
    if (onlyIfFound) { if (o[k]) el.value = o[k]; } else el.value = o[k] || '';
  }
  if (o.freight || !onlyIfFound) setSeg('freight', o.freight || '');
}
function showFile() {
  $('#fileRow').hidden = !editing.fileId;
  $('#fileTxt').textContent = editing.filePages > 1 ? `البوليصة مرفقة (${editing.filePages} صفحات)` : 'البوليصة مرفقة';
}
function openForm(b, fromFile) {
  editing = Object.assign({ id: '', delivery: 'none', freight: '' }, b); pendingPages = null; F.reset();
  $('#dlgTitle').textContent = b.id ? 'تعديل البوليصة' : 'بوليصة جديدة';
  $('#formHint').textContent = b.id ? 'عدّل ما تريد، ثم اضغط «حفظ» في الأسفل.' : fromFile ? '' : 'اكتب رقم البوليصة على الأقل، ثم اضغط «حفظ» في الأسفل. يمكنك إكمال الباقي لاحقاً.';
  $('#delBtn').hidden = !b.id; $('#shareBtn').hidden = !b.id; $('#busy').hidden = true;
  fillForm(editing, false); F.elements.freightPaid.checked = !!editing.freightPaid;
  setSeg('freight', editing.freight); setSeg('delivery', editing.delivery || 'none'); showFile();
  show('#dlg'); F.scrollTop = 0;
  if (!fromFile && !b.id) setTimeout(() => F.elements.bl.focus(), 50);
}
$$('.seg[data-k]').forEach(s => s.addEventListener('click', e => { const b = e.target.closest('button'); if (b) setSeg(s.dataset.k, b.dataset.v); }));
F.addEventListener('submit', async e => {
  e.preventDefault();
  if (!$('#busy').hidden) { toast('انتظر قليلاً حتى تنتهي القراءة'); return; }
  const o = Object.assign({}, editing);
  for (const k of KEYS.concat(['notes', 'phone'])) if (k !== 'freight') o[k] = F.elements[k].value.trim();
  o.bl = o.bl.toUpperCase().replace(/\s+/g, '');
  o.freightPaid = o.freight === 'collect' && F.elements.freightPaid.checked;
  if (!o.bl) { toast('اكتب رقم البوليصة أولاً'); F.elements.bl.focus(); return; }
  const dup = findDup(o.bl, o.id); if (dup) { warnDup(dup); return; }
  if (saving) return;
  const isNew = !o.id, now = Date.now(); if (isNew) { o.id = newId(); o.createdAt = now; } o.updatedAt = now;
  // Saving a photo takes a few seconds; the button stays locked so a second tap cannot save the bill twice.
  saving = true; $('#saveBtn').disabled = true; $('#saveBtn').textContent = 'جارٍ الحفظ…';
  try {
  if (pendingPages) { try { toast('جارٍ حفظ صورة البوليصة…'); o.fileId = await store.putFile(pendingPages); o.filePages = pendingPages.length; if (!o.fileId) throw new Error('no file'); } catch (err) { toast('تعذّر حفظ الملف المرفق، وحُفظت البوليصة بدونه'); delete o.fileId; delete o.filePages; } }
  if (editing._oldFile && editing._oldFile !== o.fileId) store.delFile(editing._oldFile);
  delete o._oldFile;
  store.put(o); hide('#dlg'); toast(isNew ? 'تم حفظ البوليصة بنجاح' + ya() + ' ✓' : 'تم حفظ التعديلات ✓');
  } finally { saving = false; $('#saveBtn').disabled = false; $('#saveBtn').textContent = 'حفظ'; }
});
let saving = false;
$('#cancelBtn').onclick = () => hide('#dlg');
$('#rmFile').onclick = () => { if (!editing._oldFile && !pendingPages) editing._oldFile = editing.fileId; delete editing.fileId; delete editing.filePages; pendingPages = null; showFile(); };
$('#viewFile').onclick = async () => {
  $('#vPages').innerHTML = '<p class="note">جارٍ الفتح…</p>'; show('#viewer');
  try {
    const pages = pendingPages || await store.getFile(editing.fileId);
    $('#vPages').innerHTML = pages.length ? '' : '<p class="note">لم يصل الملف إلى هذا الهاتف بعد. حاول لاحقاً مع اتصال بالإنترنت.</p>';
    pages.forEach(src => { if (/^data:image\/jpeg;base64,/.test(src)) { const i = new Image(); i.src = src; i.alt = 'صفحة من البوليصة'; $('#vPages').appendChild(i); } });
  } catch (e) { $('#vPages').innerHTML = '<p class="note">تعذّر فتح الملف. تأكّد من الاتصال بالإنترنت.</p>'; }
};
$('#vClose').onclick = () => hide('#viewer');
$('#delBtn').onclick = () => ask('هل تريد حذف البوليصة ⁦' + (editing.bl || '') + '⁩؟', 'لا يمكن استرجاعها بعد الحذف.', 'نعم، احذف', 'لا، تراجع', true,
  () => { if (editing.fileId) store.delFile(editing.fileId); store.del(editing.id); hide('#dlg'); toast('تم حذف البوليصة'); });
$('#askNo').onclick = () => { hide('#ask'); const f = askNoFn; askNoFn = askYesFn = null; if (f) f(); };
$('#askYes').onclick = () => { hide('#ask'); const f = askYesFn; askNoFn = askYesFn = null; if (f) f(); };

/* ---------- share ---------- */
function billText(b) {
  const fr = b.freight === 'prepaid' ? 'مدفوع مسبقاً' : b.freight === 'collect' ? ('يُدفع عند الوصول' + amountTxt(b) + (b.freightPaid ? '، وقد دُفع' : '')) : 'غير محدد';
  const dl = b.delivery === 'issued' ? 'صدر إذن التسليم' : b.delivery === 'delivered' ? 'تم استلام البضاعة' : 'لم يصدر إذن التسليم بعد';
  return [`بوليصة رقم: ${b.bl}`, b.consignee && `صاحب البضاعة: ${b.consignee}`, b.vessel && `الباخرة: ${b.vessel}${b.voyage ? ' / ' + b.voyage : ''}`,
    b.eta && `موعد الوصول المتوقع: ${b.eta}`, b.qty && `الحاويات: ${b.qty}`, b.containers && `أرقام الحاويات: ${b.containers}`, `الناولون: ${fr}`, `التسليم: ${dl}`].filter(Boolean).join('\n');
}
async function shareText(t) {
  if (navigator.share) { try { await navigator.share({ text: t }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  window.open('https://wa.me/?text=' + encodeURIComponent(t), '_blank');
}
$('#shareBtn').onclick = () => shareText(billText(Object.assign({}, editing, { bl: F.elements.bl.value || editing.bl })));

/* ---------- tracking ---------- */
const CARRIERS = [
  { k: 'cma', n: 'CMA CGM', p: ['CMDU', 'CMAU', 'APLU', 'ANNU', 'CNCU', 'CMA'], m: /cma|cgm|\bapl\b|\banl\b/i, u: x => 'https://www.cma-cgm.com/ebusiness/tracking/search?SearchBy=BL&Reference=' + x },
  { k: 'msc', n: 'MSC', p: ['MEDU', 'MSCU', 'MSDU', 'MSMU', 'MSC'], m: /\bmsc\b|mediterranean/i, u: x => 'https://www.msc.com/en/track-a-shipment?agencyPath=msc&trackingNumber=' + x },
  { k: 'maersk', n: 'Maersk', p: ['MAEU', 'MSKU', 'MRKU', 'MRSU', 'SUDU', 'SEAU'], m: /maersk|hamburg s/i, u: x => 'https://www.maersk.com/tracking/' + x },
  { k: 'hapag', n: 'Hapag-Lloyd', p: ['HLCU', 'HLXU', 'HLBU'], m: /hapag/i, u: x => 'https://www.hapag-lloyd.com/en/online-business/track/track-by-booking-solution.html?blno=' + x },
  { k: 'cosco', n: 'COSCO', p: ['COSU', 'CBHU', 'CSNU', 'CCLU'], m: /cosco/i, u: x => 'https://elines.coscoshipping.com/ebusiness/cargoTracking?trackingType=BILLOFLADING&number=' + x },
  { k: 'zim', n: 'ZIM', p: ['ZIMU'], m: /\bzim\b/i, u: x => 'https://www.zim.com/tools/track-a-shipment?consnumber=' + x },
  { k: 'one', n: 'ONE', p: ['ONEY', 'ONEU'], m: /ocean network|\bone\b/i, u: () => 'https://ecomm.one-line.com/one-ecom/manage-shipment/cargo-tracking' },
  { k: 'evergreen', n: 'Evergreen', p: ['EGLV', 'EISU', 'EMCU'], m: /evergreen/i, u: () => 'https://ct.shipmentlink.com/servlet/TDB1_CargoTracking.do' },
  { k: 'oocl', n: 'OOCL', p: ['OOLU', 'OOCU'], m: /oocl|orient overseas/i, u: () => 'https://www.oocl.com/eng/ourservices/eservices/cargotracking/Pages/cargotracking.aspx' },
];
function carrierOf(b) {
  if (b.carrier) { const c = CARRIERS.find(x => x.k === b.carrier); if (c) return c; }
  const bl = String(b.bl || '').toUpperCase().trim();
  for (const c of CARRIERS) if (c.p.some(p => bl.startsWith(p))) return c; // B/L number first
  const conts = String(b.containers || '').split(/[\s,;]+/).map(s => s.toUpperCase().trim()).filter(Boolean);
  for (const c of CARRIERS) if (conts.some(s => c.p.some(p => s.startsWith(p)))) return c;
  for (const c of CARRIERS) if (c.m.test(b.line || '')) return c;
  return null;
}
let tb = null, tNum = '', tCar = null;
function trkRender() {
  const conts = String(tb.containers || '').split(/[\s,;]+/).filter(Boolean);
  const opts = [{ v: tb.bl, l: 'برقم البوليصة' }].concat(conts.slice(0, 1).map(c => ({ v: c, l: 'برقم الحاوية' })));
  if (!opts.some(o => o.v === tNum)) tNum = tb.bl;
  $('#tBy').innerHTML = opts.length > 1 ? opts.map(o => `<button type="button" data-v="${esc(o.v)}" aria-pressed="${o.v === tNum}">${esc(o.l)}</button>`).join('') : '';
  $('#tNum').textContent = tNum;
  $('#tCarrierNote').textContent = tCar ? 'شركة الشحن: ' + tCar.n + '. إن كانت غير صحيحة، اختر الشركة الصحيحة:' : 'اختر شركة الشحن من القائمة:';
  $('#tCarriers').innerHTML = CARRIERS.map(c => `<button type="button" data-k="${c.k}" aria-pressed="${!!tCar && tCar.k === c.k}">${c.n}</button>`).join('');
  const g = $('#tGo');
  if (tCar) { g.href = tCar.u(encodeURIComponent(tNum)); g.textContent = 'نسخ الرقم وفتح موقع ' + tCar.n; g.classList.remove('dis'); }
  else { g.removeAttribute('href'); g.textContent = 'اختر شركة الشحن أولاً'; g.classList.add('dis'); }
}
function openTrk(b) { tb = b; tNum = b.bl; tCar = carrierOf(b); $('#tEta').value = b.eta || ''; $('#tNext').hidden = filter !== 'stale'; trkRender(); show('#trk'); }
$('#tBy').addEventListener('click', e => { const x = e.target.closest('button'); if (x) { tNum = x.dataset.v; trkRender(); } });
$('#tCarriers').addEventListener('click', e => { const x = e.target.closest('button'); if (x) { tCar = CARRIERS.find(c => c.k === x.dataset.k); trkRender(); } });
$('#tGo').addEventListener('click', e => {
  if (!tCar) { e.preventDefault(); toast('اختر شركة الشحن أولاً'); return; }
  try { navigator.clipboard.writeText(tNum).then(() => toast('تم نسخ الرقم ✓'), () => {}); } catch (err) { }
});
function trkSave() {
  const eta = $('#tEta').value || tb.eta || '';
  const o = Object.assign({}, tb, { eta, lastTracked: todayStr(), updatedAt: Date.now() });
  if (tCar) o.carrier = tCar.k;
  if (eta !== (tb.eta || '')) o.notes = ((tb.notes ? tb.notes + '\n' : '') + 'تغيّر موعد الوصول من ' + (tb.eta || '—') + ' إلى ' + eta + ' (' + todayStr() + ')').trim();
  store.put(o); return o;
}
$('#tSave').onclick = () => { trkSave(); hide('#trk'); toast('تم حفظ المتابعة ✓'); };
$('#tNext').onclick = () => {
  const done = trkSave();
  const nx = bills.filter(tests.stale).filter(b => b.id !== done.id).sort((a, b) => (a.eta || '9999').localeCompare(b.eta || '9999'))[0];
  if (nx) { openTrk(nx); toast('تم الحفظ. هذه البوليصة التالية'); } else { hide('#trk'); toast('أحسنت' + ya() + '، انتهت متابعة كل البوالص ✓'); }
};
$('#tClose').onclick = () => hide('#trk');

/* ---------- list events ---------- */
$('#list').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.classList.contains('bill')) e.target.click(); });
$('#list').addEventListener('click', e => {
  const byId = el => bills.find(x => x.id === el.dataset.clr || x.id === el.dataset.undo);
  const cl = e.target.closest('[data-clr]');
  if (cl) { const b = byId(cl); if (b) ask('هل انتهى العمل على هذه البوليصة؟', 'رقمها ⁦' + b.bl + '⁩. ستنتقل إلى قسم «تم التجريم».', 'نعم، انتهت', 'لا', false,
    () => { store.put(Object.assign({}, b, { doneAt: todayStr(), keepUntil: '', updatedAt: Date.now() })); toast('نُقلت البوليصة إلى «تم التجريم» ✓'); }); return; }
  const un = e.target.closest('[data-undo]');
  if (un) { const b = byId(un); if (b) { store.put(Object.assign({}, b, { doneAt: '', keepUntil: '', updatedAt: Date.now() })); toast('أُعيدت البوليصة إلى البوالص الجارية'); } return; }
  const t = e.target.closest('[data-trk]');
  if (t) { const b = bills.find(x => x.id === t.dataset.trk); if (b) openTrk(b); return; }
  const c = e.target.closest('.bill'); if (!c) return;
  const b = bills.find(x => x.id === c.dataset.id); if (b) openForm(b);
});
const setFilter = f => { filter = f; $('#q').value = ''; render(); $('#count').scrollIntoView({ behavior: 'smooth', block: 'start' }); };
$$('[data-f]').forEach(b => b.addEventListener('click', () => { filter = b.dataset.f; $('#q').value = ''; render(); if (b.classList.contains('stat')) $('#count').scrollIntoView({ behavior: 'smooth' }); }));
$('#clean').addEventListener('click', e => {
  const d = e.target.closest('[data-cdel]'), k = e.target.closest('[data-keep]');
  const b = bills.find(x => x.id === (d || k || {}).dataset?.[d ? 'cdel' : 'keep']); if (!b) return;
  if (k) { store.put(Object.assign({}, b, { keepUntil: addDays(CLEAN_DAYS), updatedAt: Date.now() })); toast('حسناً، سنذكّرك بها بعد ' + CLEAN_DAYS + ' يوماً'); return; }
  ask('هل تريد حذف البوليصة ⁦' + b.bl + '⁩ نهائياً؟', 'لن تعود بعد الحذف، ولا صورتها.', 'نعم، احذف', 'لا', true,
    () => { if (b.fileId) store.delFile(b.fileId); store.del(b.id); toast('تم حذف البوليصة'); });
});
$('#today').addEventListener('click', e => { const t = e.target.closest('[data-todo]'); if (t) setFilter(t.dataset.todo); });
$('#q').addEventListener('input', render);
$('#upBtn').onclick = () => $('#file').click();
$('#addBtn').onclick = () => openForm({});
$('#file').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; onFile(f); });
$$('.ov').forEach(o => o.addEventListener('click', e => { if (e.target === o && !['dlg', 'nameDlg'].includes(o.id)) hide('#' + o.id); }));
$('#helpBtn').onclick = () => show('#help');
$('#hClose').onclick = () => hide('#help');

/* ---------- name ---------- */
function askName() {
  const g = store.user && store.user.displayName ? store.user.displayName.split(/\s+/)[0] : '';
  $('#nameIn').value = g; show('#nameDlg'); setTimeout(() => $('#nameIn').focus(), 50);
}
$('#nameSave').onclick = () => {
  const n = $('#nameIn').value.trim(); if (!n) { toast('اكتب اسمك من فضلك'); return; }
  settings = Object.assign({}, settings, { name: n }); store.setSettings(settings); hide('#nameDlg'); renderHello(); render();
  toast('أهلاً وسهلاً يا ' + n); openShared();
};

/* ---------- settings, export, import ---------- */
function renderFontSeg() { $$('#fontSeg button').forEach(b => b.setAttribute('aria-pressed', b.dataset.v === (settings.font || 'normal'))); }
$('#setBtn').onclick = () => {
  $('#sName').value = userName();
  $('#sEmail').value = settings.email || '';
  $('#openSheet').hidden = !store.sheetUrl;
  $('#gKey').value = ''; $('#gKey').placeholder = settings.hasKey ? 'المفتاح محفوظ ✓' : 'AIza…'; $('#gModel').value = settings.model || DEFAULT_MODEL;
  $('#ver').textContent = 'الإصدار ' + VERSION; renderFontSeg(); renderInstall(); show('#settings');
};
$('#sClose').onclick = () => {
  const n = $('#sName').value.trim();
  const em = $('#sEmail').value.trim();
  if (em && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) { toast('البريد غير صحيح. تأكّد منه، ثم اضغط «إغلاق».'); $('#sEmail').focus(); return; }
  const ch = {};
  if (n && n !== userName()) ch.name = n;
  if (em !== (settings.email || '')) ch.email = em;
  if (Object.keys(ch).length) { settings = Object.assign({}, settings, ch); store.setSettings(settings); renderHello(); render(); if (ch.email) toast('سيصل التنبيه اليومي إلى ' + em + ' ✓'); }
  hide('#settings');
};
$('#fontSeg').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  settings = Object.assign({}, settings, { font: b.dataset.v }); store.setSettings(settings); lsSet('dafter-font', b.dataset.v); applyFont(); renderFontSeg();
});
$('#openSheet').onclick = () => window.open(store.sheetUrl, '_blank');
$('#gSave').onclick = async () => {
  const key = $('#gKey').value.trim(), model = $('#gModel').value.trim() || DEFAULT_MODEL;
  if (model !== (settings.model || DEFAULT_MODEL)) { settings = Object.assign({}, settings, { model }); store.setSettings(settings); }
  if (!key) { toast(settings.hasKey ? 'المفتاح محفوظ من قبل ✓' : 'الصق المفتاح أولاً'); return; }
  $('#gSave').disabled = true;
  try { await store.setKey(key); settings = Object.assign({}, settings, { hasKey: true }); lsSet('dafter-settings', JSON.stringify(settings)); $('#gKey').value = ''; $('#gKey').placeholder = 'المفتاح محفوظ ✓'; toast('تم حفظ المفتاح ✓'); }
  catch (e) { toast(navigator.onLine ? 'لم يُحفظ المفتاح: ' + String(e.message).slice(0, 80) : 'لا يوجد إنترنت الآن. جرّب بعد قليل.'); }
  finally { $('#gSave').disabled = false; }
};
$('#gTest').onclick = async () => {
  const key = $('#gKey').value.trim();
  if (!key && !settings.hasKey) { toast('الصق المفتاح أولاً'); return; }
  $('#gTest').disabled = true; $('#gTest').textContent = 'جارٍ التجربة…';
  try { await gemini([{ text: 'Reply with JSON {"ok":true}' }], key); toast(key ? 'المفتاح يعمل ✓ اضغط «حفظ المفتاح»' : 'المفتاح المحفوظ يعمل ✓'); }
  catch (e) { toast('المفتاح لا يعمل: ' + String(e.message).slice(0, 90)); }
  finally { $('#gTest').disabled = false; $('#gTest').textContent = 'تجربة المفتاح'; }
};
/* ---------- install ---------- */
let deferredInstall = null;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredInstall = e; renderInstall(); });
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function renderInstall() {
  const t = $('#installTxt'), b = $('#installBtn');
  b.hidden = !deferredInstall || standalone();
  t.textContent = standalone() ? 'التطبيق مثبّت على الهاتف ✓'
    : isIOS() ? 'في متصفح Safari: اضغط على زر المشاركة (المربع الذي يخرج منه سهم)، ثم اختر «إضافة إلى الشاشة الرئيسية».'
    : deferredInstall ? 'اضغط على الزر في الأسفل، فيُضاف التطبيق إلى الشاشة الرئيسية.'
    : 'في متصفح Chrome: اضغط على النقاط الثلاث في الأعلى، ثم اختر «إضافة إلى الشاشة الرئيسية».';
}
$('#installBtn').onclick = async () => { if (!deferredInstall) return; deferredInstall.prompt(); await deferredInstall.userChoice.catch(() => {}); deferredInstall = null; renderInstall(); };
function banners() {
  const show1 = !standalone() && lsGet('dafter-install-x') !== '1';
  $('#banners').innerHTML = show1 ? `<div class="banner"><span>${isIOS() ? 'لفتح التطبيق بسهولة كل مرة: اضغط على زر المشاركة في Safari، ثم «إضافة إلى الشاشة الرئيسية».' : 'لفتح التطبيق بسهولة كل مرة: افتح الإعدادات ⚙ واتبع خطوات «إضافة التطبيق إلى الشاشة».'}</span><button data-x="install">حسناً</button></div>` : '';
}
$('#banners').addEventListener('click', e => { if (e.target.dataset.x === 'install') { lsSet('dafter-install-x', '1'); banners(); } });

/* ---------- a file shared from WhatsApp ---------- */
// The service worker keeps the shared PDF or photo; here it opens in the add form and is read at once.
async function openShared() {
  if (new URLSearchParams(location.search).get('shared') !== '1') return;
  history.replaceState(null, '', location.pathname);
  try {
    const c = await caches.open('dafter-share'); const r = await c.match('shared-file');
    if (!r) { toast('لم يصل الملف. افتحه في واتساب، ثم اضغط «مشاركة» مرة أخرى.'); return; }
    const blob = await r.blob(); await c.delete('shared-file');
    const name = decodeURIComponent(r.headers.get('x-name') || 'bill');
    onFile(new File([blob], name, { type: blob.type || (/.pdf$/i.test(name) ? 'application/pdf' : 'image/jpeg') }));
  } catch (e) { console.error(e); toast('لم يُفتح الملف. اضغط «إضافة بوليصة» واختره.'); }
}

/* ---------- start ---------- */
// true once the wrong-link screen has replaced the app
const gone = () => !document.getElementById('app');
function badLink() {
  try { localStorage.removeItem('dafter-cfg'); } catch (e) { }
  document.body.innerHTML = '<div class="nolink"><h1>دفتر البوالص</h1><p>افتح التطبيق من الرابط الخاص الذي وصلك.</p><p class="small">إن كان الرابط قديماً، اطلب الرابط الجديد.</p></div>';
}
(() => {
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => { });
  const okUrl = u => /^https:\/\/script\.google\.com\/.+\/exec$/.test(u) || (location.hostname === 'localhost' && /^http:\/\/localhost:\d+\/exec$/.test(u));
  if (!CFG || !okUrl(CFG.u)) { badLink(); return; }
  $('#fabNote').hidden = isIOS();
  store = sheetStore();
  store.onDup = b => toast('البوليصة ⁦' + b.bl + '⁩ كانت محفوظة من قبل، فلم تُحفظ مرة ثانية');
  $('#app').hidden = false; banners(); syncState = 'load'; renderHello(); renderSync();
  store.listen((list, meta) => { bills = list; syncState = meta.offline ? 'offline' : meta.pending ? 'pending' : 'ok'; render(); renderSync(); });
  store.getSettings().then(s => {
    if (gone()) return;
    settings = s || {}; lsSet('dafter-settings', JSON.stringify(settings)); applyFont(); lsSet('dafter-font', settings.font || 'normal'); renderHello(); render();
    if (!userName()) askName(); else openShared();
  });
})();
