const WEBSITE_REPORT_NAME = 'New Invoice Format';

const SOURCES = {
  marketplace: {
    listEndpoint: 'Services/MarketPlace/Invoice/List',
    documentId: 77,
    orderIdField: 'marketplace_order_id',
    orderNoField: 'marketplace_order_no',
    reportFallback: {
      report_key: 'MarketPlace.MarketPlaceInvoice',
      report_file: 'MarketPlace_Invoice With Header.frx',
      report_folder: 'Common',
      report_sub_folder: '',
    },
  },
  pos: {
    listEndpoint: 'Services/POS/Invoice/List',
    documentId: 54,
    orderIdField: 'external_order_id',
    orderNoField: null,
    reportFallback: {
      report_key: 'POS.Invoice',
      report_file: 'Invoice_Lucira With Header Format 2.frx',
      report_folder: 'Common',
      report_sub_folder: '',
    },
  },
};

const DOCUMENT_STATUS_POSTED = 1;
const SESSION_MAX_AGE_MS = 20 * 60 * 1000;
const REPORT_CACHE_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20000;

let session = null;
let loginInFlight = null;
const reportCache = {};

function upstreamBase() {
  const tokenUrl = process.env.ORN_TOKEN_URL;
  if (!tokenUrl) throw new Error('ORN_TOKEN_URL is not configured');
  return tokenUrl.replace(/\/connect\/token\/?$/, '').replace(/\/+$/, '');
}

function timeoutSignal(ms = REQUEST_TIMEOUT_MS) {
  return typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined;
}

function parseSetCookies(response) {
  const raw = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);
  const pairs = new Map();
  let csrf = null;
  for (const entry of raw) {
    for (const chunk of String(entry).split(/,(?=[^;=]+?=)/)) {
      const pair = chunk.split(';')[0].trim();
      if (!pair || !pair.includes('=')) continue;
      const [name, ...rest] = pair.split('=');
      pairs.set(name.trim(), pair);
      if (name.trim() === 'CSRF-TOKEN') csrf = rest.join('=');
    }
  }
  return { pairs, csrf };
}

async function login() {
  const { ORN_USERNAME, ORN_PASSWORD } = process.env;
  if (!ORN_USERNAME || !ORN_PASSWORD) throw new Error('ORN_USERNAME / ORN_PASSWORD are not configured');
  const base = upstreamBase();

  const loginPage = await fetch(`${base}/Account/Login`, { redirect: 'manual', signal: timeoutSignal() });
  const page = parseSetCookies(loginPage);

  const res = await fetch(`${base}/Account/Login`, {
    method: 'POST',
    redirect: 'manual',
    signal: timeoutSignal(),
    headers: {
      'Content-Type': 'application/json',
      Cookie: [...page.pairs.values()].join('; '),
      ...(page.csrf ? { 'X-CSRF-TOKEN': page.csrf } : {}),
    },
    body: JSON.stringify({ username: ORN_USERNAME, password: ORN_PASSWORD }),
  });
  const auth = parseSetCookies(res);
  if (auth.pairs.size === 0) {
    let detail = '';
    try { const body = await res.json(); detail = body?.Error?.Message || body?.Error?.Code || ''; } catch {}
    throw new Error(`OrnaVerse login failed${detail ? `: ${detail}` : ''}`);
  }

  const jar = new Map(page.pairs);
  for (const [k, v] of auth.pairs) jar.set(k, v);

  const home = await fetch(`${base}/`, {
    redirect: 'manual',
    signal: timeoutSignal(),
    headers: { Cookie: [...jar.values()].join('; ') },
  });
  const authed = parseSetCookies(home);
  for (const [k, v] of authed.pairs) jar.set(k, v);

  return {
    cookie: [...jar.values()].join('; '),
    csrf: authed.csrf ?? auth.csrf ?? page.csrf,
    createdAt: Date.now(),
  };
}

