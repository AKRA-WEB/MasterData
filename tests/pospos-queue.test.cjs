'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const api = require('../js/api.js');
const appSource = fs.readFileSync(path.join(root, 'js/app.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const versionJson = JSON.parse(fs.readFileSync(path.join(root, 'version.json'), 'utf8'));

function createAppFixture(perms = ['viewMasterData', 'manageProducts']) {
  const nodes = new Map();
  const requests = [];
  const events = {};
  const timers = [];
  const node = id => {
    if (!nodes.has(id)) {
      nodes.set(id, {
        id,
        innerHTML: '',
        textContent: '',
        value: '',
        hidden: false,
        disabled: false,
        checked: false,
        dataset: {},
        classList: { toggle() {} },
        setAttribute() {},
        replaceChildren() { this.innerHTML = ''; },
        addEventListener() {},
        focus() {},
        setSelectionRange() {},
        querySelectorAll: () => []
      });
    }
    return nodes.get(id);
  };
  const context = vm.createContext({
    console,
    URLSearchParams,
    location: { hash: '', search: '', pathname: '/' },
    history: { replaceState() {} },
    setTimeout(fn, ms) {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const entry = timers.find(t => t.id === id);
      if (entry) entry.cleared = true;
    },
    window: {
      AkraModule: { markSaved() {}, markDirty() {}, stopWatchingSession() {}, authRequired() {} },
      addEventListener() {}
    },
    document: {
      getElementById: node,
      activeElement: { id: '', tagName: 'BODY', closest: () => null },
      querySelector: node,
      querySelectorAll: () => [],
      body: { classList: { toggle() {} } },
      addEventListener(name, fn) { events[name] = fn; }
    },
    MasterDataAPI: {
      hasAdminRole: api.hasAdminRole,
      create: () => ({
        request: (action, data) => {
          if (action === 'history') return Promise.resolve({ history: [] });
          return new Promise((resolve, reject) => requests.push({ action, data, resolve, reject }));
        }
      })
    }
  });
  const instrumented = appSource.replace(
    /  verifyAccess\(\);\s*\}\(\)\);\s*$/,
    '  globalThis.app={state,loadList,render,renderDetail,renderHistory,loadPosposQueue,loadPosposQueueBadge,renderPosposQueue,runNavigation,invalidate,setSession:value=>session=value};\n}());'
  );
  vm.runInContext(instrumented, context);
  context.app.setSession({ roles: ['ADMIN'], perms: { 'app-master-data': perms } });

  const flushTimers = () => {
    for (const timer of timers) {
      if (!timer.cleared) {
        timer.cleared = true;
        timer.fn();
      }
    }
  };
  const click = (action, extra = {}) => events.click({
    target: {
      dataset: { action, ...extra },
      disabled: false,
      closest() { return this; }
    }
  });
  const change = (id, value) => events.change({
    target: { id, value, checked: false, dataset: {} }
  });
  const input = (id, value) => events.input({
    target: { id, value, closest: () => null }
  });

  return { app: context.app, node, requests, timers, flushTimers, click, change, input };
}

const settle = () => new Promise(setImmediate);

test('version parity matches 20261217.01 across version.json, js/app.js, and index.html assets', () => {
  assert.equal(versionJson.version, '20261217.01');
  assert.match(appSource, /const CURRENT_VERSION = '20261217\.01'/);
  for (const asset of ['style.css', 'js/import-parser.js', 'js/api.js', 'js/app.js']) {
    assert.ok(indexHtml.includes(`${asset}?v=20261217.01`), `Missing versioned reference for ${asset}`);
  }
  assert.doesNotMatch(indexHtml, /<script[^>]+xlsx-0\.20\.3\.full\.min\.js/i, 'xlsx must be lazy-loaded, not eagerly scripted in index.html');
  assert.ok(indexHtml.includes('js/akra-shell-bridge.js?v=20261013.03'));
  assert.ok(indexHtml.includes('id="open-pospos-queue"'));
  assert.ok(indexHtml.includes('id="pospos-queue-badge"'));
  assert.ok(indexHtml.includes('id="pospos-queue-view"'));
});

