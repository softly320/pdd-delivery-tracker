// ==UserScript==
// @name         핀둬둬 배송 정리
// @namespace    somo.pdd.delivery
// @version      1.10
// @description  핀둬둬 주문목록에서 버튼 하나로 모든 주문의 배송 단계를 표로 정리
// @match        https://mobile.yangkeduo.com/orders.html*
// @match        https://mobile.pinduoduo.com/orders.html*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      7customs.com
// @updateURL    https://raw.githubusercontent.com/softly320/pdd-delivery-tracker/main/pdd-delivery-tracker.user.js
// @downloadURL  https://raw.githubusercontent.com/softly320/pdd-delivery-tracker/main/pdd-delivery-tracker.user.js
// ==/UserScript==

(function () {
  'use strict';

  // ===== 설정 =====
  const DAYS = 60;            // 최근 며칠 주문까지 볼지
  const CACHE_MIN = 30;       // '배송 조회하기' 버튼을 눌렀을 때 몇 분 지난 결과만 다시 조회할지
  const AUTO_CACHE_HOURS = 3; // 자동 조회(페이지 열 때·패널 열 때)는 몇 시간 지난 결과만 다시 조회할지
  const DONE_CACHE_HOURS = 12; // 한국 도착 이후 단계는 자동 조회를 더 드물게
  const DELAY_MS = 500;       // 배송조회 사이 대기 시간(너무 빠르면 막힐 수 있음)
  const NEW_HOURS = 24;       // 단계가 바뀐 뒤 몇 시간 동안 '단계 바뀜' 표시를 할지
  const AUTO_CHECK = true;    // 주문 페이지를 열면 패널을 안 열어도 알아서 조회할지
  const CUSTOMS = true;       // 묶음 번호로 통관알리미(7customs.com) 통관 상태도 같이 볼지
  const CUSTOMS_MIN = 60;     // 통관 상태 자동 조회 간격(분) — 통관완료된 건은 12시간

  const STAGES = [
    { name: '발송 대기', desc: '판매자가 아직 안 보냄', color: '#9e9e9e' },
    { name: '중국 내 배송중', desc: '배송대행 창고로 가는 중', color: '#ff9800' },
    { name: '창고 입고', desc: '창고 도착, 아직 작업 전', color: '#fbc02d' },
    { name: '합포장 처리 중', desc: '창고에서 묶음 작업 중', color: '#cddc39' },
    { name: '패킹·출고', desc: '한국행 포장 완료', color: '#8bc34a' },
    { name: '통관항 이동', desc: '중국 항구로 이동·출항 준비', color: '#26a69a' },
    { name: '한국 도착·통관', desc: '한국 입항, 수입통관 중', color: '#1e88e5' },
    { name: '국내 택배 배송중', desc: '통관 완료, 국내 택배사에 넘어감', color: '#3949ab' },
    { name: '수령 완료', desc: '받은 주문', color: '#7e57c2' },
  ];

  const SHORT = ['대기', '중국', '입고', '합포장', '출고', '통관', '한국', '택배', '수령'];

  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const ORDERS = new Map();
  const CACHE_KEY = 'pddDeliveryCache_v4';
  const S = { WAIT: 0, CN: 1, WH: 2, PROC: 3, PACK: 4, PORT: 5, KR: 6, DLV: 7, DONE: 8 };
  let cache = {};
  try { cache = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'); } catch (e) {}
  const saveCache = () => { try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch (e) {} };
  // v1.5까지의 저장 결과 옮기기: 단계 번호가 하나 늘었고, 한국 도착 건은 다시 조회
  try {
    const old = localStorage.getItem('pddDeliveryCache_v3');
    if (old && !localStorage.getItem(CACHE_KEY)) {
      cache = JSON.parse(old);
      for (const v of Object.values(cache)) {
        if (v.stage >= 7) v.stage++;
        if (v.from >= 7) v.from++;
        if (v.stage >= S.PORT) v.ts = 0;
      }
      saveCache();
      localStorage.removeItem('pddDeliveryCache_v3');
    }
  } catch (e) {}
  const CUS_KEY = 'pddCustomsCache_v1';
  let cus = {};
  try { cus = JSON.parse(localStorage.getItem(CUS_KEY) || '{}'); } catch (e) {}
  const saveCus = () => { try { localStorage.setItem(CUS_KEY, JSON.stringify(cus)); } catch (e) {} };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ===== 주문 데이터 모으기 =====
  const g = (o, ...ks) => { for (const k of ks) { if (o && o[k] != null && o[k] !== '') return o[k]; } return undefined; };
  function norm(o) {
    const goods = g(o, 'orderGoods', 'order_goods') || [];
    const g0 = goods[0] || {};
    return {
      sn: g(o, 'orderSn', 'order_sn'),
      prompt: String(g(o, 'orderStatusPrompt', 'order_status_prompt') || ''),
      tn: String(g(o, 'trackingNumber', 'tracking_number') || ''),
      sid: String(g(o, 'shippingId', 'shipping_id') || ''),
      gid: String(g(g0, 'goodsId', 'goods_id') || ''),
      name: String(g(g0, 'goodsName', 'goods_name') || ''),
      spec: String(g(g0, 'spec') || ''),
      thumb: String(g(g0, 'thumbUrl', 'thumb_url', 'hdThumbUrl', 'hd_thumb_url') || ''),
      more: Math.max(0, goods.length - 1),
      time: Number(g(o, 'orderTime', 'order_time') || 0),
    };
  }
  function addOrders(list) {
    if (!Array.isArray(list)) return;
    list.flat(3).forEach((o) => {
      if (!o || typeof o !== 'object') return;
      const n = norm(o);
      if (n.sn) ORDERS.set(n.sn, Object.assign(ORDERS.get(n.sn) || {}, n));
    });
    updateFab();
    // 패널이 열려 있으면 새로 들어온 주문도 바로 표시하고 조회
    if (panel) render();
    if (panel || AUTO_CHECK) {
      clearTimeout(autoTimer);
      autoTimer = setTimeout(() => { if (!running) runCheck('auto'); }, 1500);
    }
  }
  let autoTimer = null;

  // 페이지가 주문목록을 더 불러올 때 같이 받아두기
  const oOpen = W.XMLHttpRequest.prototype.open;
  W.XMLHttpRequest.prototype.open = function (m, u) {
    if (/order_list/.test(String(u))) {
      this.addEventListener('load', function () {
        try { addOrders(JSON.parse(this.responseText).orders); } catch (e) {}
      });
    }
    return oOpen.apply(this, arguments);
  };
  const oFetch = W.fetch;
  W.fetch = function (u) {
    const p = oFetch.apply(this, arguments);
    if (/order_list/.test(String(u && u.url ? u.url : u))) {
      p.then((r) => r.clone().json()).then((j) => addOrders(j.orders)).catch(() => {});
    }
    return p;
  };

  // 주문목록 API를 직접 불러서 스크롤 없이 최근 주문 전부 가져오기 (20건씩, 직전 마지막 주문번호로 이어받기)
  let listLoading = null;
  function fetchOrderList() {
    if (listLoading) return listLoading;
    listLoading = (async () => {
      const cut = Date.now() / 1000 - DAYS * 86400;
      const uid = (document.cookie.match(/pdd_user_id=(\d+)/) || [])[1] || (W.rawData && W.rawData.ordersStore && W.rawData.ordersStore.uid) || '';
      const url = `/proxy/api/api/aristotle/order_list_v4${uid ? `?pdduid=${uid}` : ''}`;
      let offset = '', total = 0;
      for (let p = 0; p < 30; p++) {
        const body = { type: 'all', page: 1, origin_host_name: location.hostname, scene: 'order_list_h5', page_from: 0, front_env: 1, pay_front_supports: [], size: 20 };
        if (offset) body.offset = offset;
        const j = await oFetch.call(W, url, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json;charset=UTF-8' }, body: JSON.stringify(body) }).then((r) => r.json());
        const list = Array.isArray(j && j.orders) ? j.orders : [];
        if (!list.length) break;
        total += list.length;
        addOrders(list);
        msg(`주문 불러오는 중… ${ORDERS.size}건`);
        const last = list[list.length - 1];
        const oldest = Math.min(...list.map((o) => Number(o.order_time || o.orderTime || Infinity)));
        if (oldest < cut || !(last.order_sn || last.orderSn)) break;
        offset = `MO-01-${last.order_sn || last.orderSn}`;
        await sleep(300);
      }
      return total;
    })().finally(() => { listLoading = null; });
    return listLoading;
  }

  function readInitial() {
    try {
      const s = W.rawData && W.rawData.ordersStore;
      if (s) { addOrders(s.initOdersList); addOrders(s.orders); addOrders(s.currentList); }
    } catch (e) {}
  }

  // ===== 배송조회 =====
  function parseRawData(html) {
    const i = html.indexOf('window.rawData=');
    if (i < 0) throw new Error('배송 데이터를 찾지 못함');
    const s = html.indexOf('{', i);
    let d = 0, j = s;
    for (; j < html.length; j++) {
      const c = html[j];
      if (c === '"') { j++; while (j < html.length && html[j] !== '"') { if (html[j] === '\\') j++; j++; } continue; }
      if (c === '{') d++;
      else if (c === '}') { d--; if (!d) break; }
    }
    return JSON.parse(html.slice(s, j + 1));
  }
  async function fetchTraces(o) {
    const u = `/goods_express.html?tracking_number=${encodeURIComponent(o.tn)}&shipping_id=${encodeURIComponent(o.sid)}&order_sn=${encodeURIComponent(o.sn)}&goods_id=${encodeURIComponent(o.gid)}`;
    const html = await oFetch.call(W, u, { credentials: 'include' }).then((r) => r.text());
    const sh = (((parseRawData(html) || {}).store || {}).traceData || {}).shipping || {};
    let traces = Array.isArray(sh.traces) ? sh.traces.slice() : [];
    if (Array.isArray(sh.transferTraces)) traces = sh.transferTraces.filter((t) => t && t.info).concat(traces);
    const boxTn = String(sh.trackingNumber || o.tn);
    // 한국 국내 택배 — 통관 끝나고 택배사에 넘어간 기록(예: "HANJIN 집화 완료")에서 택배사 찾기
    let krTn = String(sh.transferTrackingNumber || '');
    let krShip = String(sh.transferShippingName || '');
    let krIdx = -1;
    traces.forEach((t, i) => { if (Number(t.segmentType || 0) !== 1 && RE.kr.test(String(t.info || ''))) krIdx = i; });
    const krLines = traces.filter((t, i) => Number(t.segmentType || 0) !== 1 && RE.dlv.test(String(t.info || '')) && (i < krIdx || COURIERS.some(([re]) => re.test(String(t.info || ''))))).map((t) => String(t.info || ''));
    if (!krShip) for (const l of krLines) { krShip = courierName(l); if (krShip) break; }
    if (krShip || krLines.length) {
      if (!krTn) { const m = krLines.join(' ').match(/(?<![\d-])\d{10,14}(?![\d-])/); if (m) krTn = m[0]; }
      // 따로 적힌 번호가 없으면 한국행 묶음 번호가 곧 국내 택배 송장번호
      if (!krTn && boxTn !== o.tn) krTn = boxTn;
    }
    return { traces, ship: sh.shippingName || '', tn: boxTn, krTn, krShip };
  }
  // 국내 택배사 (영어·한글·중국어 표기 모두) — 목록에 없는 택배사도 기록에 적힌 이름 그대로 보여줌
  const COURIERS = [
    [/HANJIN|한진|韩进/i, '한진택배'],
    [/\bCJ\b|CJ\s*(GLS|LOGISTICS|대한통운)|대한통운|大韩通运/i, 'CJ대한통운'],
    [/LOTTE|롯데|乐天/i, '롯데택배'],
    [/EPOST|K-?POST|KOREA\s*POST|POST\s*OFFICE|우체국|韩国邮政/i, '우체국택배'],
    [/LOGEN|로젠|罗珍/i, '로젠택배'],
    [/KDEXP|KYUNGDONG|경동/i, '경동택배'],
    [/ILYANG|일양/i, '일양로지스'],
    [/DAESIN|대신택배/i, '대신택배'],
    [/CVSNET|GS\s*POSTBOX|GS\s*편의점/i, 'GS편의점택배'],
    [/CU\s*POST|CU\s*편의점/i, 'CU편의점택배'],
    [/COUPANG|쿠팡/i, '쿠팡로지스틱스'],
  ];
  function courierName(s) {
    s = String(s || '');
    for (const [re, name] of COURIERS) if (re.test(s)) return name;
    // 국제우편은 "우편 분류 센터 집화" 처럼 시설 이름만 나옴 → 우체국 (이름 찾기에만 씀)
    if (/우편\s*(분류|집중|물류)|우편집중국|邮政(分拣|处理)/.test(s)) return '우체국택배';
    const k = s.split('|')[0];
    const m = k.match(/^\s*([A-Za-z가-힣][A-Za-z0-9가-힣 .&-]{1,20}?)\s*(택배)?\s*(집화|집하|인수|인계|접수)/) || s.match(/被\s*([^\s，,。]{2,20}?)\s*揽收/);
    return m ? m[1].trim() : '';
  }
  const shipName = (ship) => courierName(ship) || ship || '';
  function krLink(ship, tn) {
    tn = String(tn || '').trim();
    // 국제우편 번호(LP…CN, EZ…CN 등)는 우체국 국제우편 조회로 바로
    if (/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(tn)) return `https://service.epost.go.kr/trace.RetrieveEmsRigiTraceList.comm?POST_CODE=${encodeURIComponent(tn)}&displayHeader=N`;
    if (shipName(ship) === '우체국택배' && /^\d{13}$/.test(tn)) return `https://service.epost.go.kr/trace.RetrieveDomRigiTraceList.comm?sid1=${encodeURIComponent(tn)}&displayHeader=N`;
    return `https://search.naver.com/search.naver?query=${encodeURIComponent(`${shipName(ship) || '택배조회'} ${tn}`)}`;
  }

  const RE = {
    // 국내 택배사가 받아 간 뒤의 기록
    dlv: /집[화하](?!\s*(창고|센터|仓))|揽收|인수\s*완료|택배사\s*인계|배송\s*출발|배달\s*출발|배달\s*중|派送|配送中|배달\s*완료|(?<!운송\s?)배송\s*완료|已签收|签收/,
    got: /배달\s*완료|(?<!운송\s?)배송\s*완료|已签收|签收成功/,
    // 한국 도착·수입통관 (한국행 출항은 아직 '통관항 이동')
    kr: /到达韩国|抵达韩国|韩国清关(?!口岸)|入境清关|进口清关|한국\s*(도착|입항|통관(?!항))|통관항\s*도착|입항|수입\s*통관|국내\s*(택배|배송)/,
    port: /清关口岸|出口清关|中国清关|通关口岸|出港|离港|起飞|装船|开船|航班|통관항|출항|(?<!우)선적|수출\s*통관/,
    pack: /出库|准备发往韩国|集包完成|已打包|출고|패킹/,
    wh: /集运仓|已入库|물류센터/,
  };
  // 창고 구간 상태 코드 (배송조회 데이터의 status 값)
  const CODE = { SIGN: S.WH, INBOUND: S.WH, UNPACKING: S.PROC, FORWARD_PACK_OUT: S.PACK };
  function classify(traces) {
    let st = S.CN;
    // 택배 단어는 한국 도착보다 나중 기록이거나, 아는 국내 택배사 이름이 같이 있을 때만 믿기
    // (기록은 최신순 — 중국 창고의 '签收' 같은 옛 기록은 제외)
    let krIdx = -1;
    traces.forEach((t, i) => { if (Number(t.segmentType || 0) !== 1 && RE.kr.test(String(t.info || ''))) krIdx = i; });
    for (const [i, t] of traces.entries()) {
      const s = String(t.info || '');
      const seg = Number(t.segmentType || 0);
      const code = String(t.status || '');
      if (seg === 1) continue; // 중국 국내 택배 구간
      if (RE.dlv.test(s) && (i < krIdx || COURIERS.some(([re]) => re.test(s)))) { st = Math.max(st, RE.got.test(s) ? S.DONE : S.DLV); continue; }
      if (RE.kr.test(s) || seg >= 4) { st = Math.max(st, S.KR); continue; }
      // 창고 상태 코드가 있으면 문구보다 코드를 먼저 믿기
      if (CODE[code] != null) { st = Math.max(st, CODE[code]); continue; }
      if (seg === 3 || RE.port.test(s)) { st = Math.max(st, S.PORT); continue; }
      if (RE.pack.test(s)) st = Math.max(st, S.PACK);
      else if (/처리\s*중/.test(s)) st = Math.max(st, S.PROC);
      else if (RE.wh.test(s)) st = Math.max(st, S.WH);
    }
    return st;
  }
  function baseStage(o) {
    const p = o.prompt;
    if (/refund|cancel|退款|取消|关闭|closed|to pay|待付款/i.test(p)) return -1;
    if (/review|评价|complete|完成|交易成功|已签收|已收货|received/i.test(p)) return S.DONE;
    if (!o.tn) return S.WAIT;
    return null;
  }
  const shortInfo = (s) => { s = String(s || ''); const k = s.split('|')[0].trim(); return /[가-힣]/.test(k) ? k : s; };


  // ===== 통관알리미(7customs.com) =====
  const cusUrl = (n) => `https://7customs.com/customs/${new Date().getFullYear()}/hbl/${encodeURIComponent(n)}`;
  function gmGet(url) {
    return new Promise((res, rej) => {
      if (typeof GM_xmlhttpRequest !== 'function') return rej(new Error('GM 없음'));
      GM_xmlhttpRequest({ method: 'GET', url, timeout: 20000, onload: (r) => (r.status === 200 ? res(r.responseText) : rej(new Error('HTTP ' + r.status))), onerror: rej, ontimeout: rej });
    });
  }
  async function fetchCustoms(n) {
    const html = await gmGet(`https://7customs.com/api/tracking/${new Date().getFullYear()}/hbl/${encodeURIComponent(n)}?n=`);
    const d = new DOMParser().parseFromString(html, 'text/html');
    const tx = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');
    const card = d.querySelector('.rv-status');
    if (!card) return { name: '', step: -1 };
    const steps = [...d.querySelectorAll('.st3-step')].map((e) => ({ label: tx(e.querySelector('.st3-label')), sub: tx(e.querySelector('.st3-sub')), done: e.classList.contains('is-done'), cur: e.classList.contains('is-cur') }));
    let step = steps.findIndex((x) => x.cur);
    const arr = steps[0] && (steps[0].done || (step > 0)) ? steps[0].sub : '';
    const cls = (String(card.className).match(/\bst3-(?!band|name|track|step|dot|label|sub|id|k|body|form|field)[a-z-]+/) || [''])[0];
    // 국제우편(EMS 등)이면 우체국 진행 내역의 가장 최근 기록도 가져오기
    const post = !!d.querySelector('.ems-result');
    const day0 = d.querySelector('.rv-tl4-day');
    const row0 = day0 && day0.querySelector('.rv-tl4-row');
    let ev = '', evTime = '';
    if (row0) {
      ev = [tx(row0.querySelector('.rv-tl4-title')), tx(row0.querySelector('.rv-tl4-place'))].filter(Boolean).join(' · ');
      evTime = [(tx(day0.querySelector('.rv-tl4-date')).match(/\d+월\s*\d+일/) || [''])[0], tx(row0.querySelector('.rv-tl4-time'))].filter(Boolean).join(' ');
    }
    const got = post && /배달\s*완료|수령/.test(ev);
    return { name: tx(d.querySelector('.st3-name')), step, cls, arr, date: tx(d.querySelector('.ec-date')), pill: tx(d.querySelector('.ec-pill')), post, ev, evTime, got };
  }
  // 국제우편 번호(예: LP437583946CN, EZ819781402CN) — 한국에선 같은 번호로 우체국이 배달
  const isPostNo = (n) => /^[A-Z]{2}\d{9}[A-Z]{2}$/.test(String(n || ''));
  const postHandedOver = (n) => { const c = cus[n]; return !!(c && (c.post || isPostNo(n)) && c.step >= 3); };
  // 통관 단계: 0 도착 전 / 1 통관중 / 2 확인필요 / 3 통관완료
  const cusArrived = (c) => !!(c && c.step >= 1);
  const cusColor = (c) => (!c || !c.name ? '#999' : c.step >= 3 ? '#2e7d32' : c.step === 2 ? '#e53935' : c.step === 1 ? '#1e88e5' : '#888');
  const cusNew = (c) => !!(c && c.changedAt && Date.now() - c.changedAt < NEW_HOURS * 3600000);
  function boxNumbers() {
    const set = new Set();
    for (const o of recentOrders()) {
      const c = cache[o.sn];
      if (baseStage(o) !== null || !c || c.stage < S.PORT) continue;
      if (c.ctn && c.ctn !== o.tn) set.add(c.ctn);
    }
    return [...set];
  }
  async function checkCustoms(n) {
    const r = await fetchCustoms(n);
    const prev = cus[n] || {};
    let changedAt = prev.changedAt || 0;
    if (prev.ts && r.name && r.name !== prev.name) changedAt = Date.now();
    cus[n] = Object.assign(r, { changedAt, ts: Date.now() });
  }
  let cusRunning = false;
  async function runCustoms(mode) {
    if (!CUSTOMS || cusRunning) return;
    cusRunning = true;
    const now = Date.now();
    const todo = boxNumbers().filter((n) => {
      const c = cus[n];
      if (mode === true || !c) return true;
      // 통관완료 건은 드물게 — 단, 우체국이 배달 중인 국제우편은 배달 완료까지 계속
      const lim = c.step >= 3 && !(postHandedOver(n) && !c.got) ? 12 * 60 : mode === 'auto' ? CUSTOMS_MIN : Math.min(CUSTOMS_MIN, CACHE_MIN);
      return now - c.ts > lim * 60000;
    });
    let i = 0;
    for (const n of todo) {
      i++;
      msg(`통관알리미 조회 중… ${i}/${todo.length}`);
      try {
        await checkCustoms(n);
      } catch (e) { if (cus[n]) cus[n].err = 1; }
      saveCus();
      render(); updateFab();
      await sleep(DELAY_MS);
    }
    cusRunning = false;
    if (todo.length) msg(lastMsg);
  }
  function cusLine(n) {
    const c = cus[n];
    const link = `<a href="${esc(cusUrl(n))}" target="_blank">통관알리미 ↗</a>`;
    if (!c) return `<div class="pddt-cus" style="color:#999">🛃 통관 정보 조회 전 ${link}</div>`;
    const name = c.name || '통관알리미에 아직 정보 없음';
    const extra = [c.arr && c.step >= 1 ? `입항 ${c.arr}` : '', c.date ? (c.step >= 3 ? c.date : `예상 ${c.date}`) : ''].filter(Boolean).join(' · ');
    const postLine = c.post && c.ev && c.step >= 3 ? `<div class="pddt-kr">📮 우체국 ${esc(c.ev)}${c.evTime ? ` <span class="pddt-time">· ${esc(c.evTime)}</span>` : ''}</div>` : '';
    return `<div class="pddt-cus" style="color:${cusColor(c)}">${cusNew(c) ? '🔔 ' : ''}🛃 ${esc(name)}${extra ? ` <span class="pddt-time">· ${esc(extra)}</span>` : ''} ${link}</div>${postLine}`;
  }

  // ===== 화면 =====
  let fab, panel, running = false, filter = null;
  const css = `
  #pddt-fab{position:fixed;left:16px;bottom:20px;z-index:2147483646;background:#e02e24;color:#fff;border:none;border-radius:24px;padding:12px 18px;font:600 15px/1 sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.25);cursor:pointer}
  #pddt-panel{position:fixed;top:0;right:0;bottom:0;width:min(760px,96vw);z-index:2147483647;background:#f6f6f6;box-shadow:-6px 0 24px rgba(0,0,0,.2);display:flex;flex-direction:column;font:14px/1.45 -apple-system,'Malgun Gothic',sans-serif;color:#222}
  #pddt-panel *{box-sizing:border-box}
  .pddt-head{background:#fff;padding:14px 16px 10px;border-bottom:1px solid #eee}
  .pddt-title{display:flex;align-items:center;gap:8px;font-size:18px;font-weight:700}
  .pddt-title .x{margin-left:auto;border:none;background:none;font-size:22px;cursor:pointer;color:#666}
  .pddt-btns{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px}
  .pddt-btns button{border:1px solid #ddd;background:#fff;border-radius:8px;padding:7px 12px;font-size:13px;cursor:pointer}
  .pddt-btns button.main{background:#e02e24;color:#fff;border-color:#e02e24}
  .pddt-btns button:disabled{opacity:.5;cursor:default}
  .pddt-msg{margin-top:8px;font-size:12px;color:#777;min-height:16px}
  .pddt-chips{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
  .pddt-chip{border:1px solid #ddd;background:#fff;border-radius:16px;padding:4px 10px;font-size:12px;cursor:pointer;display:flex;align-items:center;gap:5px}
  .pddt-chip.on{border-color:#222;background:#222;color:#fff}
  .pddt-dot{width:8px;height:8px;border-radius:50%;display:inline-block}
  .pddt-body{flex:1;overflow:auto;padding:10px 12px 40px}
  .pddt-group{margin:8px 0 14px}
  .pddt-gh{display:flex;align-items:center;gap:8px;font-weight:700;font-size:15px;margin:4px 2px 6px}
  .pddt-gh small{font-weight:400;color:#888;font-size:12px}
  .pddt-row{display:flex;gap:10px;background:#fff;border-radius:10px;padding:10px;margin-bottom:6px;align-items:flex-start;border-left:4px solid #ccc}
  .pddt-row img{width:52px;height:52px;object-fit:cover;border-radius:6px;flex:none;background:#eee}
  .pddt-main{flex:1;min-width:0}
  .pddt-name{font-weight:600;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
  .pddt-spec{color:#999;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .pddt-last{margin-top:4px;font-size:12.5px;color:#444}
  .pddt-time{font-size:11.5px;color:#999}
  .pddt-link{flex:none;font-size:12px;color:#e02e24;text-decoration:none;white-space:nowrap;padding-top:2px}
  .pddt-box{background:#fff;border:2px dashed #ccc;border-radius:12px;padding:10px 10px 4px;margin-bottom:8px}
  .pddt-box .pddt-row{background:#fafafa;margin-top:6px}
  .pddt-bh{font-weight:700;font-size:14px}
  .pddt-bh small{font-weight:400;color:#888;font-size:12px}
  .pddt-empty{color:#999;text-align:center;padding:40px 0}
  .pddt-new{display:inline-block;margin-bottom:3px;font-size:11.5px;font-weight:700;color:#e02e24;background:#fdecea;border-radius:6px;padding:1px 7px}
  .pddt-newchip{border-color:#e02e24;color:#e02e24}
  .pddt-newchip.on{background:#e02e24;color:#fff}
  .pddt-kr{margin-top:4px;font-size:12.5px;color:#1e88e5;font-weight:600}
  .pddt-kr a{color:#1e88e5;margin-left:6px;font-weight:400}
  .pddt-re{border:1px solid #ddd;background:#fff;border-radius:6px;padding:1px 7px;font-size:12px;color:#555;cursor:pointer;margin-left:6px}
  .pddt-re:hover{border-color:#e02e24;color:#e02e24}
  .pddt-re:disabled{opacity:.4;cursor:default}
  .pddt-side{flex:none;display:flex;flex-direction:column;align-items:flex-end;gap:6px}
  .pddt-cus{margin-top:4px;font-size:13px;font-weight:700}
  .pddt-cus a{color:inherit;margin-left:6px;font-weight:400;font-size:12px}
  `;

  function ensureUI() {
    if (fab || !document.body) return;
    const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
    fab = document.createElement('button'); fab.id = 'pddt-fab';
    fab.onclick = openPanel;
    document.body.appendChild(fab);
    updateFab();
  }
  function recentOrders() {
    const cut = Date.now() / 1000 - DAYS * 86400;
    return [...ORDERS.values()].filter((o) => !o.time || o.time >= cut);
  }
  const isNew = (s) => !!(s && s.changedAt && Date.now() - s.changedAt < NEW_HOURS * 3600000);
  let progress = '';
  function updateFab() {
    if (!fab) return;
    if (progress) { fab.textContent = `📦 조회 중 ${progress}`; return; }
    const list = recentOrders().map(stageOf).filter((s) => s.stage !== -1);
    const counts = {};
    list.forEach((s) => { if (s.stage != null) counts[s.stage] = (counts[s.stage] || 0) + 1; });
    const parts = [S.DLV, S.KR, S.PORT, S.PACK, S.PROC, S.WH, S.CN, S.WAIT].filter((i) => counts[i]).map((i) => `${SHORT[i]} ${counts[i]}`);
    const nNew = list.filter(isNew).length + boxNumbers().filter((n) => cusNew(cus[n])).length;
    fab.textContent = parts.length ? `📦 ${nNew ? `🔔${nNew} · ` : ''}${parts.join(' · ')}` : `📦 배송 정리${list.length ? ` (${list.length})` : ''}`;
  }

  function stageOf(o) {
    const b = baseStage(o);
    if (b !== null) return { stage: b };
    const c = cache[o.sn];
    if (!c) return { stage: null };
    const box = c.ctn && c.ctn !== o.tn ? c.ctn : '';
    // 국제우편 묶음: 통관이 끝나면 우체국이 같은 번호로 배달 (핀둬둬 기록이 늦게 올라와도 단계 반영)
    if (box && c.stage < S.DLV && postHandedOver(box)) {
      return Object.assign({}, c, { stage: cus[box].got ? S.DONE : S.DLV, krShip: c.krShip || '우체국택배', krTn: c.krTn || box });
    }
    if (box && c.stage < S.KR && cusArrived(cus[box])) return Object.assign({}, c, { stage: S.KR });
    return c;
  }

  function openPanel() {
    if (panel) { panel.remove(); panel = null; return; }
    panel = document.createElement('div'); panel.id = 'pddt-panel';
    panel.innerHTML = `
      <div class="pddt-head">
        <div class="pddt-title">📦 핀둬둬 배송 정리 <button class="x" title="닫기">✕</button></div>
        <div class="pddt-btns">
          <button class="main" data-a="check">배송 조회하기</button>
          <button data-a="load">주문 모두 불러오기</button>
          <button data-a="refresh">새로 조회(캐시 무시)</button>
        </div>
        <div class="pddt-msg"></div>
        <div class="pddt-chips"></div>
      </div>
      <div class="pddt-body"></div>`;
    document.body.appendChild(panel);
    panel.querySelector('.x').onclick = openPanel;
    panel.querySelector('[data-a=check]').onclick = () => runCheck(false);
    panel.querySelector('[data-a=refresh]').onclick = () => runCheck(true);
    panel.querySelector('[data-a=load]').onclick = loadAll;
    panel.querySelector('.pddt-body').addEventListener('click', (e) => {
      const b = e.target.closest('[data-re]');
      if (!b) return;
      e.preventDefault();
      refreshSome(b.dataset.re.split(',').filter(Boolean), b.dataset.box || '');
    });
    render();
    runCheck('auto');
  }
  let lastMsg = '';
  function msg(t) { if (panel) panel.querySelector('.pddt-msg').textContent = t; }
  function setBusy(b) { running = b; if (panel) panel.querySelectorAll('.pddt-btns button, .pddt-re').forEach((x) => (x.disabled = b)); }

  async function loadAll() {
    if (running) return;
    setBusy(true);
    // 먼저 API로 한 번에 불러오고, 안 되면 예전처럼 스크롤로
    let n = 0;
    try { n = await fetchOrderList(); } catch (e) {}
    if (n) {
      setBusy(false);
      msg(`주문 ${ORDERS.size}건 불러옴`);
      await runCheck('auto');
      return;
    }
    const cut = Date.now() / 1000 - DAYS * 86400;
    let prev = -1, same = 0;
    while (same < 4) {
      window.scrollTo(0, document.documentElement.scrollHeight);
      await sleep(1300);
      const n = ORDERS.size;
      msg(`주문 불러오는 중… ${n}건`);
      const oldest = Math.min(...[...ORDERS.values()].map((o) => o.time || Infinity));
      if (oldest < cut) break;
      if (n === prev) same++; else { same = 0; prev = n; }
    }
    window.scrollTo(0, 0);
    setBusy(false);
    msg(`주문 ${ORDERS.size}건 불러옴`);
    await runCheck('auto');
  }

  async function checkOrder(o) {
    const r = await fetchTraces(o);
    const t0 = r.traces[0] || {};
    const prev = cache[o.sn] || {};
    const stage = classify(r.traces);
    let changedAt = prev.changedAt || 0, from = prev.from;
    if (prev.stage != null && stage > prev.stage) { changedAt = Date.now(); from = prev.stage; }
    cache[o.sn] = { stage, last: shortInfo(t0.info), lastTime: t0.time || '', ship: r.ship, ctn: r.tn, tn: o.tn, krTn: r.krTn, krShip: r.krShip, changedAt, from, ts: Date.now() };
  }
  // 특정 주문(또는 묶음 하나)만 캐시 무시하고 바로 다시 조회
  async function refreshSome(sns, box) {
    if (running) { msg('다른 조회가 끝나면 다시 눌러 주세요'); return; }
    const list = sns.map((sn) => ORDERS.get(sn)).filter((o) => o && o.tn && baseStage(o) === null);
    if (!list.length && !box) return;
    setBusy(true);
    let i = 0, fail = 0;
    for (const o of list) {
      i++;
      msg(`선택한 건 다시 조회 중… ${i}/${list.length}`);
      try { await checkOrder(o); } catch (e) { fail++; }
      saveCache(); render();
      if (i < list.length) await sleep(DELAY_MS);
    }
    const n = box || (list[0] && cache[list[0].sn] && cache[list[0].sn].ctn);
    if (CUSTOMS && n && boxNumbers().includes(n)) {
      msg('통관알리미 다시 조회 중…');
      try { await checkCustoms(n); } catch (e) { if (cus[n]) cus[n].err = 1; fail++; }
      saveCus();
    }
    setBusy(false);
    render();
    const t = new Date();
    msg(`${list.length ? `${list.length}건` : '묶음'} 다시 조회함 ${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')}` + (fail ? ` · 실패 ${fail}건` : ''));
  }

  // mode: true = 캐시 무시, false = 버튼(30분), 'auto' = 자동(몇 시간)
  function needCheck(o, mode, now) {
    const c = cache[o.sn];
    if (mode === true || !c || c.tn !== o.tn) return true;
    const age = now - c.ts;
    // 한국 도착 이후는 드물게 — 단, 통관이 끝난 건은 곧 택배사에 넘어가니 평소처럼
    const cleared = c.stage === S.KR && cus[c.ctn] && cus[c.ctn].step >= 3;
    if (mode === 'auto') return age > (c.stage >= S.KR && !cleared ? DONE_CACHE_HOURS : AUTO_CACHE_HOURS) * 3600000;
    return age > CACHE_MIN * 60000;
  }
  async function runCheck(mode) {
    if (running) return;
    setBusy(true);
    const now = Date.now();
    const todo = recentOrders().filter((o) => baseStage(o) === null && needCheck(o, mode, now));
    let i = 0, fail = 0;
    for (const o of todo) {
      i++;
      msg(`배송 조회 중… ${i}/${todo.length}`);
      progress = `${i}/${todo.length}`; updateFab();
      try {
        await checkOrder(o);
      } catch (e) { fail++; }
      saveCache();
      render();
      await sleep(DELAY_MS);
    }
    setBusy(false);
    progress = ''; updateFab();
    // 조회하는 동안 새로 들어온 주문이 있으면 이어서 조회
    if (!fail && recentOrders().some((o) => baseStage(o) === null && !cache[o.sn])) { setTimeout(() => runCheck('auto'), 300); return; }
    const t = new Date();
    lastMsg = `마지막 조회 ${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')}` + (fail ? ` · 조회 실패 ${fail}건` : '') + ` · 최근 ${DAYS}일 주문`;
    msg(`마지막 조회 ${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')}` + (fail ? ` · 조회 실패 ${fail}건 (잠시 후 다시 눌러 보세요)` : '') + ` · 최근 ${DAYS}일 주문`);

    runCustoms(mode);
  }

  function render() {
    if (!panel) return;
    const rows = recentOrders().map((o) => ({ o, s: stageOf(o) })).filter((x) => x.s.stage !== -1);
    const counts = STAGES.map((_, i) => rows.filter((x) => x.s.stage === i).length);
    const pending = rows.filter((x) => x.s.stage == null).length;
    const nNew = rows.filter((x) => isNew(x.s)).length;
    updateFab();

    const chips = panel.querySelector('.pddt-chips');
    chips.innerHTML = `<span class="pddt-chip ${filter == null ? 'on' : ''}" data-f="">전체 ${rows.length}</span>` +
      STAGES.map((s, i) => counts[i] ? `<span class="pddt-chip ${filter === i ? 'on' : ''}" data-f="${i}"><i class="pddt-dot" style="background:${s.color}"></i>${s.name} ${counts[i]}</span>` : '').join('') +
      (pending ? `<span class="pddt-chip" style="cursor:default">조회 전 ${pending}</span>` : '') +
      (nNew ? `<span class="pddt-chip pddt-newchip ${filter === 'new' ? 'on' : ''}" data-f="new">🔔 단계 바뀜 ${nNew}</span>` : '');
    if (filter === 'new' && !nNew) filter = null;
    chips.querySelectorAll('[data-f]').forEach((c) => (c.onclick = () => { const f = c.dataset.f; filter = f === '' ? null : f === 'new' ? 'new' : Number(f); render(); }));

    const body = panel.querySelector('.pddt-body');
    const order = [S.DLV, S.KR, S.PORT, S.PACK, S.PROC, S.WH, S.CN, S.WAIT, S.DONE];
    const rowHtml = (o, s, color, inBox) => {
      const link = o.tn ? `/goods_express.html?tracking_number=${encodeURIComponent(o.tn)}&shipping_id=${encodeURIComponent(o.sid)}&order_sn=${encodeURIComponent(o.sn)}&goods_id=${encodeURIComponent(o.gid)}` : `/order.html?order_sn=${encodeURIComponent(o.sn)}`;
      const d = o.time ? new Date(o.time * 1000) : null;
      return `<div class="pddt-row" style="border-left-color:${color}">
        <img src="${esc(o.thumb)}" loading="lazy" referrerpolicy="no-referrer">
        <div class="pddt-main">
          ${isNew(s) ? `<div class="pddt-new">🔔 ${s.from != null ? `${esc(STAGES[s.from].name)} → ` : ''}${esc(STAGES[s.stage].name)}</div>` : ''}
          <div class="pddt-name">${esc(o.name)}${o.more ? ` <span style="color:#999;font-weight:400">외 ${o.more}개</span>` : ''}</div>
          ${o.spec ? `<div class="pddt-spec">${esc(o.spec)}</div>` : ''}
          ${s.last && !inBox ? `<div class="pddt-last">${esc(s.last)}</div>` : ''}
          ${s.krTn && !inBox ? `<div class="pddt-kr">🇰🇷 ${esc(shipName(s.krShip) || '국내 택배')} ${esc(s.krTn)} <a href="${esc(krLink(s.krShip, s.krTn))}" target="_blank">국내 배송조회 ↗</a></div>` : ''}
          <div class="pddt-time">${d ? `주문 ${d.getMonth() + 1}/${d.getDate()}` : ''}${s.lastTime && !inBox ? ` · 업데이트 ${esc(s.lastTime.slice(5, 16))}` : ''}</div>
        </div>
        <div class="pddt-side">
          <a class="pddt-link" href="${esc(link)}" target="_blank">${o.tn ? '배송조회 ↗' : '주문상세 ↗'}</a>
          ${o.tn && !inBox ? `<button class="pddt-re" data-re="${esc(o.sn)}" title="이 주문만 다시 조회"${running ? ' disabled' : ''}>↻ 새로 조회</button>` : ''}
        </div>
      </div>`;
    };
    let html = '';
    for (const i of order) {
      if (typeof filter === 'number' && filter !== i) continue;
      const list = rows.filter((x) => x.s.stage === i && (filter !== 'new' || isNew(x.s))).sort((a, b) => (b.o.time || 0) - (a.o.time || 0));
      if (!list.length) continue;
      const ST = STAGES[i];
      html += `<div class="pddt-group"><div class="pddt-gh"><i class="pddt-dot" style="background:${ST.color}"></i>${ST.name} ${list.length} <small>${ST.desc}</small></div>`;
      if (i >= S.PACK && i <= S.DLV) {
        // 한국행으로 묶인 송장번호별로 모아서 보여주기
        const boxes = new Map();
        for (const x of list) {
          const key = x.s.ctn && x.s.ctn !== x.o.tn ? x.s.ctn : '';
          if (!boxes.has(key)) boxes.set(key, []);
          boxes.get(key).push(x);
        }
        for (const [key, items] of boxes) {
          if (!key) { items.forEach(({ o, s }) => (html += rowHtml(o, s, ST.color, false))); continue; }
          const s0 = items[0].s;
          html += `<div class="pddt-box" style="border-color:${ST.color}">
            <div class="pddt-bh">📦 묶음 ${esc(key)} <small>${esc(s0.ship || '')} · ${items.length}개</small><button class="pddt-re" data-re="${esc(items.map((x) => x.o.sn).join(','))}" data-box="${esc(key)}" title="이 묶음만 다시 조회(통관 상태 포함)"${running ? ' disabled' : ''}>↻ 묶음 새로 조회</button></div>
            ${CUSTOMS ? cusLine(key) : ''}
            ${s0.krTn || s0.krShip ? `<div class="pddt-kr">🚚 ${esc(shipName(s0.krShip) || '국내 택배')} ${esc(s0.krTn || '')} ${s0.krTn ? `<a href="${esc(krLink(s0.krShip, s0.krTn))}" target="_blank">국내 배송조회 ↗</a>` : ''}</div>` : ''}
            ${s0.last ? `<div class="pddt-last">${esc(s0.last)}${s0.lastTime ? ` <span class="pddt-time">· ${esc(s0.lastTime.slice(5, 16))}</span>` : ''}</div>` : ''}
            ${items.map(({ o, s }) => rowHtml(o, s, ST.color, true)).join('')}
          </div>`;
        }
      } else {
        list.forEach(({ o, s }) => (html += rowHtml(o, s, ST.color, false)));
      }
      html += `</div>`;
    }
    body.innerHTML = html || `<div class="pddt-empty">${pending ? '배송 조회 중이에요…' : '표시할 주문이 없어요'}</div>`;
  }

  function init() { readInitial(); ensureUI(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
  window.addEventListener('load', () => {
    readInitial();
    // 페이지를 열면 스크롤 안 해도 최근 주문을 전부 불러옴
    setTimeout(async () => {
      try { await fetchOrderList(); } catch (e) {}
      if (AUTO_CHECK && !running) runCheck('auto');
    }, 1500);
  });
})();