async function getSession({ forceNew = false } = {}) {
  if (!forceNew && session && Date.now() - session.createdAt < SESSION_MAX_AGE_MS) return session;
  if (!loginInFlight) {
    loginInFlight = login()
      .then((s) => { session = s; return s; })
      .finally(() => { loginInFlight = null; });
  }
  return loginInFlight;
}

function isLoginPage(text) {
  return /<title>\s*Login to your account\s*<\/title>/i.test(text || '');
}

function sessionHeaders(s, extra = {}) {
  return { Cookie: s.cookie, ...(s.csrf ? { 'X-CSRF-TOKEN': s.csrf } : {}), ...extra };
}

async function withSession(doFetch) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const s = await getSession({ forceNew: attempt > 0 });
    const res = await doFetch(s);
    const expired = res.status === 401 || res.status === 400 || (res.status >= 300 && res.status < 400);
    if (!expired) return res;
    if (attempt === 0) { session = null; continue; }
    return res;
  }
  return null;
}

async function servicesCall(endpoint, body) {
  const base = upstreamBase();
  const res = await withSession((s) => fetch(`${base}/${endpoint}`, {
    method: 'POST',
    redirect: 'manual',
    signal: timeoutSignal(),
    headers: sessionHeaders(s, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  }));
  const text = await res.text();
  if (isLoginPage(text)) { session = null; throw new Error(`OrnaVerse session rejected on ${endpoint}`); }
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok || data?.Error) {
    const err = new Error(data?.Error?.Message || `OrnaVerse ${endpoint} failed (HTTP ${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function getWebsiteInvoiceReport(sourceKey = 'marketplace') {
  const source = SOURCES[sourceKey];
  if (!source) throw new Error(`Unknown invoice source: ${sourceKey}`);
  const cached = reportCache[sourceKey];
  if (cached && Date.now() - cached.at < REPORT_CACHE_MS) return cached.report;
  try {
    const data = await servicesCall('Services/Administration/DocumentReports/List', {
      document_id: source.documentId,
      is_disabled: false,
    });
    const match = (data?.Entities || []).find(
      (r) => String(r.report_name || '').trim().toLowerCase() === WEBSITE_REPORT_NAME.toLowerCase()
    );
    if (match) {
      reportCache[sourceKey] = { report: match, at: Date.now() };
      return match;
    }
  } catch (err) {
    console.warn(`[ornaverseInvoice] DocumentReports/List (${sourceKey}) failed — using fallback config:`, err.message);
  }
  return source.reportFallback;
}

async function findInSource(sourceKey, numericId, orderNumber) {
  const source = SOURCES[sourceKey];
  const matchesOrder = (e) =>
    (numericId && Number(e[source.orderIdField]) === numericId) ||
    (orderNumber && source.orderNoField && String(e[source.orderNoField] || '').replace(/^[#\s]+/, '') === orderNumber);

  const lookups = [];
  if (numericId) lookups.push({ [source.orderIdField]: numericId });
  if (orderNumber && source.orderNoField) lookups.push({ [source.orderNoField]: orderNumber });

  for (const filter of lookups) {
    const data = await servicesCall(source.listEndpoint, { Take: 10, EqualityFilter: filter });
    const posted = (data?.Entities || [])
      .filter((e) => matchesOrder(e) && e.document_status === DOCUMENT_STATUS_POSTED)
      .sort((a, b) => (b.transaction_id || 0) - (a.transaction_id || 0));
    if (posted[0]) return posted[0];
  }
  return null;
}

async function findInvoiceForOrder(shopifyOrderId, orderNumber) {
  const parsedId = Number(String(shopifyOrderId || '').split('/').pop());
  const numericId = Number.isFinite(parsedId) && parsedId > 0 ? parsedId : null;
  const orderNo = orderNumber != null ? String(orderNumber).replace(/^[#\s]+/, '').trim() || null : null;
  if (!numericId && !orderNo) return null;

  for (const sourceKey of ['marketplace', 'pos']) {
    const inv = await findInSource(sourceKey, numericId, orderNo);
    if (inv) {
      return {
        source: sourceKey,
        transactionId: inv.transaction_id,
        documentNo: inv.document_no,
        documentDate: inv.document_date || null,
      };
    }
  }
  return null;
}

async function findInvoicesForOrders(shopifyOrderIds) {
  const ids = [...new Set((shopifyOrderIds || [])
    .map((v) => Number(String(v || '').split('/').pop()))
    .filter((n) => Number.isFinite(n) && n > 0))];
  const found = new Map();
  if (ids.length === 0) return found;

  for (const sourceKey of ['marketplace', 'pos']) {
    const remaining = ids.filter((id) => !found.has(String(id)));
    if (remaining.length === 0) break;
    const source = SOURCES[sourceKey];
    const data = await servicesCall(source.listEndpoint, {
      Take: 500,
      Criteria: [[source.orderIdField], 'in', [remaining]],
    });
    const posted = (data?.Entities || [])
      .filter((e) => e.document_status === DOCUMENT_STATUS_POSTED)
      .sort((a, b) => (a.transaction_id || 0) - (b.transaction_id || 0));
    for (const e of posted) {
      const key = String(Number(e[source.orderIdField]));
      if (!remaining.includes(Number(key))) continue;
      found.set(key, { source: sourceKey, documentNo: e.document_no, documentDate: e.document_date || null });
    }
  }
  return found;
}

async function renderInvoicePdf(transactionId, sourceKey = 'marketplace') {
  const base = upstreamBase();
  const report = await getWebsiteInvoiceReport(sourceKey);
  const form = new URLSearchParams({
    key: report.report_key,
    opt: JSON.stringify({ transaction_id: transactionId }),
    reportFile: report.report_file,
    reportFolder: report.report_folder ?? '',
    reportSubFolder: report.report_sub_folder ?? '',
  }).toString();

  for (let attempt = 0; attempt < 2; attempt++) {
    const s = await getSession({ forceNew: attempt > 0 });
    const renderRes = await fetch(`${base}/Print/Render`, {
      method: 'POST',
      redirect: 'manual',
      signal: timeoutSignal(30000),
      headers: sessionHeaders(s, { 'Content-Type': 'application/x-www-form-urlencoded' }),
      body: form,
    });
    const html = await renderRes.text();

    if (renderRes.status === 401 || renderRes.status === 400 || isLoginPage(html)) {
      session = null;
      continue;
    }
    if (html.trim() === 'An error occurred while generating the report') {
      throw new Error('OrnaVerse could not generate this invoice report');
    }
    if (renderRes.status >= 400) throw new Error(`OrnaVerse Print/Render failed (HTTP ${renderRes.status})`);

    const reportId = html.match(/reportId=([0-9a-f]+)/i)?.[1];
    if (!reportId) throw new Error('OrnaVerse Print/Render returned no reportId');

    const pdfRes = await fetch(
      `${base}/_fr/preview.exportReport?reportId=${encodeURIComponent(reportId)}&exportFormat=pdf`,
      { headers: sessionHeaders(s), signal: timeoutSignal(30000) }
    );
    const pdf = Buffer.from(await pdfRes.arrayBuffer());
    if (!pdfRes.ok || pdf.subarray(0, 5).toString() !== '%PDF-') {
      throw new Error(`OrnaVerse PDF export failed (HTTP ${pdfRes.status})`);
    }
    return pdf;
  }
  throw new Error('OrnaVerse session could not be established for report rendering');
}

const isInsuranceLine = (l) =>
  /^LJ-INS-/i.test(String(l?.item_code || '')) || /insurance/i.test(String(l?.item_name || ''));

const round = (v, dp = 3) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 10 ** dp) / 10 ** dp : null;
};

const specsOf = (l) => (l ? {
  pieces: round(l.pieces, 0),
  grossWeight: round(l.weight),
  netWeight: round(l.net_weight),
  diamondPieces: round(l.diamond_pieces, 0),
  diamondWeight: round(l.diamond_weight),
} : null);

const diffOf = (ordered, delivered) => {
  if (!ordered || !delivered) return null;
  const d = (k, dp = 3) => (ordered[k] == null || delivered[k] == null ? null : round(delivered[k] - ordered[k], dp));
  return {
    grossWeight: d('grossWeight'),
    netWeight: d('netWeight'),
    diamondPieces: d('diamondPieces', 0),
    diamondWeight: d('diamondWeight'),
  };
};

async function findMarketplaceOrder(numericId, orderNo) {
  const lookups = [];
  if (numericId) lookups.push({ marketplace_order_id: numericId });
  if (orderNo) lookups.push({ marketplace_order_no: orderNo });
  for (const filter of lookups) {
    const data = await servicesCall('Services/MarketPlace/Order/List', { Take: 10, EqualityFilter: filter });
    const live = (data?.Entities || [])
      .filter((e) => e.document_status !== 2 && (
        (numericId && Number(e.marketplace_order_id) === numericId) ||
        (orderNo && String(e.marketplace_order_no || '').replace(/^[#\s]+/, '') === orderNo)))
      .sort((a, b) => (b.transaction_id || 0) - (a.transaction_id || 0));
    if (live[0]) return live[0];
  }
  return null;
}

async function getOrderSpecs(shopifyOrderId, orderNumber, invoice) {
  const parsedId = Number(String(shopifyOrderId || '').split('/').pop());
  const numericId = Number.isFinite(parsedId) && parsedId > 0 ? parsedId : null;
  const orderNo = orderNumber != null ? String(orderNumber).replace(/^[#\s]+/, '').trim() || null : null;
  const inv = invoice === undefined ? await findInvoiceForOrder(numericId, orderNo) : invoice;

  const [orderHead, invoiceEntity] = await Promise.all([
    findMarketplaceOrder(numericId, orderNo),
    inv
      ? servicesCall(`Services/${inv.source === 'pos' ? 'POS' : 'MarketPlace'}/Invoice/Retrieve`, { EntityId: inv.transactionId })
          .then((d) => d?.Entity || null)
      : Promise.resolve(null),
  ]);
  const orderEntity = orderHead
    ? (await servicesCall('Services/MarketPlace/Order/Retrieve', { EntityId: orderHead.transaction_id }))?.Entity || null
    : null;

  const orderLines = (orderEntity?.line_items || []).filter((l) => !isInsuranceLine(l));
  const invoiceLines = (invoiceEntity?.line_items || []).filter((l) => !isInsuranceLine(l));
  const invoiceByOrderLine = new Map(
    invoiceLines.filter((l) => l.order_transaction_item_id).map((l) => [l.order_transaction_item_id, l])
  );
  const usedInvoiceLines = new Set();

  const items = orderLines.map((ol) => {
    let il = invoiceByOrderLine.get(ol.transaction_item_id) || null;
    if (!il) il = invoiceLines.find((l) => !usedInvoiceLines.has(l) && l.item_code && l.item_code === ol.item_code) || null;
    if (il) usedInvoiceLines.add(il);
    const ordered = specsOf(ol);
    const delivered = specsOf(il);
    return {
      itemCode: ol.item_code || il?.item_code || null,
      itemName: ol.item_name || il?.item_name || null,
      ordered,
      delivered,
      difference: diffOf(ordered, delivered),
    };
  });

  for (const il of invoiceLines) {
    if (usedInvoiceLines.has(il)) continue;
    items.push({
      itemCode: il.item_code || null,
      itemName: il.item_name || null,
      ordered: null,
      delivered: specsOf(il),
      difference: null,
    });
  }

  return {
    orderDocumentNo: orderEntity?.document_no || orderHead?.document_no || null,
    invoiceDocumentNo: invoiceEntity?.document_no || null,
    items,
  };
}

export {
  getOrderSpecs,
  findInvoiceForOrder,
  findInvoicesForOrders,
  renderInvoicePdf,
  getWebsiteInvoiceReport,
};