test('API client maps queue error codes to Thai and wraps queue mutations in AkraModule.runMutation', async () => {
  const originalFetch = global.fetch;
  const originalWindow = global.window;
  const mutationCalls = [];
  global.window = {
    AkraModule: {
      embedded: true,
      getToken: () => 'embedded-token',
      runMutation: async fn => {
        mutationCalls.push('runMutation');
        return fn();
      }
    }
  };
  try {
    const owner = { token: 'owner-token', roles: ['ADMIN'] };
    const client = api.create(() => owner, () => {});
    for (const [code, status, expected] of [
      ['stale_queue_item', 409, /มีการอัปเดตแล้ว/],
      ['already_decided', 409, /ถูกดำเนินการไปแล้ว/],
      ['invalid_queue_item', 400, /ไม่พบรายการคิว/]
    ]) {
      global.fetch = async () => ({ ok: false, status, json: async () => ({ success: false, error: code }) });
      await assert.rejects(
        client.request('posposQueueApprove', { dataset: 'products', queueId: 'q1' }),
        err => err.code === code && err.status === status && expected.test(err.message)
      );
    }

    global.fetch = async () => ({ ok: true, json: async () => ({ success: true, data: { items: [], counts: { pending: 0 } } }) });
    await client.request('posposQueueList', { dataset: 'products' });
    assert.equal(mutationCalls.length, 3, 'posposQueueList must not use runMutation');

    global.fetch = async () => ({ ok: true, json: async () => ({ success: true, data: { queueId: 'q1', status: 'dismissed', alreadyDecided: false } }) });
    await client.request('posposQueueDismiss', { dataset: 'products', queueId: 'q1', note: '' });
    assert.equal(mutationCalls.length, 4, 'posposQueueDismiss must use runMutation');
  } finally {
    global.fetch = originalFetch;
    global.window = originalWindow;
  }
});

test('renderHistory renders pospos_sync Thai label and compact changed field labels', () => {
  const f = createAppFixture();
  f.app.state.dataset = 'products';
  f.app.state.history = [
    {
      action: 'pospos_sync',
      actor: 'pospos-sync',
      createdAt: '2026-12-11T08:00:00Z',
      changes: [
        { key: 'price', oldValue: 100, newValue: 120 },
        { key: 'barcode', oldValue: null, newValue: '001234' }
      ]
    }
  ];
  const html = f.app.renderHistory();
  assert.match(html, /ซิงก์อัตโนมัติ POSPOS/);
  assert.match(html, /ราคาขาย \(บาท\/หน่วย\), บาร์โค้ด/);
  assert.match(html, /pospos-sync/);
});

test('products catalog triggers non-blocking queue badge load, caches 60s, and ignores badge failures', async () => {
  const f = createAppFixture();
  const pendingList = f.app.loadList();
  f.requests[0].resolve({ records: [{ id: 'p1', code: '001', name: 'สินค้า 1', active: true }], total: 1, counts: { all: 1, active: 1, inactive: 0 } });
  await pendingList;
  assert.equal(f.node('open-pospos-queue').hidden, false);
  assert.equal(f.node('pospos-queue-badge').hidden, true);

  f.flushTimers();
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].action, 'posposQueueList');
  f.requests[1].resolve({ items: [], total: 5, counts: { pending: 5, newProduct: 2, productUpdate: 3, approved: 1, dismissed: 0, resolved: 0 }, lastAutoSyncAt: '2026-12-11T08:30:00Z' });
  await settle();
  assert.equal(f.node('pospos-queue-badge').textContent, '5');
  assert.equal(f.node('pospos-queue-badge').hidden, false);

  // Search/filter/pagination and quick dataset switches within 60s reuse cached badge without re-fetching
  f.click('next-page');
  f.requests[2].resolve({ records: [{ id: 'p1b', code: '001B', name: 'สินค้า 1B', active: true }], total: 1, counts: { all: 1, active: 1, inactive: 0 } });
  await settle();
  f.flushTimers();
  assert.equal(f.requests.length, 3, 'pagination must not refetch queue badge within 60s');

  // Switching to vendors hides the queue button
  f.app.runNavigation({ kind: 'dataset', dataset: 'vendors' });
  assert.equal(f.node('open-pospos-queue').hidden, true);
  assert.equal(f.node('pospos-queue-badge').hidden, true);
  f.requests[3].resolve({ records: [], total: 0, counts: { all: 0, active: 0, inactive: 0 } });
  await settle();

  // Switch back to products within 60s still uses cached badge
  f.app.runNavigation({ kind: 'dataset', dataset: 'products' });
  f.requests[4].resolve({ records: [{ id: 'p2', code: '002', name: 'สินค้า 2', active: true }], total: 1, counts: { all: 1, active: 1, inactive: 0 } });
  await settle();
  f.flushTimers();
  assert.equal(f.requests.length, 5, 'cached queue badge stays valid across tab switch within 60s');
  assert.equal(f.node('pospos-queue-badge').textContent, '5');

  // Fresh session / uncached badge failure does not break catalog
  const fFail = createAppFixture();
  const pendingFail = fFail.app.loadList();
  fFail.requests[0].resolve({ records: [{ id: 'p2', code: '002', name: 'สินค้า 2', active: true }], total: 1, counts: { all: 1, active: 1, inactive: 0 } });
  await pendingFail;
  fFail.flushTimers();
  assert.equal(fFail.requests[1].action, 'posposQueueList');
  fFail.requests[1].reject(Object.assign(new Error('network down'), { code: 'network_error' }));
  await settle();
  assert.equal(fFail.app.state.listError, null);
  assert.equal(fFail.app.state.records.length, 1);
  assert.match(fFail.node('record-list').innerHTML, /สินค้า 2/);
});

test('queue view renders diffs with price formatting, all Thai warnings, and gates actions by manageProducts', async () => {
  const queueItems = [
    {
      id: 'q-update',
      sku: '00042',
      changeType: 'product_update',
      status: 'pending',
      productId: 'prod-42',
      proposed: { code: '00042', name: 'ชื่อใหม่ <script>', unit: 'แพ็ค', price: 0 },
      diff: [
        { key: 'name', oldValue: 'ชื่อเดิม', newValue: 'ชื่อใหม่ <script>' },
        { key: 'price', oldValue: null, newValue: 0 },
        { key: 'unit', oldValue: 'ชิ้น', newValue: 'แพ็ค' }
      ],
      warnings: [
        'rename_downstream_impact',
        'duplicate_name_risk',
        'missing_vendor',
        'unit_change_impact',
        'price_zero_override',
        'not_ready_for_sale'
      ],
      fingerprint: 'fp-42',
      notReadyForSale: true,
      firstSeenAt: '2026-12-10T01:00:00Z',
      lastSeenAt: '2026-12-11T01:00:00Z'
    },
    {
      id: 'q-new',
      sku: '00099',
      changeType: 'new_product',
      status: 'pending',
      productId: null,
      proposed: { code: '00099', name: 'สินค้าใหม่', subname: null, category: 'วัสดุก่อสร้าง', unit: 'กล่อง', price: 150.5, barcode: '009911' },
      diff: [],
      warnings: ['missing_vendor'],
      fingerprint: 'fp-99',
      notReadyForSale: false
    }
  ];

  // 1. View-only user without manageProducts cannot see approve/dismiss buttons
  const viewOnly = createAppFixture(['viewMasterData']);
  viewOnly.click('open-pospos-queue');
  assert.equal(viewOnly.requests[0].action, 'posposQueueList');
  viewOnly.requests[0].resolve({
    items: queueItems,
    total: 2,
    counts: { pending: 2, newProduct: 1, productUpdate: 1, approved: 0, dismissed: 0, resolved: 0 },
    lastAutoSyncAt: '2026-12-11T08:00:00Z'
  });
  await settle();
  const viewOnlyHtml = viewOnly.node('pospos-queue-view').innerHTML;
  assert.doesNotMatch(viewOnlyHtml, /data-action="approve-pospos-queue"/);
  assert.doesNotMatch(viewOnlyHtml, /data-action="dismiss-pospos-queue"/);
  assert.match(viewOnlyHtml, /0\.00 บาท/);
  assert.match(viewOnlyHtml, /ยังไม่ระบุ/);
  assert.match(viewOnlyHtml, /&lt;script&gt;/);
  assert.doesNotMatch(viewOnlyHtml, /<script>/);
  assert.match(viewOnlyHtml, /PR\/PO\/GR/);
  assert.match(viewOnlyHtml, /พบชื่อสินค้าเดียวกันในรหัสอื่น/);
  assert.match(viewOnlyHtml, /ยังไม่มี Vendor เดิม/);
  assert.match(viewOnlyHtml, /การเปลี่ยนหน่วยนับ/);
  assert.match(viewOnlyHtml, /ราคาขายเป็น 0\.00 บาท/);
  assert.match(viewOnlyHtml, /ยังไม่พร้อมขาย/);

  // 2. Manager with manageProducts can filter, approve, dismiss, and close back to catalog
  const f = createAppFixture(['viewMasterData', 'manageProducts']);
  f.click('open-pospos-queue');
  f.requests[0].resolve({
    items: queueItems,
    total: 2,
    counts: { pending: 2, newProduct: 1, productUpdate: 1, approved: 0, dismissed: 0, resolved: 0 },
    lastAutoSyncAt: '2026-12-11T08:00:00Z'
  });
  await settle();
  assert.match(f.node('pospos-queue-view').innerHTML, /data-action="approve-pospos-queue"/);
  assert.match(f.node('pospos-queue-view').innerHTML, /data-action="dismiss-pospos-queue"/);

  // Filter status/type/search
  f.change('pospos-queue-status', 'all');
  assert.equal(f.requests[1].data.status, 'all');
  f.requests[1].resolve({ items: queueItems, total: 2, counts: { pending: 2, newProduct: 1, productUpdate: 1, approved: 0, dismissed: 0, resolved: 0 } });
  await settle();

  f.change('pospos-queue-type', 'product_update');
  assert.equal(f.requests[2].data.changeType, 'product_update');
  f.requests[2].resolve({ items: [queueItems[0]], total: 1, counts: { pending: 2, newProduct: 1, productUpdate: 1, approved: 0, dismissed: 0, resolved: 0 } });
  await settle();

  // Approve item while verifying busyId disables controls
  f.click('approve-pospos-queue', { id: 'q-update' });
  assert.equal(f.app.state.posposQueue.busyId, 'q-update');
  assert.match(f.node('pospos-queue-view').innerHTML, /data-action="approve-pospos-queue" data-id="q-update" disabled/);
  assert.equal(f.requests[3].action, 'posposQueueApprove');
  assert.deepEqual(JSON.parse(JSON.stringify(f.requests[3].data)), {
    dataset: 'products',
    queueId: 'q-update',
    expectedFingerprint: 'fp-42'
  });
  f.requests[3].resolve({ queueId: 'q-update', status: 'approved', alreadyDecided: false, record: { id: 'prod-42' } });
  await settle();
  assert.equal(f.requests[4].action, 'posposQueueList');
  f.requests[4].resolve({ items: [queueItems[1]], total: 1, counts: { pending: 1, newProduct: 1, productUpdate: 0, approved: 1, dismissed: 0, resolved: 0 } });
  await settle();
  assert.match(f.node('toast').textContent, /อนุมัติและอัปเดตสินค้าแล้ว/);

  // Dismiss remaining item
  f.click('dismiss-pospos-queue', { id: 'q-new' });
  assert.equal(f.requests[5].action, 'posposQueueDismiss');
  assert.deepEqual(JSON.parse(JSON.stringify(f.requests[5].data)), {
    dataset: 'products',
    queueId: 'q-new',
    note: ''
  });
  f.requests[5].resolve({ queueId: 'q-new', status: 'dismissed', alreadyDecided: false });
  await settle();
  assert.equal(f.requests[6].action, 'posposQueueList');
  f.requests[6].resolve({ items: [], total: 0, counts: { pending: 0, newProduct: 0, productUpdate: 0, approved: 1, dismissed: 1, resolved: 0 } });
  await settle();
  assert.match(f.node('toast').textContent, /ข้ามรายการในคิวแล้ว/);

  // Close queue reloads catalog list
  f.click('close-pospos-queue');
  assert.equal(f.app.state.view, 'catalog');
  assert.equal(f.requests[7].action, 'list');
  f.requests[7].resolve({ records: [], total: 0, counts: { all: 0, active: 0, inactive: 0 } });
  await settle();

  // Invalidate clears queue view & state
  f.app.state.view = 'posposQueue';
  f.app.state.posposQueue.items = [queueItems[0]];
  f.app.invalidate('หมดอายุ');
  assert.equal(f.app.state.view, 'catalog');
  assert.equal(f.app.state.posposQueue.items.length, 0);
  assert.equal(f.node('pospos-queue-view').innerHTML, '');
  assert.equal(f.node('open-pospos-queue').hidden, true);
  assert.equal(f.node('pospos-queue-badge').hidden, true);
});

test('queue search, refresh, 99+ badge cap, and stale_queue_item recovery work cleanly', async () => {
  const f = createAppFixture(['viewMasterData', 'manageProducts']);
  f.click('open-pospos-queue');
  f.requests[0].resolve({
    items: [{ id: 'q1', sku: '001', changeType: 'product_update', status: 'pending', fingerprint: 'fp-old', diff: [{ key: 'name', oldValue: 'A', newValue: 'B' }], warnings: [] }],
    total: 120,
    counts: { pending: 120, newProduct: 20, productUpdate: 100, approved: 0, dismissed: 0, resolved: 0 }
  });
  await settle();

  // Badge caps at 99+ when back in catalog
  f.app.state.view = 'catalog';
  f.app.render();
  assert.equal(f.node('pospos-queue-badge').textContent, '99+');
  assert.equal(f.node('pospos-queue-badge').hidden, false);
  f.app.state.view = 'posposQueue';
  f.app.render();

  // Search input debounces and sends search term
  f.input('pospos-queue-search', '001');
  f.flushTimers();
  assert.equal(f.requests[1].action, 'posposQueueList');
  assert.equal(f.requests[1].data.search, '001');
  f.requests[1].resolve({
    items: [{ id: 'q1', sku: '001', changeType: 'product_update', status: 'pending', fingerprint: 'fp-old', diff: [{ key: 'name', oldValue: 'A', newValue: 'B' }], warnings: [] }],
    total: 1,
    counts: { pending: 120, newProduct: 20, productUpdate: 100, approved: 0, dismissed: 0, resolved: 0 }
  });
  await settle();

  // Refresh button triggers reload
  f.click('refresh-pospos-queue');
  assert.equal(f.requests[2].action, 'posposQueueList');
  f.requests[2].resolve({
    items: [{ id: 'q1', sku: '001', changeType: 'product_update', status: 'pending', fingerprint: 'fp-old', diff: [{ key: 'name', oldValue: 'A', newValue: 'B' }], warnings: [] }],
    total: 1,
    counts: { pending: 1, newProduct: 0, productUpdate: 1, approved: 0, dismissed: 0, resolved: 0 }
  });
  await settle();

  // stale_queue_item reloads queue and surfaces error message
  f.click('approve-pospos-queue', { id: 'q1' });
  assert.equal(f.requests[3].action, 'posposQueueApprove');
  f.requests[3].reject(Object.assign(new Error('รายการคิวนี้มีการอัปเดตแล้ว กรุณาโหลดคิวล่าสุดก่อนดำเนินการ'), { code: 'stale_queue_item', status: 409 }));
  await settle();
  assert.equal(f.requests[4].action, 'posposQueueList');
  f.requests[4].resolve({
    items: [{ id: 'q1', sku: '001', changeType: 'product_update', status: 'pending', fingerprint: 'fp-new', diff: [{ key: 'name', oldValue: 'A', newValue: 'C' }], warnings: [] }],
    total: 1,
    counts: { pending: 1, newProduct: 0, productUpdate: 1, approved: 0, dismissed: 0, resolved: 0 }
  });
  await settle();
  assert.equal(f.app.state.posposQueue.busyId, null);
  assert.match(f.node('pospos-queue-view').innerHTML, /รายการคิวนี้มีการอัปเดตแล้ว/);
  assert.equal(f.app.state.posposQueue.items[0].fingerprint, 'fp-new');
});

test('queue view supports offset pagination beyond 50 rows and resets offset on filter/search', async () => {
  const f = createAppFixture(['viewMasterData', 'manageProducts']);
  f.click('open-pospos-queue');
  assert.deepEqual(JSON.parse(JSON.stringify(f.requests[0].data)), {
    dataset: 'products', status: 'pending', changeType: 'all', search: '', limit: 50, offset: 0
  });
  const makeItems = (start, count) => Array.from({ length: count }, (_, i) => ({
    id: `q-${start + i}`, sku: `SKU-${start + i}`, changeType: 'new_product', status: 'pending',
    proposed: { code: `SKU-${start + i}`, name: `สินค้า ${start + i}` }, diff: [], warnings: [], fingerprint: `fp-${start + i}`
  }));
  f.requests[0].resolve({
    items: makeItems(1, 50), total: 120,
    counts: { pending: 120, newProduct: 120, productUpdate: 0, approved: 0, dismissed: 0, resolved: 0 }
  });
  await settle();
  let html = f.node('pospos-queue-view').innerHTML;
  assert.match(html, /แสดง 1–50 จาก 120 รายการ/);
  assert.match(html, /หน้า 1 จาก 3/);
  assert.match(html, /data-action="queue-previous-page" disabled/);
  assert.doesNotMatch(html, /data-action="queue-next-page" disabled/);

  f.click('queue-next-page');
  assert.equal(f.requests[1].data.offset, 50);
  assert.equal(f.requests[1].data.limit, 50);
  f.requests[1].resolve({
    items: makeItems(51, 50), total: 120,
    counts: { pending: 120, newProduct: 120, productUpdate: 0, approved: 0, dismissed: 0, resolved: 0 }
  });
  await settle();
  html = f.node('pospos-queue-view').innerHTML;
  assert.match(html, /แสดง 51–100 จาก 120 รายการ/);
  assert.match(html, /หน้า 2 จาก 3/);

  f.click('queue-previous-page');
  assert.equal(f.requests[2].data.offset, 0);
  f.requests[2].resolve({
    items: makeItems(1, 50), total: 120,
    counts: { pending: 120, newProduct: 120, productUpdate: 0, approved: 0, dismissed: 0, resolved: 0 }
  });
  await settle();

  // Filter resets offset back to 0
  f.app.state.posposQueue.offset = 50;
  f.change('pospos-queue-status', 'approved');
  assert.equal(f.requests[3].data.offset, 0);
  assert.equal(f.requests[3].data.status, 'approved');
});
