import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';

assert.equal(`${process.platform}-${process.arch}`, 'darwin-arm64', 'check:vsix runs on macOS arm64');

const development = process.argv.includes('--development');
const run = promisify(execFile);
const sandbox = '/usr/bin/sandbox-exec';
const profile = `(version 1)(allow default)
(deny network-outbound (remote ip))
(allow network-outbound (remote ip "localhost:*"))`;
const env = { ...process.env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
const fixtureDirectory = new URL('../../.local/phase-0/parquet/', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
const archiveName = `${manifest.name}-${manifest.version}-darwin-arm64.vsix`;
const archive = fileURLToPath(new URL(`../../.local/phase-3/vsix/${archiveName}`, import.meta.url));
const extensionId = `${manifest.publisher}.${manifest.name}@${manifest.version}`;
const files = [
  ['load.parquet', "Phase 0's fixture.parquet"],
  ['empty.parquet', 'empty.parquet'],
  ['cancel-probe.parquet', 'cancel-probe.parquet'],
  ['multiple-row-groups.parquet', 'year=2025/part-000.parquet'],
  ['multiple-row-groups.parquet', 'year=2026/part-000.parquet'],
  ['required.parquet', 'required.parquet'],
  ['optional.parquet', 'optional.parquet'],
  ['multiple-row-groups.parquet', 'edit-source.parquet'],
];

async function devToolsEndpoint(child) {
  return new Promise((ready, reject) => {
    let logs = '';
    const timer = setTimeout(() => reject(new Error('VS Code did not start the loopback DevTools endpoint')), 15_000);
    const consume = (chunk) => {
      logs = (logs + chunk).slice(-4096);
      const match = logs.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        ready(match[1]);
      }
    };
    child.stdout.on('data', consume);
    child.stderr.on('data', consume);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`VS Code exited (${code})`)); });
  });
}

async function findEditor(page, selector = '#schema-table') {
  const deadline = performance.now() + 12_000;
  while (performance.now() < deadline) {
    for (const frame of page.frames()) {
      try {
        if (await frame.locator(selector).count()) return frame;
      } catch (error) {
        // A previous editor can finish closing while the new Webview starts.
        if (!frame.isDetached()) throw error;
      }
    }
    await delay(20);
  }
  throw new Error('GOOSE PARADE webview did not appear');
}

async function openFromExplorer(page, name) {
  await page.keyboard.press('Meta+Shift+E');
  await page.getByRole('treeitem').filter({ hasText: name }).click({ timeout: 8000 });
  return findEditor(page);
}

async function closeEditor(page, frame) {
  await Promise.all([
    page.waitForEvent('framedetached', { predicate: (closed) => closed === frame, timeout: 5000 }),
    page.locator('.tab.active .tab-actions .action-label').first().click({ timeout: 4500 }),
  ]);
  assert.equal(page.isClosed(), false, 'closing an editor preserves the VS Code window');
}

async function waitForState(frame, state) {
  await frame.locator(`#status[data-state="${state}"]`).waitFor({ timeout: 15_000 });
}

async function checkBrand(frame, wide) {
  const brand = frame.getByRole('img', { name: 'GOOSE PARADE', exact: true });
  const duck = brand.locator('.duck');
  const word = brand.locator('.gooseWord');
  await duck.waitFor();
  assert.equal(await duck.evaluate((icon) => getComputedStyle(icon).stroke), 'rgb(255, 176, 68)');
  assert.equal(await word.isVisible(), wide);
  if (wide) {
    assert.ok(await word.evaluate((svg) => {
      const bounds = svg.getBoundingClientRect();
      return bounds.width === 164 && bounds.height > 11 && bounds.height < 12 &&
        getComputedStyle(svg).fill === getComputedStyle(svg.parentElement).color;
    }), 'the wordmark keeps the site proportions and inherits the theme foreground');
  }
}

async function sha256(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

async function setWidth(frame, index, value) {
  const header = frame.locator('#preview th').nth(index);
  await header.locator('.column-options').click();
  await frame.locator('#width-controls summary').click();
  if (value === null) await frame.locator('#reset-width').click();
  else {
    const input = frame.locator('#column-width');
    await input.fill(String(value));
    await input.press('Enter');
  }
  await frame.locator('#column-menu').waitFor({state:'hidden'});
}

async function checkWidth(frame, index, expected) {
  const widths = await frame.locator('#preview th').nth(index).evaluate(th => {
    const cells = [...th.closest('table').tBodies[0].rows].map(row =>
      row.querySelector('[aria-colindex="' + (th.cellIndex + 1) + '"]') ?? row.cells[th.cellIndex]);
    return [th, ...cells].map(cell => cell.getBoundingClientRect().width);
  });
  assert.ok(widths.every(w => Math.abs(w - expected) < 0.6), JSON.stringify({expected, widths}));
}

async function checkWidthMenu(frame, label) {
  const header = frame.locator('#preview th').first();
  const button = header.locator('.column-options');
  const summary = frame.locator('#width-controls summary');
  const current = frame.locator('#width-current');
  await button.press('Enter');
  const autoWidth = await header.evaluate(th => Math.round(th.getBoundingClientRect().width));
  assert.equal(await current.innerText(), autoWidth + ' px');
  assert.ok(await frame.locator('#column-width').isHidden());
  assert.ok(await summary.evaluate(el => el.getBoundingClientRect().top >
    document.getElementById('apply-filter').getBoundingClientRect().bottom));
  await frame.locator('#filter-value').press('Tab');
  assert.ok(await summary.evaluate(el => el === document.activeElement));
  await summary.press('Enter');
  assert.ok(await frame.locator('#reset-width').isDisabled());
  const name = (await header.textContent()).trim() + ' ' + label;
  const input = frame.getByRole('spinbutton', {name, exact: true});
  await input.fill('1025');
  await input.press('Enter');
  assert.equal(await input.getAttribute('aria-invalid'), 'true');
  assert.equal(await current.innerText(), autoWidth + ' px');
  await input.fill('180');
  assert.ok(await input.evaluate(el => {
    const menu = el.closest('[popover]');
    const rect = menu.getBoundingClientRect();
    return rect.left >= 0 && rect.right <= innerWidth && menu.scrollWidth <= menu.clientWidth &&
      /64[〜–]1024 px/.test(document.getElementById('width-hint').textContent);
  }));
  await frame.locator('#apply-width').click();
  await checkWidth(frame, 0, 180);
  await button.click();
  assert.equal(await current.innerText(), '180 px');
  assert.ok(await input.isHidden());
  await summary.press('Space');
  assert.equal(await input.inputValue(), '180');
  await frame.locator('#reset-width').click();
  await checkWidth(frame, 0, autoWidth);
}

async function setTableWrap(frame, wrap) {
  if (await frame.locator('#display-all').isDisabled()) {
    await frame.locator('#preview tbody td').first().click();
  }
  await frame.locator('#display-all').click();
  await frame.locator(wrap ? '#wrap-all' : '#clip-all').click();
}

async function checkWideColumns(page, work) {
  const { DuckDBInstance } = await import('./runtime/duckdb.cjs');
  const db = await DuckDBInstance.create(':memory:');
  const name = 'wide-columns.parquet';
  const path = join(work, name);
  const fields = Array.from({ length: 498 }, (_, i) => i === 249
    ? "CASE WHEN i > 0 THEN 'a' || chr(10) || 'b' END AS multiline"
    : `i * 1000 + ${i+1} AS field_${i+1}`);
  try {
    const conn = await db.connect();
    try {
      await conn.run(`COPY (SELECT i AS id, ${fields.join(',')}, 'end ' || i AS last_value_text
        FROM range(1,101) AS t(i)) TO '${path.replaceAll("'", "''")}' (FORMAT PARQUET)`);
    } finally { conn.disconnectSync(); }
  } finally { db.closeSync(); }
  const hash = await sha256(path);
  const frame = await openFromExplorer(page, name);
  await waitForState(frame, 'ready');
  const table = frame.locator('#preview');
  const cell = (r, c) => table.locator(`tr[data-index="${r}"] td[aria-colindex="${c}"]`);
  assert.equal(await table.getAttribute('aria-colcount'), '500');
  assert.equal(await cell(0, 251).textContent(), 'a\nb');
  // Count transient rows too. Short rows after the first tall one must
  // still cover the viewport, and a keyboard target must not be skipped.
  const coverage = await frame.evaluate(() => {
    const {body} = tables.get('preview');
    const original = data;
    const create = body.createRow;
    let count;
    body.createRow = function(index) {
      count++;
      return create.call(this, index);
    };
    function inspect(tall) {
      count = 0;
      const rows = original.rows.map((row, i) => {
        const copy = row.slice();
        copy[250] = tall || i === 0 ? 'a\nb\nc\nd' : 'x';
        return copy;
      });
      renderData({...original, rows});
      const last = body.body.lastElementChild;
      // The provisional bottom spacer must shrink if short rows require a second batch.
      const expected = body.table.tHead.getBoundingClientRect().height + body.heights.reduce((a, b) => a + b, 0);
      return {count, covered: last.getBoundingClientRect().bottom >= body.viewport.getBoundingClientRect().bottom,
        scrollError: Math.abs(body.viewport.scrollHeight - expected)};
    }
    try {
      const mixed = inspect(false);
      const tall = inspect(true);
      const target = body.reveal(70, 0);
      return {mixed, tall, target: target?.cells[0].textContent};
    } finally {
      delete body.createRow;
      renderData(original);
    }
  });
  assert.ok(coverage.mixed.covered && coverage.tall.covered, JSON.stringify(coverage));
  assert.ok(coverage.mixed.scrollError <= 2 && coverage.tall.scrollError <= 2, JSON.stringify(coverage));
  assert.ok(coverage.tall.count < coverage.mixed.count, JSON.stringify(coverage));
  assert.equal(coverage.target, '71');
  // Compare sliding a window with a fresh row, including the colSpan gaps
  // between offscreen columns that still determine the height.
  const movement = await frame.evaluate(() => {
    const original = data;
    const {body} = tables.get('preview');
    const view = body.viewport;
    const shape = row => JSON.stringify(Array.from(row.cells, cell =>
      [cell.colSpan, cell.getAttribute('aria-colindex'), cell.textContent]));
    const rows = original.rows.map(row => row.map((value, i) =>
      i > 3 && i % 5 < 3 ? value + '\nline' : value));
    try {
      renderData({...original, rows});
      const anchor = body.cellAt(body.body.rows[0], 250);
      const height = view.scrollHeight;
      const step = Math.ceil(view.clientWidth * 0.65);
      const right = view.scrollWidth - view.clientWidth;
      let changed = 0;
      for (const left of [step, 2*step, 3*step, 2*step, step, 0, right, right-step, right, 0]) {
        const previous = body.columns;
        view.scrollLeft = left;
        body.render();
        if (body.columns !== previous) changed++;
        if (left <= 3*step && left > 0 && !anchor.isConnected) throw Error('Replaced unchanged column');
        if (Math.abs(view.scrollHeight - height) > 2) throw Error('Height changed during horizontal scroll');
        for (const row of [body.body.rows[0], body.body.lastElementChild]) {
          if (shape(row) !== shape(body.createRow(Number(row.dataset.index)))) throw Error('Incorrect column gap');
        }
      }
      return changed;
    } finally {
      view.scrollLeft = 0;
      renderData(original);
    }
  });
  assert.ok(movement > 2, 'move the horizontal window in both directions');
  await setTableWrap(frame, false);
  await page.keyboard.press('Escape');
  assert.ok(await table.locator('tbody tr').first().locator('td').count() < 100);
  const height = td => td.evaluate(c => c.parentElement.getBoundingClientRect().height);
  async function checkOffscreenLine(column) {
    // Compact rows don't need the offscreen multiline value for height.
    // Verify the actual value and display index after scrolling it into view.
    const target = cell(0, column);
    await target.waitFor({ state: 'detached' });
    await table.locator('th').nth(column - 1).evaluate(th => th.scrollIntoView({ inline: 'center' }));
    assert.equal(await target.textContent(), 'a b');
    await table.evaluate(t => { t.parentElement.scrollLeft = 0; });
    await target.waitFor({ state: 'detached' });
  }
  await checkOffscreenLine(251);
  // Only this wrapped column should affect the height when outside the window.
  const compactHeight = await height(cell(0, 1));
  await table.locator('th').nth(250).evaluate(th => th.scrollIntoView({inline:'center'}));
  await cell(0, 251).click();
  await frame.locator('#wrap-cells').click();
  assert.equal(await table.locator('th .mode-icon.clip').count(), 499);
  await table.evaluate(t => { t.parentElement.scrollLeft = 0; });
  await cell(0, 1).waitFor();
  assert.ok(await height(cell(0, 1)) > compactHeight);
  assert.equal(await cell(0, 251).textContent(), 'a\nb');
  await cell(0, 1).click();
  await setTableWrap(frame, false);
  await cell(0, 251).waitFor({state:'detached'});
  await page.keyboard.press('Escape');
  const single = await height(cell(0, 1));
  await setTableWrap(frame, true);
  const wrapped = await height(cell(0, 1));
  assert.ok(wrapped > single);
  assert.equal(await cell(0, 251).textContent(), 'a\nb');
  await setTableWrap(frame, false);
  await table.evaluate(t => { t.parentElement.scrollTop = 800; });
  await cell(30, 1).waitFor();
  const top = await table.evaluate(t => {
    t.parentElement.scrollLeft = t.parentElement.scrollWidth;
    return t.parentElement.scrollTop;
  });
  await cell(30, 500).waitFor();
  assert.equal(await table.evaluate(t => t.parentElement.scrollTop), top);
  assert.equal(await cell(30, 500).textContent(), 'end 31');
  assert.ok(await cell(30, 500).evaluate(c => {
    const header = c.closest('table').tHead.rows[0].cells[499];
    return Math.abs(c.getBoundingClientRect().left - header.getBoundingClientRect().left) < 1;
  }));
  await cell(30, 500).click();
  const anchorTop = () => cell(30, 500).evaluate(td => td.getBoundingClientRect().top);
  const originalTop = await anchorTop();
  const originalHeight = await height(cell(30, 500));
  for (const wrap of [true, false]) {
    await setTableWrap(frame, wrap);
    assert.equal(await cell(30, 500).getAttribute('aria-selected'), 'true');
    assert.ok(Math.abs(await anchorTop() - originalTop) <= 2, 'selected row moved on wrap change');
    assert.equal(await cell(30, 251).count(), Number(wrap));
    // A collapsed border contributes half a pixel less at the table edge.
    const currentHeight = await height(cell(30, 500));
    if (wrap) assert.ok(currentHeight > originalHeight && Math.abs(currentHeight - wrapped) < 1);
    else assert.equal(currentHeight, originalHeight);
  }
  await cell(30, 500).click();
  await page.keyboard.press('Shift+ArrowLeft');
  assert.equal(await table.locator('td:focus').textContent(), '31498');
  await page.keyboard.press('Shift+Space');
  assert.deepEqual(await frame.evaluate(() => {
    const selection = tables.get('preview');
    const original = selection.copyRows;
    let result;
    try {
      selection.copyRows = ([r]) => { result = [r.length, r[0], r[250], r[499]]; };
      selection.copy();
      return result;
    } finally { selection.copyRows = original; }
  }), [500, '31', 'a\nb', 'end 31']);
  await frame.locator('#edit-start').click();
  await cell(30, 500).click();
  await page.keyboard.press('F2');
  assert.equal(await frame.locator('#edit-value').inputValue(), 'end 31');
  await frame.locator('#edit-value').fill('new\nvalue');
  await frame.locator('#edit-apply').click();
  assert.equal(await cell(30, 500).textContent(), 'new value');
  assert.equal(await table.locator('td:focus').textContent(), 'new value');
  assert.equal(await table.locator('td:focus').getAttribute('aria-colindex'), '500');
  await setTableWrap(frame, true);
  assert.equal(await cell(30, 500).textContent(), 'new\nvalue');
  await frame.locator('#edit-undo').click();
  assert.equal(await cell(30, 500).textContent(), 'end 31');
  await frame.locator('#edit-exit').click();
  const rightHeight = await height(cell(30, 500));
  await table.evaluate(t => { t.parentElement.scrollLeft = 0; });
  await cell(30, 1).waitFor();
  assert.ok(rightHeight > single);
  assert.equal(await height(cell(30, 1)), rightHeight);
  // Widths must survive rebuilding the sorted page without mounting all 500
  // columns. Keep one override on the far side of the horizontal window.
  await setWidth(frame, 499, 144);
  await setWidth(frame, 0, 128);
  await setWidth(frame, 0, 129);
  await checkWidth(frame, 0, 129);
  await setWidth(frame, 0, 128);
  await table.locator('.column-options').first().click();
  await frame.locator('[data-sort="desc"]').click();
  await table.locator('th[aria-sort="descending"]').waitFor();
  assert.equal(await cell(0, 1).textContent(), '100');
  await checkWidth(frame, 0, 128);
  await checkWidth(frame, 499, 144);
  assert.equal(await cell(0, 500).textContent(), 'end 100');
  assert.ok(await table.locator('tbody tr').first().locator('td').count() < 100);
  await table.evaluate(t => { t.parentElement.scrollLeft = t.parentElement.scrollWidth; });
  await cell(0, 499).waitFor();
  await checkWidth(frame, 499, 144);
  await table.evaluate(t => { t.parentElement.scrollLeft = 0; });
  await cell(0, 2).waitFor();
  await checkWidth(frame, 0, 128);
  // A filtered page may be too short for vertical virtualization.
  await table.locator('.column-options').first().click();
  await frame.locator('#operator').selectOption('eq');
  await frame.locator('#filter-value').fill('42');
  await frame.locator('#apply-filter').click();
  await frame.waitForFunction(() => document.querySelector('#data-range').textContent === '1–1 / 1 行');
  await setTableWrap(frame, false);
  assert.equal(await cell(0, 251).count(), 0);
  assert.equal(await cell(0, 1).textContent(), '42');
  await setTableWrap(frame, true);
  assert.equal(await cell(0, 251).textContent(), 'a\nb');
  await checkWidth(frame, 0, 128);
  await checkWidth(frame, 499, 144);
  await cell(0, 500).click();
  await page.keyboard.press('ArrowLeft');
  assert.equal(await table.locator('td:focus').textContent(), '42498');
  assert.equal(await cell(0, 500).textContent(), 'end 42');
  await closeEditor(page, frame);
  assert.equal(await sha256(path), hash);
  console.log('500-column scrolling, wrapping, navigation, copy and edits passed');
}

async function checkCombinedView(page, work) {
  const { DuckDBInstance } = await import('./runtime/duckdb.cjs');
  const db = await DuckDBInstance.create(':memory:');
  const name = 'combined-view.parquet';
  const path = join(work, name);
  const fields = Array.from({length: 124}, (_, i) => `i * 1000 + ${i+3} AS field_${i+3}`);
  try {
    const conn = await db.connect();
    try {
      await conn.run(`COPY (SELECT i AS id, i%2 AS team, i%7 AS score, ${fields.join(',')},
        CASE WHEN i=1 THEN repeat('a', 4096) ELSE 'answer ' || i END AS Reply
        FROM range(1,251) AS t(i)) TO '${path.replaceAll("'", "''")}' (FORMAT PARQUET)`);
    } finally { conn.disconnectSync(); }
  } finally { db.closeSync(); }
  const hash = await sha256(path);
  const frame = await openFromExplorer(page, name);
  await waitForState(frame, 'ready');
  const q = id => frame.locator('#' + id);
  const cell = (r, c) => frame.locator(`#preview tr[data-index="${r}"] td[aria-colindex="${c + 1}"]`);
  const header = i => frame.locator('#preview th').nth(i);
  const menu = i => header(i).locator('.column-options').click();
  const range = text => frame.locator('#data-range').filter({hasText:text}).waitFor();
  const copy = () => frame.evaluate(() => {
    const selection = tables.get('preview');
    const original = selection.copyRows;
    let result;
    try {
      selection.copyRows = (rows, partial) => { result = { rows, partial }; };
      selection.copy('headers');
      return result;
    } finally { selection.copyRows = original; }
  });
  assert.equal(await frame.locator('#show-columns, #columns-dialog, #pin-column, #detail-load, #sql-rows, #sql-count').count(), 0);
  assert.equal(await frame.locator('#preview th').count(), 128);
  await frame.evaluate(() => { window.firstPage = data; });
  await cell(0, 3).click();
  await page.keyboard.press('Shift+ArrowRight');
  const selected = await copy();
  assert.deepEqual(selected.rows, [['field_3', 'field_4'], ['1003', '1004']]);
  assert.ok(!selected.partial);
  const grip = frame.locator('#preview .width-grip').nth(4);
  await grip.scrollIntoViewIfNeeded();
  const bounds = await grip.boundingBox();
  const dragX = bounds.x + 3;
  const dragY = bounds.y + 6;
  await page.mouse.move(dragX, dragY);
  await page.mouse.down();
  await page.mouse.move(dragX - 120, dragY);
  assert.equal(await q('width-guide').textContent(), '64 px');
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.ok(await q('width-guide').isHidden() && await q('column-menu').isHidden());
  assert.deepEqual(await copy(), selected);
  await page.mouse.move(dragX, dragY);
  await page.mouse.down();
  await page.mouse.move(dragX + 50, dragY);
  const width = parseInt(await q('width-guide').textContent(), 10);
  await page.mouse.up();
  await checkWidth(frame, 4, width);
  assert.deepEqual(await copy(), selected);
  await grip.dblclick();
  assert.ok(await header(4).evaluate(th => !th.classList.contains('manual-width')));
  // Keep widths and modes in original file order, even for offscreen cells.
  await setWidth(frame, 4, 148);
  await checkWidth(frame, 4, 148);
  assert.equal(await frame.evaluate(() => window.firstPage === data), true);
  assert.deepEqual(await copy(), selected);
  await header(126).locator('.mode-icon').click();
  await q('clip-cells').click();
  await setWidth(frame, 127, 180);
  await cell(0, 127).click();
  assert.ok((await copy()).partial);
  await q('show-details').click();
  assert.match(await q('detail-position').textContent(), /^Reply · 表示順 1 行目 · 先頭部分のみ/);
  assert.ok(await q('detail-copy').isDisabled());
  await menu(0);
  await q('operator').selectOption('in');
  await q('filter-values').fill('1\n3\n5\n7\n9');
  await q('apply-filter').click();
  await range('1–5 / 5 行');
  assert.equal(await q('detail-value').textContent(), '');
  assert.ok(await q('detail-copy').isDisabled() && await q('show-details').isDisabled());
  await menu(127);
  await q('operator').selectOption('regex');
  await q('filter-pattern').fill('[');
  await q('filter-pattern').press('Enter');
  await q('filter-error').filter({hasText:'正規表現が無効'}).waitFor();
  const widthSummary = frame.locator('#width-controls summary');
  await widthSummary.click();
  await widthSummary.click();
  assert.ok(await q('filter-error').isVisible());
  assert.equal(await q('filter-pattern').inputValue(), '[');
  await range('1–5 / 5 行');
  await q('filter-pattern').fill('^answer [357]$');
  await frame.evaluate(() => {
    element('apply-filter').click();
    element('cancel').click();
  });
  await waitForState(frame, 'cancelled');
  assert.equal(await q('filter-pattern').inputValue(), '^answer [357]$');
  await range('1–5 / 5 行');
  assert.equal(await q('detail-value').textContent(), '');
  assert.ok(await q('detail-copy').isDisabled());
  await q('filter-pattern').press('Enter');
  await range('1–3 / 3 行');
  await cell(1, 127).click();
  assert.equal(await q('detail-value').textContent(), 'answer 5');
  assert.deepEqual((await copy()).rows, [['Reply'],['answer 5']]);
  assert.ok(await q('detail-copy').isEnabled());
  await checkWidth(frame, 127, 180);
  assert.equal(await header(126).locator('.mode-icon.clip').count(), 1);
  await q('clear-view').click();
  await range('1–100 / 250 行');
  assert.equal(await q('detail-value').textContent(), '');
  assert.ok(await q('detail-copy').isDisabled());
  await menu(1);
  await q('operator').selectOption('in');
  await q('filter-values').fill('1\n3');
  await q('apply-filter').click();
  await range('1–100 / 125 行');
  await menu(127);
  await q('operator').selectOption('regex');
  await q('filter-pattern').fill('^answer [0-9]+$');
  await q('apply-filter').click();
  await range('1–100 / 124 行');
  await menu(0);
  await frame.locator('[data-sort="desc"]').click();
  await frame.locator('#preview th[aria-sort="descending"]').waitFor();
  await q('data-next').click();
  await range('101–124 / 124 行');
  assert.deepEqual(await frame.evaluate(() => data.rows.map(r => Number(r[0]))),
    Array.from({length:24}, (_, n) => 49 - 2*n));
  await cell(0, 127).click();
  assert.equal(await q('detail-position').textContent(), 'Reply · 表示順 101 行目');
  assert.equal(await q('detail-value').textContent(), 'answer 49');
  await q('edit-start').click();
  await cell(0, 127).click();
  await page.keyboard.press('F2');
  // An edit must never move to a different source row while the dialog is open.
  await q('edit-value').fill('wrong row');
  await frame.evaluate(() => {
    const original = data.rowIds[0];
    data.rowIds[0] = data.rowIds[1];
    document.getElementById('edit-apply').click();
    data.rowIds[0] = original;
  });
  await q('edit-dialog').waitFor({ state: 'hidden' });
  assert.ok(await q('edit-save').isDisabled());
  await cell(0, 127).click();
  await page.keyboard.press('F2');
  await q('edit-value').fill('revised\nanswer');
  await q('edit-apply').click();
  assert.equal(await q('detail-value').textContent(), 'revised\nanswer');
  assert.deepEqual((await copy()).rows, [['Reply'],['revised\nanswer']]);
  await q('edit-undo').click();
  assert.equal(await q('detail-value').textContent(), 'answer 49');
  await q('edit-exit').click();
  await q('detail-close').click();
  assert.ok(await cell(0, 127).evaluate(td => td === document.activeElement));
  await checkWidth(frame, 127, 180);
  await q('clear-view').click();
  await range('1–100 / 250 行');
  assert.equal(await header(126).locator('.mode-icon.clip').count(), 1);
  await checkWidth(frame, 127, 180);
  // Simulate host invalidation without modifying the original file.
  await frame.evaluate(() => renderData({...data, revision: 'updated'}));
  assert.equal(await frame.locator('#preview .manual-width').count(), 0);
  assert.equal(await frame.locator('#preview .mode-icon.clip').count(), 0);
  await setWidth(frame, 0, 96);
  await setWidth(frame, 1, 64);
  await setWidth(frame, 2, 112);
  // Replay shorter pages with the same schema and original column numbers.
  for (const count of [100, 41, 40, 1, 0]) {
    await frame.evaluate(n => renderData({...data, rows: data.rows.slice(0, n)}), count);
    assert.equal(await q('preview').evaluate(t => t.parentElement.classList.contains('virtual')), count > 40);
    if (count === 0) {
      assert.ok(await q('show-details').isDisabled());
      assert.ok(await q('wrap-cells').isDisabled() && await q('display-all').isDisabled());
    }
    for (const [i, width] of [96, 64, 112].entries()) await checkWidth(frame, i, width);
  }
  await frame.evaluate(() => renderData({...data, columns: data.columns.map((c, i) =>
    i === 1 ? {...c, name: 'renamed'} : c)}));
  assert.equal(await frame.locator('#preview .manual-width').count(), 0);
  await closeEditor(page, frame);
  assert.equal(await sha256(path), hash);
  console.log('Combined Parquet display, widths, cell details, list and regex filters, sorting and paging passed.');
}

async function checkWrapping(page, work, capture) {
  const { DuckDBInstance } = await import('./runtime/duckdb.cjs');
  const db = await DuckDBInstance.create(':memory:');
  const name = 'wrapping.parquet';
  const path = join(work, name);
  try {
    const conn = await db.connect();
    try {
      await conn.run(`COPY (SELECT i, CASE i WHEN 5 THEN NULL WHEN 6 THEN '' WHEN 7 THEN 'NULL'
        WHEN 8 THEN '  <b>日本語</b>' || chr(9) || '"test"' WHEN 9 THEN '=1+1'
        ELSE 'line ' || i || chr(10) || 'next' END AS lines,
        repeat('a',3999) || CASE i WHEN 1 THEN '…' ELSE '🪿' END AS answer
        FROM range(141) AS t(i)) TO '${path.replaceAll("'", "''")}' (FORMAT PARQUET)`);
    } finally { conn.disconnectSync(); }
  } finally { db.closeSync(); }
  const hash = await sha256(path);
  const frame = await openFromExplorer(page, name);
  await waitForState(frame, 'ready');
  const toggle = frame.getByRole('button', { name: '折り返し', exact: true });
  const clip = frame.locator('#clip-cells');
  const cell = (row, column) => frame.locator(`#preview tr[data-index="${row}"] td`).nth(column);
  assert.ok(await toggle.isDisabled() && await clip.isDisabled() && await frame.locator('#display-all').isDisabled());
  assert.equal(await cell(0, 1).textContent(), 'line 0\nnext');
  const icon = frame.locator('#preview th .mode-icon').nth(1);
  await icon.click();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(await frame.locator('#display-column').textContent(), await frame.locator('#preview th').nth(1).textContent());
  await clip.click();
  assert.equal(await clip.getAttribute('aria-pressed'), 'true');
  assert.equal(await cell(0, 1).evaluate(td => getComputedStyle(td).verticalAlign), 'top');
  await capture('column-display');
  assert.ok((await icon.getAttribute('aria-label')).endsWith('1行で省略'));
  assert.equal(await cell(0, 1).textContent(), 'line 0 next');
  assert.equal(await cell(0, 2).evaluate(td => getComputedStyle(td).whiteSpace), 'pre-wrap');
  await setWidth(frame, 1, 80);
  await checkWidth(frame, 1, 80);
  assert.ok(await cell(0, 1).evaluate(td => td.scrollWidth > td.clientWidth));
  await setWidth(frame, 1, 200);
  assert.ok(await cell(0, 1).evaluate(td => td.scrollWidth <= td.clientWidth));
  await setWidth(frame, 1, null);
  await cell(0, 1).click();
  await page.keyboard.press('Control+Space');
  assert.equal(await frame.locator('#preview th[aria-selected]').count(), 1);
  await page.keyboard.press('Alt+ArrowUp');
  assert.ok(await clip.evaluate(button => document.activeElement === button));
  await toggle.press('Space');
  assert.equal(await cell(0, 1).textContent(), 'line 0\nnext');
  await cell(0, 0).click();
  await page.keyboard.press('Shift+ArrowRight');
  await clip.click();
  assert.equal(await frame.locator('#preview th .mode-icon.clip').count(), 1);
  assert.equal(await cell(0, 0).getAttribute('aria-selected'), 'true');
  assert.equal(await cell(0, 1).getAttribute('aria-selected'), 'true');
  await setTableWrap(frame, true);
  assert.equal(await cell(0, 1).textContent(), 'line 0\nnext');
  await setTableWrap(frame, false);
  await page.keyboard.press('Escape');
  assert.ok(await clip.isDisabled());
  assert.equal(await cell(0, 1).textContent(), 'line 0 next');
  assert.equal(await cell(0, 2).textContent(), await cell(1, 2).textContent());
  const previewWarning = '先頭部分のみ。表の表示上限は 1 セル 4,000 文字相当です。';
  assert.ok((await cell(0, 2).getAttribute('title')).startsWith(previewWarning));
  assert.ok((await cell(0, 2).getAttribute('aria-label')).startsWith(previewWarning));
  assert.equal(await cell(1, 2).getAttribute('title'), null);
  assert.equal(await cell(1, 2).getAttribute('aria-label'), null);
  const detail = frame.locator('#cell-details');
  const show = frame.locator('#show-details');
  const text = frame.locator('#detail-value');
  const position = frame.locator('#detail-position');
  const copyCell = () => frame.evaluate(() => {
    const selection = tables.get('preview');
    const original = selection.copyRows;
    let result = null;
    try {
      selection.copyRows = (rows, partial) => { result = [rows, partial, protectFormulas.checked]; };
      element('detail-copy').click();
      return result;
    } finally { selection.copyRows = original; }
  });
  assert.ok(await detail.isHidden() && await show.isDisabled());
  await cell(4, 1).click();
  await show.click();
  assert.equal(await text.textContent(), 'line 4\nnext');
  await capture('cell-details');
  assert.deepEqual(await copyCell(), [[['line 4\nnext']], false, true]);
  for (const [label, value] of [['NULL', 'NULL'], ['空文字', ''], ['文字列', 'NULL']]) {
    await page.keyboard.press('Shift+ArrowDown');
    assert.ok((await position.textContent()).endsWith(' · ' + label));
    assert.deepEqual(await copyCell(), [[[value]], false, true]);
  }
  await page.keyboard.press('ArrowDown');
  assert.equal(await text.textContent(), '  <b>日本語</b>\t"test"');
  assert.equal(await text.locator('b').count(), 0);
  await page.keyboard.press('ArrowDown');
  await frame.locator('#protect-formulas').uncheck();
  assert.match(await frame.locator('#detail-hint').textContent(), /数式対策オフ/);
  assert.deepEqual(await copyCell(), [[['=1+1']], false, false]);
  await frame.locator('#protect-formulas').check();
  assert.deepEqual(await copyCell(), [[['=1+1']], false, true]);
  await cell(0, 2).click();
  assert.equal(await copyCell(), null);
  assert.ok((await position.textContent()).includes(previewWarning));
  assert.equal(await frame.locator('#detail-load').count(), 0);
  await page.keyboard.press('ArrowDown');
  assert.deepEqual(await copyCell(), [[['a'.repeat(3999) + '…']], false, true]);
  const size = await cell(0, 2).evaluate(td => ({
    scroll: td.scrollWidth, width: td.clientWidth, content: parseFloat(getComputedStyle(td).width),
    overflow: getComputedStyle(td).textOverflow, limit: 32 * parseFloat(getComputedStyle(document.documentElement).fontSize),
  }));
  // A collapsed table border contributes half a CSS pixel to the measured cell.
  assert.ok(size.scroll > size.width && size.overflow === 'ellipsis' && size.content <= size.limit + 0.5, JSON.stringify(size));
  assert.equal(await position.textContent(), 'answer · 表示順 2 行目');
  assert.equal(await text.textContent(), 'a'.repeat(3999) + '…');
  await page.keyboard.press('Escape');
  assert.ok(await detail.isHidden());
  assert.equal(await text.textContent(), '');
  assert.ok(await cell(1, 2).evaluate(td => td === document.activeElement));
  await cell(3, 1).click();
  await page.keyboard.press('Shift+ArrowDown');
  const copy = () => frame.evaluate(() => {
    const selection = tables.get('preview');
    const original = selection.copyRows;
    let result;
    try {
      selection.copyRows = (rows, partial) => { result = [rows, partial]; };
      selection.copy();
      return result;
    } finally { selection.copyRows = original; }
  });
  assert.deepEqual(await copy(), [[['line 3\nnext'], ['line 4\nnext']], false]);
  const anchor = () => cell(4, 1).evaluate(td => td.getBoundingClientRect().top -
    td.closest('table').tHead.getBoundingClientRect().bottom);
  const before = await anchor();
  await setTableWrap(frame, true);
  await delay(500);
  assert.ok(Math.abs(await anchor() - before) <= 2, 'the selected row stays in place');
  assert.equal(await cell(4, 1).textContent(), 'line 4\nnext');
  assert.ok(await cell(4, 2).evaluate(td =>
    td.clientHeight > 100 && td.scrollHeight <= td.clientHeight + 1 &&
    td.scrollWidth <= td.clientWidth + 1 && td.textContent === 'a'.repeat(3999) + '…'),
    'the full received preview fits when wrapped');
  assert.deepEqual(await copy(), [[['line 3\nnext'], ['line 4\nnext']], false]);
  await setTableWrap(frame, false);
  await cell(0, 2).click();
  assert.equal((await copy())[1], true);
  await show.click();
  await frame.locator('#edit-start').click();
  await page.keyboard.press('Enter');
  assert.ok(await frame.locator('#edit-dialog').isHidden());
  await cell(1, 2).click();
  await page.keyboard.press('Enter');
  await frame.locator('#edit-value').fill('a\nb');
  await frame.locator('#edit-apply').click();
  assert.equal(await cell(1, 2).textContent(), 'a b');
  assert.equal(await text.textContent(), 'a\nb');
  await page.keyboard.press('Enter');
  await frame.locator('#edit-value').press('Escape');
  assert.ok(await detail.isVisible() && await frame.locator('#edit-dialog').isHidden());
  await frame.locator('#preview .column-options').nth(2).click();
  assert.ok(await frame.locator('#operator').isDisabled());
  assert.ok(await frame.locator('[data-sort="desc"]').isDisabled());
  await page.keyboard.press('Escape');
  await setWidth(frame, 2, 160);
  assert.ok(await detail.isVisible());
  await checkWidth(frame, 2, 160);
  await setTableWrap(frame, true);
  assert.equal(await cell(1, 2).textContent(), 'a\nb');
  await checkWidth(frame, 2, 160);
  await setWidth(frame, 2, null);
  assert.equal(await text.textContent(), 'a\nb');
  await frame.locator('#edit-undo').click();
  await frame.locator('#edit-exit').click();
  // Count even transient rows. Pruning after layout still allocates every cell.
  assert.equal(await text.textContent(), 'a'.repeat(3999) + '…');
  await frame.locator('#detail-close').click();
  await frame.evaluate(() => {
    const body = tables.get('preview').body;
    const create = body.createRow;
    const roles = [];
    body.createRow = function(index) {
      roles.push(this.table.getAttribute('role'));
      return create.call(this, index);
    };
    window.finishRowRoles = () => {
      delete body.createRow;
      return roles;
    };
  });
  await frame.locator('#data-next').click();
  await frame.getByText('101–141 / 141 行', { exact: true }).waitFor();
  assert.equal(await frame.locator('#preview th .mode-icon.clip').count(), 0);
  assert.deepEqual(await frame.evaluate(() => window.finishRowRoles()), ['grid']);
  await cell(0, 0).press('ArrowDown');
  assert.equal(await cell(1, 0).evaluate(td => td === document.activeElement && td.textContent === '101'), true);
  await page.keyboard.press('ArrowUp');
  assert.equal(await cell(0, 0).evaluate(td => td === document.activeElement), true);
  assert.equal(await frame.evaluate(() => tables.get('preview').body.reveal(40)?.cells[0].textContent), '140');
  await frame.evaluate(() => { tables.get('preview').body.reveal(0); });
  await frame.locator('#schema-tab').click();
  await frame.locator('#data-tab').click();
  assert.equal(await frame.locator('#preview th .mode-icon.clip').count(), 0);
  await setTableWrap(frame, false);
  assert.equal(await cell(0, 1).textContent(), 'line 100 next');
  assert.ok(await frame.locator('#preview').evaluate(table => table.parentElement.classList.contains('virtual')));
  await frame.locator('#preview .column-options').first().click();
  await frame.locator('#operator').selectOption('gt');
  await frame.locator('#filter-value').fill('100');
  await frame.locator('#apply-filter').click();
  await frame.getByText('1–40 / 40 行', { exact: true }).waitFor();
  assert.equal(await frame.locator('#preview tbody tr').count(), 40);
  assert.equal(await cell(0, 1).textContent(), 'line 101 next');
  await setTableWrap(frame, true);
  assert.equal(await cell(0, 1).textContent(), 'line 101\nnext');
  await frame.locator('#preview .column-options').first().click();
  await frame.locator('[data-sort="desc"]').click();
  await frame.locator('#preview th[aria-sort="descending"]').waitFor();
  assert.equal(await cell(0, 1).textContent(), 'line 140\nnext');
  assert.equal(await frame.locator('#preview th .mode-icon.clip').count(), 0);
  await closeEditor(page, frame);
  assert.equal(await sha256(path), hash);
  console.log('Parquet wrapping, selection, copy, edit boundaries and paging passed.');
}

const { stdout: codePath } = await run('which', ['code']);
const cli = await realpath(codePath.trim());
const code = resolve(dirname(cli), '../../../MacOS/Code');
const scratch = await mkdtemp(join(tmpdir(), 'goose-parade-vsix-'));
const work = join(scratch, 'fixtures');
const userData = join(scratch, 'profile');
const contextArgs = ['--user-data-dir', userData, '--extensions-dir', join(scratch, 'extensions')];
let child;
let browser;
try {
  await mkdir(work);
  await mkdir(join(userData, 'User'), { recursive: true });
  await writeFile(join(userData, 'User', 'settings.json'), JSON.stringify({
    'telemetry.telemetryLevel': 'off',
    'files.simpleDialog.enable': true,
    'window.menuStyle': 'custom',
    'window.dialogStyle': 'custom',
    'extensions.autoUpdate': false,
    'extensions.autoCheckUpdates': false,
    'update.mode': 'none',
    'workbench.startupEditor': 'none',
    // Keep Explorer file-path tooltips from covering Webview controls.
    'workbench.hover.delay': 10000,
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'window.restoreWindows': 'none',
  }));
  for (const [name, visibleName] of files) {
    await mkdir(dirname(join(work, visibleName)), { recursive: true });
    await copyFile(new URL(name, fixtureDirectory), join(work, visibleName));
  }
  const originalHashes = await Promise.all(files.map(([, name]) => sha256(join(work, name))));
  const catalog = join(work, 'catalog.csv');
  const csvText = '\uFEFF商品コード,商品名,価格\r\n0004,りんご,150\r\n0002,みかん,210\r\n0001,ぶどう,480\r\n';
  await writeFile(catalog, csvText);

  const connectionCheck = `const client = require('node:net').connect({host: '192.0.2.1', port: 80});
    client.once('error', (error) => process.exit(['EPERM', 'EACCES'].includes(error.code) ? 0 : 1));
    client.once('connect', () => process.exit(1));
    setTimeout(() => process.exit(1), 2000);`;
  await run(sandbox, ['-p', profile, process.execPath, '-e', connectionCheck], { env, timeout: 4000 });

  if (development) {
    contextArgs.push('--extensionDevelopmentPath=' + fileURLToPath(new URL('./', import.meta.url)));
  } else {
    const cliArgs = ['-p', profile, cli, ...contextArgs];
    await run(sandbox, [...cliArgs, '--install-extension', archive], { env, timeout: 30_000 });
    const installed = await run(sandbox, [...cliArgs, '--list-extensions', '--show-versions'], { env, timeout: 8000 });
    assert.deepEqual(installed.stdout.trim().split('\n'), [extensionId], 'clean profile has only the installed probe');
  }

  // Electron's renderer sandbox cannot be nested under sandbox-exec on this host.
  child = spawn(sandbox, ['-p', profile, code, ...contextArgs, '--no-sandbox',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    '--locale=en', '--skip-welcome', '--skip-release-notes', '--new-window', work], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  browser = await chromium.connectOverCDP(await devToolsEndpoint(child));
  const context = browser.contexts()[0];
  const page = context.pages().find((candidate) => candidate.url().includes('workbench'))
    ?? await context.waitForEvent('page', { timeout: 15_000 });
  page.setDefaultTimeout(8_000);
  await page.locator('.monaco-workbench').waitFor({ timeout: 20_000 });

  const capture = async (name) => {
    if (process.env.GOOSE_PARADE_CAPTURE !== '1') return;
    const dir = fileURLToPath(new URL('../../.local/phase-3/ui/', import.meta.url));
    await mkdir(dir, { recursive: true });
    await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' });
  };
  const saveInput = page.locator('.quick-input-widget input:visible').first();
  const settings = join(userData, 'User', 'settings.json');
  const fileItem = page.getByRole('treeitem').filter({ hasText: 'required.parquet' });
  const englishTitle = 'Open SQL in GOOSE PARADE';
  const japaneseTitle = 'GOOSE PARADE で SQL を開く';

  async function sqlMenu(title) {
    await page.keyboard.press('Meta+Shift+E');
    const command = page.getByText(title, { exact: true });
    // VS Code observes changes to the temporary settings file asynchronously.
    for (let attempt = 0; attempt < 12; attempt++) {
      await fileItem.click({ button: 'right' });
      await delay(300);
      if (await command.first().isVisible()) break;
      await page.keyboard.press('Escape');
    }
    assert.equal(await command.count(), 1);
    assert.equal(await page.getByText(title === englishTitle ? japaneseTitle : englishTitle, { exact: true }).count(), 0);
    return command;
  }

  // The first menu and palette must be localized before the extension is activated.
  await sqlMenu(englishTitle);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Meta+Shift+P');
  await saveInput.fill('>GOOSE PARADE');
  const palette = page.locator('.quick-input-widget .monaco-list-row').filter({ hasText: 'GOOSE PARADE' });
  await palette.filter({ hasText: englishTitle }).first().waitFor();
  assert.equal(await palette.count(), 1);
  await page.keyboard.press('Escape');
  await (await sqlMenu(englishTitle)).click();
  const automatic = await findEditor(page, 'html[lang=en] #run');
  await waitForState(automatic, 'ready');
  assert.equal(await automatic.locator('#run').innerText(), 'Run');
  await closeEditor(page, automatic);
  const defaults = JSON.parse(await readFile(settings, 'utf8'));
  await writeFile(settings, JSON.stringify({ ...defaults, 'goose-parade.language': 'ja' }));
  await sqlMenu(japaneseTitle);
  await page.keyboard.press('Escape');
  console.log('Automatic English menus and editor, then explicit Japanese menu passed.');

  async function checkMulti() {
    await page.setViewportSize({ width: 1240, height: 735 });
    // Open the Explorer selection in a separate SQL panel.
    await page.keyboard.press('Meta+Shift+E');
    const item = (name) => page.getByRole('treeitem').filter({ hasText: name });
    // Expand from the bottom so the other folder stays in place.
    const parts = item('part-000.parquet');
    await item('year=2026').click();
    await parts.first().waitFor();
    await item('year=2025').click();
    await parts.nth(1).waitFor();
    await parts.first().getByText('part-000.parquet', { exact: true }).click();
    await waitForState(await findEditor(page).catch(async (error) => {
      await capture('failed-part');
      throw error;
    }), 'ready');
    await parts.nth(1).click({ modifiers: ['Meta'] });
    await parts.nth(1).click({ button: 'right' });
    const openSql = page.getByText('GOOSE PARADE で SQL を開く', { exact: true }).first();
    await openSql.waitFor();
    // VS Code ignores pointer releases immediately after the context menu opens.
    await delay(300);
    await capture('explorer');
    await openSql.click();
    const multi = await findEditor(page, '#sources-count:text-is("テーブル 2")').catch(async (error) => {
      await capture('failed-open');
      throw error;
    });
    await waitForState(multi, 'ready');
    assert.ok(await multi.locator('#sql').isVisible());
    assert.ok(await multi.locator('#request-open').isHidden());
    assert.ok(await multi.locator('#sql-target').isVisible());
    const input = multi.locator('#query');
    assert.match(await input.inputValue(), /^SELECT \* FROM 'year=202[56]\/part-000\.parquet' LIMIT 100$/);
    await multi.locator('#source-links').getByText(files[3][1], { exact: true }).click();
    assert.equal(await input.inputValue(), `SELECT * FROM '${files[3][1]}' LIMIT 100`);
    const runMulti = async (sql) => {
      await input.fill(sql);
      await multi.locator('#run').click();
    };
    await multi.locator('#source-links').getByText('part_000_union', { exact: true }).click();
    assert.equal(await input.inputValue(), 'SELECT * FROM "part_000_union" LIMIT 100');
    await multi.locator('#sources-trigger').click();
    await multi.getByRole('button', { name: 'part_000_union の名前を変更' }).click();
    await saveInput.waitFor();
    await saveInput.fill('orders_by_year');
    await saveInput.press('Enter');
    await multi.locator('#source-links').getByText('orders_by_year', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), 'SELECT * FROM "orders_by_year" LIMIT 100');
    await runMulti('SELECT count(*) AS rows_total FROM orders_by_year');
    await multi.locator('#sql-result td').getByText('14', { exact: true }).waitFor();
    await input.fill("SELECT count(*) AS matched\nFROM 'year=2025/part-000.parquet' a\nJOIN ");
    await multi.locator('#source-links').getByText(files[4][1], { exact: true }).click();
    assert.ok((await input.inputValue()).endsWith("JOIN 'year=2026/part-000.parquet'"));
    await input.press('End');
    await input.pressSequentially(' b ON a.row_id = b.row_id');
    await multi.locator('#run').click();
    await multi.locator('#sql-result td').getByText('7', { exact: true }).waitFor();
    await capture('path-join');
    const menu = multi.locator('#sources-menu');
    await multi.locator('#sources-trigger').click();
    await menu.getByText(files[3][1], { exact: true }).waitFor();
    const removed = await menu.locator('.source-row').filter({ hasText: '別名 · part_000_2' }).locator('code').innerText();
    await capture('multiple');
    await menu.getByRole('button', { name: 'part_000_2 の名前を変更' }).click();
    await saveInput.waitFor();
    await saveInput.fill('returns_02');
    await saveInput.press('Enter');
    await menu.getByText('別名 · returns_02', { exact: true }).waitFor({ state: 'attached' });
    assert.ok(await multi.locator('#export-csv').isHidden());
    await runMulti('SELECT count(*) FROM part_000_2');
    await multi.locator('#sql-feedback[data-state="error"]').waitFor();
    await runMulti('SELECT count(*) FROM returns_02');
    await multi.locator('#sql-result td').getByText('7', { exact: true }).waitFor();
    await multi.locator('#data-tab').click();
    const preview = multi.locator('#preview-source');
    await preview.selectOption({ label: removed });
    await waitForState(multi, 'ready');
    assert.equal(await multi.locator('#preview tbody tr').count(), 7);
    const currentId = await preview.inputValue();
    const otherId = await preview.evaluate(select => [...select.options].find(o => o.value !== select.value).value);
    await setTableWrap(multi, false);
    await preview.selectOption(otherId);
    await waitForState(multi, 'ready');
    assert.ok(await multi.locator('#preview th').count() > 1);
    assert.equal(await multi.locator('#preview th .mode-icon').first().evaluate(icon => icon.classList.contains('clip')), false);
    await preview.selectOption(currentId);
    await waitForState(multi, 'ready');
    assert.ok(await multi.locator('#preview th').count() > 1);
    assert.equal(await multi.locator('#preview th .mode-icon').first().evaluate(icon => icon.classList.contains('clip')), true);
    await multi.locator('#sql-tab').click();
    await multi.locator('#sources-trigger').click();
    await menu.getByRole('button', { name: 'returns_02 を一覧から外す' }).click();
    await multi.getByText('テーブル 1', { exact: true }).waitFor();
    await waitForState(multi, 'ready');
    await runMulti(`SELECT * FROM '${removed}'`);
    await multi.locator('#sql-feedback[data-state="error"]').waitFor();
    await multi.locator('#sources-trigger').click();
    await multi.locator('#add-source').click();
    await saveInput.waitFor();
    await saveInput.fill(join(work, removed));
    await saveInput.press('Enter');
    await multi.getByText('テーブル 2', { exact: true }).waitFor();
    await runMulti("SELECT row_id FROM 'year=2025/part-000.parquet' UNION ALL SELECT row_id FROM 'year=2026/part-000.parquet'");
    await multi.getByText(/^14 行 ·/).waitFor();
    await capture('union');
    await multi.locator('#compare-tab').click();
    await multi.getByText('スキーマ比較', { exact: true }).click();
    await multi.locator('#compare-run').click();
    await multi.getByText(/^スキーマ一致/).waitFor();
    await multi.locator('#compare-notes').filter({ hasText: /値の違い/ }).waitFor();
    assert.ok(await multi.locator('#compare-key').isHidden());
    await multi.getByText('行データ比較', { exact: true }).click();
    await multi.locator('#compare-run').click();
    await multi.getByText(/^行データ一致/).waitFor();
    await multi.locator('#compare-key').click();
    await multi.locator('#compare-choices').getByRole('checkbox', { name: 'row_id' }).check();
    await page.keyboard.press('Escape');
    await multi.locator('#compare-run').click();
    await multi.locator('#compare-notes').filter({ hasText: /すべての行が一致/ }).waitFor();
    assert.ok(await multi.locator('#compare-save').isVisible());
    assert.ok(await multi.locator('#copy-actions').isHidden());
    await multi.locator('#compare-add').click();
    await saveInput.waitFor();
    await saveInput.fill(join(work, 'empty.parquet'));
    await saveInput.press('Enter');
    await multi.locator('#compare-right option').nth(2).waitFor({ state: 'attached' });
    assert.equal(await multi.locator('#compare-right option:checked').innerText(), 'empty.parquet');
    await multi.locator('#compare-run').click();
    await multi.getByText('変更前のみ 7 行 · 変更後のみ 0 行', { exact: true }).waitFor();
    assert.equal(await multi.locator('#compare-table-0 tbody tr').count(), 7);
    assert.equal(await multi.locator('#compare-table-1 tbody tr').count(), 0);
    await capture('compare');
    return multi;
  }

  await checkCombinedView(page, work);
  await checkWrapping(page, work, capture);
  const populated = await openFromExplorer(page, files[0][1]);
  await waitForState(populated, 'ready');
  assert.equal(await populated.locator('#status[role="status"], #sql-source-message[role="status"]').count(), 2);
  assert.equal(await populated.locator('#protect-formulas').evaluate((input) =>
    document.getElementById(input.getAttribute('aria-describedby')).textContent), await populated.locator('#output-note').getAttribute('title'));
  assert.ok(await populated.locator('#csv-options').isHidden());
  assert.equal(await populated.locator('html').getAttribute('lang'), 'ja');
  assert.equal(await populated.locator('#status').innerText(), '1,048,576 行 · 5 列 · 28,025,727 バイト');
  const mounted = await populated.locator('#preview tbody tr td:first-child').allTextContents();
  assert.ok(mounted.length > 1 && mounted.length < 100);
  assert.deepEqual(mounted, Array.from({ length: mounted.length }, (_, index) => String(index + 1)));
  assert.equal(await populated.locator('#preview tbody tr').first().locator('td').nth(2).innerText(), '9007199254740993');

  await page.setViewportSize({ width: 600, height: 670 });
  await populated.waitForFunction(() => innerWidth <= 620);
  await checkWidthMenu(populated, '列幅の設定');
  await setTableWrap(populated, true);
  await setTableWrap(populated, false);
  await page.keyboard.press('Escape');
  await checkBrand(populated, false);
  await capture('brand-compact');
  await page.setViewportSize({ width: 900, height: 670 });
  const grid = populated.locator('#data .scroll');
  const narrow = await grid.evaluate((scroll) => {
    const row = scroll.querySelector('tbody tr');
    const range = document.createRange();
    range.selectNodeContents(row.cells[4]);
    return {
      tableScrolls: scroll.scrollWidth > scroll.clientWidth,
      pageScrolls: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      timestampFits: range.getBoundingClientRect().height <= row.cells[0].getBoundingClientRect().height,
    };
  });
  assert.deepEqual(narrow, { tableScrolls: true, pageScrolls: false, timestampFits: true });
  const copyTrigger = populated.getByRole('button', { name: 'コピー', exact: true });
  const copyMenu = populated.locator('#copy-menu');
  await copyTrigger.press('Enter');
  await copyMenu.locator('#select-all:focus').waitFor();
  assert.ok(await copyMenu.getByRole('button', { name: '選択範囲をコピー' }).isDisabled());
  const triggerBounds = await copyTrigger.boundingBox();
  const menuBounds = await copyMenu.boundingBox();
  assert.ok(Math.abs(menuBounds.x + menuBounds.width - triggerBounds.x - triggerBounds.width) <= 2,
    'the copy menu aligns with its trigger at a narrow width');
  await copyMenu.locator('#select-all').press('Escape');
  await copyMenu.waitFor({ state: 'hidden' });
  assert.ok(await populated.locator('#copy-menu-trigger:focus').isVisible());
  await grid.locator('tbody td').first().click();
  for (let column = 1; column < 5; column++) await page.keyboard.press('Shift+ArrowRight');
  assert.equal(await grid.locator('td[aria-selected="true"]').count(), 5);
  assert.ok(await grid.evaluate((scroll) => scroll.scrollLeft > 0), 'arrow keys reach columns beyond the visible table');
  await page.setViewportSize({ width: 1240, height: 735 });

  await populated.locator('#preview tbody tr').first().locator('td').first().click();
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Shift+ArrowDown');
  assert.equal(await populated.locator('#preview td[aria-selected="true"]').count(), 4);
  await page.keyboard.press('Meta+a');
  assert.equal(await grid.locator('td:not([aria-selected="true"])').count(), 0);
  await grid.evaluate((scroll) => { scroll.scrollTop = scroll.scrollHeight; });
  await grid.locator('tr[data-index="99"]').waitFor();
  assert.equal(await grid.locator('tr[data-index="0"]').count(), 0);
  assert.equal(await grid.locator('tr[data-index="99"] td').first().innerText(), '100');
  assert.equal(await grid.locator('td:not([aria-selected="true"])').count(), 0);
  // Capture the rows sent to the host without overwriting the developer's clipboard.
  const copied = await grid.evaluate(() => {
    const selection = tables.get('preview');
    const original = selection.copyRows;
    let rows;
    try {
      selection.copyRows = (value) => { rows = value; };
      selection.copy('headers');
      return [rows.length, rows[0][0], rows[1][0], rows.at(-1)[0]];
    } finally {
      selection.copyRows = original;
    }
  });
  assert.deepEqual(copied, [101, 'row_id', '1', '100']);
  await grid.locator('tr[data-index="99"] td').first().click();
  await page.keyboard.press('Shift+Space');
  assert.equal(await grid.locator('td[aria-selected="true"]').count(), 5);
  await grid.evaluate((scroll) => { scroll.scrollTop = 0; });
  await grid.locator('tr[data-index="0"]').waitFor();
  // A delayed Explorer file hover can also overlap the first cell.
  await page.mouse.move(5, 5);
  await page.keyboard.press('Escape');
  await grid.locator('tr[data-index="0"] td').first().click();
  for (let i = 0; i < 25; i++) await page.keyboard.press('Shift+ArrowDown');
  assert.equal(await grid.locator('td:focus').innerText(), '26');
  assert.ok(await grid.evaluate((scroll) => scroll.scrollTop > 0));
  await populated.locator('#preview th').nth(1).click();
  // Virtual scrolling can mount a different set of rows between two locator calls.
  const selectedPerRow = await grid.locator('tbody tr').evaluateAll((rows) =>
    rows.map((row) => row.querySelectorAll('td[aria-selected="true"]').length));
  assert.ok(selectedPerRow.length && selectedPerRow.every((count) => count === 1));

  const pager = populated.locator('#data-actions .paging');
  const nextPage = pager.getByRole('button', { name: '次のページ' });
  const prevPage = pager.getByRole('button', { name: '前のページ' });
  assert.ok(await prevPage.isDisabled());
  assert.equal(await pager.locator('button svg').count(), 2);
  const initialPosition = await nextPage.boundingBox();
  await nextPage.click();
  await populated.getByText('101–200 / 1,048,576 行', { exact: true }).waitFor();
  assert.deepEqual(await nextPage.boundingBox(), initialPosition);
  assert.equal(await populated.locator('#preview tbody tr td:first-child').first().innerText(), '101');
  assert.equal(await populated.locator('#preview td[aria-selected="true"]').count(), 0);
  await prevPage.click();
  await populated.getByText('1–100 / 1,048,576 行', { exact: true }).waitFor();

  // A draft follows its physical row across virtual page changes.
  await populated.locator('#edit-start').click();
  await populated.locator('#preview tbody td').first().press('F2');
  await populated.locator('#edit-value').fill('3.14');
  await populated.locator('#edit-apply').click();
  await populated.locator('#edit-error:not(:empty)').waitFor();
  await populated.locator('#edit-value').fill('123');
  await populated.locator('#edit-apply').click();
  await populated.locator('#data-next').click();
  await populated.getByText('101–200 / 1,048,576 行', { exact: true }).waitFor();
  assert.equal(await populated.locator('#preview td.edited').count(), 0);
  await populated.locator('#data-previous').click();
  const edited = populated.locator('#preview td.edited').getByText('123', { exact: true });
  await edited.waitFor();
  await edited.click();
  assert.ok(await edited.evaluate((td) => td.hasAttribute('aria-description') && getComputedStyle(td, '::after').content !== 'none'));
  await populated.locator('#edit-exit').click();
  await populated.locator('#edit-discard').click();
  assert.equal(await grid.locator('tbody td').first().innerText(), '1');

  const column = populated.locator('#preview .column-options').first();
  // The workbench file hover can overlap the first column after a resize.
  await page.mouse.move(5, 5);
  await page.keyboard.press('Escape');
  await column.click();
  assert.ok(await populated.getByRole('button', { name: 'フィルターを解除', exact: true }).isVisible());
  assert.ok(await populated.getByRole('button', { name: '並べ替えを解除', exact: true }).isVisible());
  await populated.locator('[data-sort="desc"]').click();
  await populated.locator('#preview th[aria-sort="descending"]').waitFor();
  assert.equal(await grid.locator('tbody td').first().innerText(), '1048576');
  assert.ok(await grid.evaluate((scroll) => {
    const bottom = scroll.getBoundingClientRect().top + scroll.clientHeight;
    return scroll.querySelector('tbody tr:last-child').getBoundingClientRect().bottom >= bottom;
  }), 'the first paint after sorting fills the viewport without scrolling');
  await column.click();
  await populated.locator('#operator').selectOption('gt');
  await populated.locator('#filter-value').fill('1048400');
  await capture('columns');
  await populated.locator('#filter-value').press('Enter');
  await populated.getByText('1–100 / 176 行', { exact: true }).waitFor();
  await populated.locator('#data-next').click();
  await populated.getByText('101–176 / 176 行', { exact: true }).waitFor();
  assert.equal(await grid.locator('tbody td').first().innerText(), '1048476');
  // Saving and converting use the full source even on page 2 of a sorted, filtered view.
  await populated.locator('#edit-start').click();
  const scope = populated.locator('#edit-scope');
  assert.ok(await scope.isVisible());
  assert.match(await scope.innerText(), /絞り込み.*並べ替え.*全 1,048,576 行.*元の順/);
  const fullScope = await scope.innerText();
  await populated.locator('#edit-exit').click();
  await populated.locator('#convert').click();
  assert.equal(await populated.locator('#convert-scope').innerText(), fullScope);
  await populated.locator('#convert-cancel').click();
  await column.click();
  await populated.locator('#filter-value').fill('1048576');
  await populated.locator('#apply-filter').click();
  await populated.getByText('条件に一致する行がありません。').waitFor();
  await setWidth(populated, 0, 175);
  await checkWidth(populated, 0, 175);
  await setWidth(populated, 0, null);
  await populated.locator('#clear-view').click();
  await populated.getByText('1–100 / 1,048,576 行', { exact: true }).waitFor();
  assert.equal(await grid.locator('tbody td').first().innerText(), '1');

  const values = populated.locator('#filter-values');
  const applyList = populated.locator('#apply-filter');
  await column.click();
  await populated.locator('#operator').selectOption('in');
  assert.ok(await applyList.isDisabled());
  await values.fill(Array.from({length:101}, (_,i) => i + 1).join('\n'));
  assert.ok(await applyList.isDisabled());
  await values.fill('1048576\r\n1\r\n\r\n1');
  const widthSummary = populated.locator('#width-controls summary');
  await widthSummary.press('Space');
  await widthSummary.press('Enter');
  assert.ok(await populated.locator('#column-width').isHidden());
  assert.equal(await values.inputValue(), '1048576\n1\n\n1');
  assert.equal(await populated.locator('#filter-count').innerText(), '2 件 / 上限 100 件');
  await applyList.click();
  await populated.getByText('1–2 / 2 行', {exact:true}).waitFor();
  assert.deepEqual(await grid.locator('tbody td:first-child').allTextContents(), ['1','1048576']);
  await column.click();
  await values.fill('1\n1\n\ninvalid');
  await applyList.click();
  await populated.locator('#filter-error').filter({hasText:'4 行目'}).waitFor();
  assert.equal(await values.evaluate(t => t.value.slice(t.selectionStart, t.selectionEnd)), 'invalid');
  assert.deepEqual(await grid.locator('tbody td:first-child').allTextContents(), ['1','1048576']);
  await values.fill('2\n3');
  await applyList.click();
  await grid.locator('tbody td:first-child').getByText('2', {exact:true}).waitFor();
  await column.click();
  assert.equal(await values.inputValue(), '2\n3');
  await populated.locator('#operator').selectOption('contains-any');
  await values.fill('1048576\n1048575');
  await applyList.click();
  await grid.locator('tbody td:first-child').getByText('1048575', {exact:true}).waitFor();
  await column.click();
  await populated.locator('#operator').selectOption('contains-all');
  await values.fill('104857\n76');
  await applyList.click();
  await populated.getByText('1–1 / 1 行', {exact:true}).waitFor();
  assert.equal(await grid.locator('tbody td').first().innerText(), '1048576');
  await column.click();
  await populated.locator('#clear-filter').click();
  await populated.getByText('1–100 / 1,048,576 行', {exact:true}).waitFor();

  const pattern = populated.locator('#filter-pattern');
  const filterError = populated.locator('#filter-error');
  await column.click();
  await populated.locator('#operator').selectOption('regex');
  assert.ok(await applyList.isDisabled());
  assert.match(await populated.locator('#regex-hint').innerText(), /RE2.*大小文字/);
  assert.equal(await pattern.evaluate(node => node.tagName), 'INPUT');
  const pastePattern = text => pattern.evaluate((node, value) => {
    node.select();
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', value);
    return !node.dispatchEvent(new ClipboardEvent('paste', {clipboardData, bubbles:true, cancelable:true}));
  }, text);
  for (const newline of ['\n','\r\n','\r']) {
    assert.ok(await pastePattern(' ^42$ ' + newline));
    assert.equal(await pattern.inputValue(),' ^42$ ');
    assert.ok(await applyList.isEnabled());
  }
  for (const bad of ['a\nb','a\r\nb','a\n\n','a\r\r']) {
    assert.ok(await pastePattern(bad));
    assert.equal(await pattern.inputValue(),' ^42$ ');
    assert.ok(await applyList.isDisabled());
    assert.match(await filterError.innerText(), /1 行/);
  }
  for (const n of [511,512,513]) {
    await pastePattern('あ'.repeat(n-2) + '😀\n');
    assert.equal((await pattern.inputValue()).length,n);
    assert.equal(await applyList.isDisabled(),n > 512);
  }
  await pattern.fill('a'.repeat(513));
  assert.equal((await pattern.inputValue()).length,513);
  assert.ok(await applyList.isDisabled());
  assert.match(await filterError.innerText(), /512/);
  await pattern.fill('^104857[56]$');
  assert.equal(await pattern.evaluate(node => {
    let clicks = 0;
    const count = e => { clicks++; e.stopImmediatePropagation(); };
    const apply = document.getElementById('apply-filter');
    apply.addEventListener('click', count, true);
    node.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', isComposing:true, bubbles:true}));
    apply.removeEventListener('click', count, true);
    return clicks;
  }),0);
  await applyList.click();
  await populated.getByText('1–2 / 2 行', {exact:true}).waitFor();
  assert.deepEqual(await grid.locator('tbody td:first-child').allTextContents(), ['1048575','1048576']);
  await column.click();
  assert.equal(await pattern.inputValue(), '^104857[56]$');
  await pattern.fill('bad[');
  await applyList.click();
  await filterError.filter({hasText:'正規表現が無効'}).waitFor();
  assert.doesNotMatch(await filterError.innerText(), /bad/);
  assert.equal(await pattern.inputValue(), 'bad[');
  assert.equal(await pattern.getAttribute('aria-invalid'), 'true');
  assert.deepEqual(await grid.locator('tbody td:first-child').allTextContents(), ['1048575','1048576']);
  await pastePattern('^42$\r\n');
  assert.equal(await pattern.inputValue(),'^42$');
  assert.equal(await pattern.getAttribute('aria-invalid'), 'false');
  await pattern.press('Enter');
  await populated.getByText('1–1 / 1 行', {exact:true}).waitFor();
  assert.equal(await grid.locator('tbody td').first().innerText(), '42');
  await populated.locator('#edit-start').click();
  await column.click();
  assert.ok(await pattern.isDisabled());
  assert.ok(await applyList.isDisabled());
  await page.keyboard.press('Escape');
  await populated.locator('#edit-exit').click();
  await column.click();
  await populated.locator('#clear-filter').click();
  await populated.getByText('1–100 / 1,048,576 行', {exact:true}).waitFor();

  await populated.getByRole('tab', { name: 'Schema' }).press('Enter');
  assert.deepEqual(await populated.locator('#schema-table tbody tr').allTextContents(),
    ['row_idINTEGERYES', 'labelVARCHARYES', 'big_valueBIGINTYES', 'amountDECIMAL(30,10)YES', 'recorded_atTIMESTAMPYES']);
  await populated.getByRole('tab', { name: 'Metadata' }).press('Enter');
  await populated.getByText('Parquet 形式のバージョン', { exact: true }).waitFor();
  assert.equal(await populated.locator('#groups tbody tr').count(), 16);
  assert.ok(await populated.locator('#attributes').getByText('duck_parade_fixture').isVisible());
  assert.deepEqual(await populated.evaluate(() => {
    const original = metadata;
    const value = 'long'.repeat(60);
    const attributes = Array.from({ length: 60 }, (_, i) => [String(i), value, '240']);
    const selection = tables.get('attributes');
    const copyRows = selection.copyRows;
    const toggle = document.getElementById('attribute-toggle');
    try {
      renderMetadata({ ...original, attributes });
      toggle.click();
      renderMetadata({ ...original, attributes, index: '1' });
      const expanded = toggle.getAttribute('aria-expanded');
      toggle.click();
      const cell = { row: 0, column: 1 };
      selection.select(cell, cell);
      let copied;
      selection.copyRows = (rows) => { copied = rows[0][0]; };
      selection.copy();
      return [expanded, toggle.getAttribute('aria-expanded'), copied === value];
    } finally {
      selection.copyRows = copyRows;
      renderMetadata(original);
    }
  }), ['true', 'false', true]);
  const metadataGap = await populated.locator('#footer').evaluate((table) => (
    table.closest('.scroll').nextElementSibling.getBoundingClientRect().top - table.getBoundingClientRect().bottom
  ));
  assert.ok(metadataGap >= 16, 'metadata sections have a visible gap');

  await populated.locator('#compare-tab').click();
  assert.ok(await populated.locator('#compare-run').isDisabled());
  await populated.locator('#profile-tab').click();
  const inspect = populated.locator('#profile-run');
  const stats = populated.locator('#profile-table-0 tbody tr');
  await inspect.click();
  await stats.first().waitFor();
  assert.equal(await stats.count(), 5);
  assert.equal(await stats.first().locator('td').nth(4).innerText(), '1,048,576');
  assert.equal(await stats.nth(1).locator('td').nth(2).innerText(), '149,797');
  const deviation = stats.first().locator('td').last();
  assert.deepEqual(await populated.evaluate(() => ['2.50000', '0.000001', '1.23456'].map(compactStatistic)),
    ['2.50000', '0.000001', '≈1.2346']);
  const originalDeviation = await deviation.getAttribute('title');
  assert.match(await deviation.innerText(), /^≈/);
  await deviation.click();
  assert.equal(await deviation.evaluate(() => {
    const selection = tables.get('profile-table-0');
    const original = selection.copyRows;
    let copied;
    try {
      selection.copyRows = (rows) => { copied = rows[0][0]; };
      selection.copy();
      return copied;
    } finally {
      selection.copyRows = original;
    }
  }), originalDeviation);
  await capture('profile');
  const statsScroll = populated.locator('#profile-block-0 .scroll');
  const firstColumnX = (await stats.first().locator('td').first().boundingBox()).x;
  await statsScroll.evaluate((area) => { area.scrollLeft = area.scrollWidth; });
  assert.ok(Math.abs((await stats.first().locator('td').first().boundingBox()).x - firstColumnX) < 2);
  await capture('statistics');
  await populated.locator('#profile-save').click();
  await saveInput.waitFor();
  await page.waitForFunction(() => document.querySelector('.quick-input-widget input')?.value.endsWith('-profile.md'));
  await saveInput.press('Enter');
  await populated.locator('#profile-saved').filter({ hasText: '保存しました。' }).waitFor();
  const markdown = await readFile(join(work, "Phase 0's fixture-profile.md"), 'utf8');
  assert.match(markdown, /全 1,048,576 行 · 5 列/);
  assert.ok(markdown.includes(originalDeviation));
  assert.ok(!markdown.includes(work));
  await populated.locator('#profile-kind').selectOption('distribution');
  await populated.locator('#distribution-column').selectOption('2');
  await inspect.click();
  await stats.first().waitFor();
  assert.equal(await stats.count(), 7);
  await populated.locator('#profile-kind').selectOption('duplicates');
  assert.ok(await inspect.isDisabled());
  await populated.locator('#key-trigger').click();
  await populated.locator('#key-picker input').nth(2).check();
  await page.keyboard.press('Escape');
  await inspect.click();
  await populated.locator('#profile-summary').filter({ hasText: '重複 6 組 · 余分な行 898,773 件 · NULL を含む行 149,797 件' }).waitFor();
  await capture('keys');

  await populated.getByRole('tab', { name: 'SQL', exact: true }).press('Enter');
  const initialQuery = await populated.locator('#query').inputValue();
  const requestButton = populated.locator('#request-open');
  const requestDialog = populated.locator('#request-dialog');
  const attachRequest = requestDialog.locator('#request-attach');
  assert.ok(await requestButton.isHidden());
  assert.ok(await requestButton.isDisabled());
  const originalToolbar = await populated.locator('.sql-heading').innerText();
  const preferences = JSON.parse(await readFile(settings, 'utf8'));
  const openSettings = populated.getByRole('button', { name: 'GOOSE PARADE の設定', exact: true });
  const settingsDialog = populated.locator('#settings-dialog');
  const toggleAgent = settingsDialog.getByRole('switch', { name: 'エージェント連携' });
  const provider = settingsDialog.getByLabel('対象エージェント');
  const saveSettings = settingsDialog.locator('#settings-save');
  await openSettings.click();
  assert.equal(await toggleAgent.getAttribute('aria-checked'), 'false');
  assert.ok(await provider.isDisabled());
  assert.equal(await provider.inputValue(), 'codex');
  assert.match(await toggleAgent.getAttribute('aria-describedby'), /agent-intro/);
  assert.match(await settingsDialog.locator('#agent-install').innerText(), /インストール/);
  const steps = await settingsDialog.locator('#agent-steps li').allTextContents();
  assert.match(steps[0], /SQL 作成を依頼.*集計/);
  assert.match(steps[1], /Codex に添付.*チャット.*手動で送信/s);
  assert.match(steps[2], /GOOSE PARADE に自動.*確認.*反映.*実行/s);
  assert.ok(await saveSettings.isDisabled());
  await toggleAgent.click();
  assert.ok(await provider.isEnabled());
  assert.deepEqual(await provider.locator('option').allTextContents(), ['Codex']);
  await settingsDialog.locator('#settings-cancel').click();
  assert.ok(await requestButton.isHidden());
  await openSettings.click();
  assert.equal(await toggleAgent.getAttribute('aria-checked'), 'false');
  await toggleAgent.press('Space');
  await capture('agent-settings');
  await saveSettings.click();
  await settingsDialog.waitFor({ state: 'hidden', timeout: 5000 });
  await requestButton.waitFor();
  assert.equal(JSON.parse(await readFile(settings, 'utf8'))['goose-parade.agentIntegration'], true);
  await openSettings.click();
  assert.equal(await toggleAgent.getAttribute('aria-checked'), 'true');
  await toggleAgent.click();
  await saveSettings.click();
  await settingsDialog.waitFor({ state: 'hidden', timeout: 5000 });
  assert.ok(await requestButton.isHidden());
  assert.equal(await populated.locator('#query').inputValue(), initialQuery);
  await writeFile(settings, JSON.stringify({ ...preferences, 'goose-parade.agentIntegration': true }));
  await requestButton.click();
  assert.ok(await attachRequest.isVisible());
  assert.equal(await attachRequest.innerText(), 'Codex に添付');
  await requestDialog.locator('#request-goal').fill('金額を合計');
  await requestDialog.locator('#request-all').uncheck();
  assert.ok(await requestDialog.locator('#request-copy').isDisabled());
  await requestDialog.locator('#request-fields label').filter({ hasText: 'amount' }).locator('input').check();
  await requestDialog.locator('summary').click();
  const draft = await requestDialog.locator('#request-preview').textContent();
  assert.match(draft, /"name":"amount","type":"DECIMAL/);
  assert.match(draft, /request\.md.*依頼本文.*query\.sql.*保存してください/);
  assert.doesNotMatch(draft, /チャット|貼り付け/);
  assert.doesNotMatch(draft, /row_id|recorded_at|fixture|parquet|9007199254740993|SELECT \*/);
  // A different host schema or an altered preview must never be copied, saved or attached.
  for (const action of ['copy', 'save', 'attach']) {
    await requestDialog.locator('#request-preview').evaluate((node) => { node.textContent += 'changed'; });
    await requestDialog.locator('#request-' + action).click();
    await requestDialog.locator('#request-status').getByText(/プレビューと現在の列情報/).waitFor();
    assert.equal(await requestDialog.locator('#request-preview').textContent(), draft);
  }
  await requestDialog.locator('#request-copy').click();
  await requestDialog.locator('#request-status').getByText(/コピーしました/).waitFor();
  await attachRequest.click();
  await requestDialog.locator('#request-status').getByText(/Codex 拡張が利用できません/).waitFor();
  await requestDialog.locator('#request-save').click();
  const replyBar = populated.locator('#reply-bar');
  const review = replyBar.getByRole('button', { name: '依頼 001 の SQL を確認する', exact: true });
  const refreshReply = replyBar.locator('#reply-refresh');
  const replyDialog = populated.locator('#reply-dialog');
  const sqlInput = populated.locator('#query');
  await replyBar.getByText(/001.*query.sql/).waitFor({ timeout: 5000 });
  assert.ok(await refreshReply.isVisible());
  const requestDir = join(work, '.goose-parade', 'requests', '001');
  assert.equal(await readFile(join(requestDir, 'request.md'), 'utf8'), draft);
  const replyPath = join(requestDir, 'query.sql');
  const firstSql = 'SELECT SUM("amount") FROM data';
  const nextSql = 'SELECT COUNT(*) FROM data';
  await writeFile(replyPath, firstSql);
  await review.waitFor({ timeout: 5000 });
  assert.equal(await replyBar.getByRole('button').count(), 1);
  assert.ok(await refreshReply.isHidden());
  await review.click();
  assert.equal(await replyDialog.locator('pre').textContent(), firstSql);
  assert.equal(await sqlInput.inputValue(), initialQuery);
  await writeFile(join(requestDir, 'temporary'), nextSql);
  await rename(join(requestDir, 'temporary'), replyPath);
  await replyDialog.waitFor({ state: 'hidden', timeout: 5000 });
  await review.click();
  assert.equal(await replyDialog.locator('pre').textContent(), nextSql);
  await replyDialog.locator('#reply-apply').click();
  assert.ok(await replyBar.isHidden());
  assert.equal(await sqlInput.inputValue(), nextSql);
  assert.ok(await populated.locator('#history-trigger').isDisabled());
  const manualSql = nextSql + ' LIMIT 10';
  await sqlInput.fill(manualSql);
  // A temporary empty file or a repeat save must not bring the bar back.
  await writeFile(replyPath, '');
  await delay(450);
  assert.ok(await replyBar.isHidden());
  await writeFile(replyPath, nextSql);
  await delay(450);
  assert.ok(await replyBar.isHidden());
  await writeFile(replyPath, firstSql);
  const revision = replyBar.getByRole('button', { name: '依頼 001 の修正版 SQL を確認する', exact: true });
  await revision.waitFor({ timeout: 5000 });
  assert.equal(await replyBar.getByRole('button').count(), 1);
  assert.ok(await refreshReply.isHidden());
  assert.equal(await sqlInput.inputValue(), manualSql);
  await revision.click();
  assert.equal(await replyDialog.locator('pre').textContent(), firstSql);
  await replyDialog.locator('#reply-close').click();
  assert.ok(await revision.isVisible());
  assert.equal(await sqlInput.inputValue(), manualSql);
  await revision.click();
  await replyDialog.locator('#reply-apply').click();
  assert.ok(await replyBar.isHidden());
  assert.equal(await sqlInput.inputValue(), firstSql);
  await openSettings.click();
  const clearHistory = settingsDialog.locator('#clear-request-history');
  await clearHistory.click();
  const deleteHistory = page.getByRole('button', { name: '削除する', exact: true });
  await deleteHistory.waitFor({ timeout: 5000 });
  await page.keyboard.press('Escape');
  await deleteHistory.waitFor({ state: 'hidden' });
  assert.equal(await readFile(replyPath, 'utf8'), firstSql);
  await clearHistory.click();
  await deleteHistory.click({ timeout: 5000 });
  await settingsDialog.locator('#history-status').getByText(/1 件削除しました/).waitFor({ timeout: 5000 });
  await assert.rejects(readFile(replyPath), { code: 'ENOENT' });
  await assert.rejects(readFile(join(requestDir, 'request.md')), { code: 'ENOENT' });
  await clearHistory.click();
  await settingsDialog.locator('#history-status').getByText(/依頼履歴はありません/).waitFor();
  await settingsDialog.locator('#settings-cancel').click();
  assert.equal(await sqlInput.inputValue(), firstSql);
  await sqlInput.fill(initialQuery);
  await requestButton.click();
  await requestDialog.locator('#request-goal').fill('合計');
  await writeFile(settings, JSON.stringify(preferences));
  await requestButton.waitFor({ state: 'hidden' });
  assert.ok(await requestDialog.isHidden());
  assert.ok(await replyBar.isHidden());
  assert.equal(await replyDialog.locator('pre').textContent(), '');
  assert.equal(await requestDialog.locator('#request-preview').textContent(), '');
  assert.equal(await populated.locator('.sql-heading').innerText(), originalToolbar);
  // Even a stale Webview message must not copy a draft or activate Codex while off.
  for (const action of ['copy', 'attach', 'save']) {
    assert.equal(await populated.evaluate((action) => new Promise((resolve) => {
      const receive = ({ data }) => {
        if (data?.target !== 'sql-request') return;
        window.removeEventListener('message', receive);
        resolve(data.state);
      };
      window.addEventListener('message', receive);
      vscode.postMessage({ type: 'sql-request', action, provider: 'codex', goal: '合計', indices: [0] });
    }), action), 'cancelled');
  }
  assert.equal(await populated.locator('#query').inputValue(), initialQuery);
  const sourceTab = populated.getByRole('tab', { name: 'ソースプレビュー', exact: true });
  const resultTab = populated.getByRole('tab', { name: '実行結果', exact: true });
  assert.equal(await sourceTab.getAttribute('aria-selected'), 'true');
  assert.ok(await populated.locator('#sql-source-actions #copy-actions').isVisible());
  assert.ok(await populated.locator('#export-csv').isHidden());
  assert.equal(await populated.locator('#sql-source-name').innerText(), files[0][1]);
  assert.equal(await populated.locator('#sql-source tbody td').first().innerText(), '1');
  await sourceTab.press('ArrowLeft');
  assert.ok(await populated.locator('#sql-empty').isVisible());
  assert.ok(await populated.locator('#copy-actions').isHidden());
  await resultTab.press('ArrowRight');
  const editor = populated.getByRole('textbox', { name: '読み取り専用 SQL' });
  assert.equal(await editor.inputValue(), "SELECT * FROM 'Phase 0''s fixture.parquet' LIMIT 100");
  await checkBrand(populated, true);
  assert.equal(await populated.locator('.tabs svg').count(), 6);
  const auto = populated.getByRole('switch', { name: '自動補完' });
  const list = populated.getByRole('listbox', { name: '列名の候補' });
  const complete = async () => {
    await editor.fill('SELECT ');
    await editor.pressSequentially('ro');
  };
  await complete();
  await list.getByText('row_id', { exact: true }).waitFor();
  await capture('completion');
  await editor.press('Escape');
  assert.ok(await list.isHidden());
  await auto.click();
  await complete();
  assert.ok(await list.isHidden());
  await editor.press('Control+Space');
  await list.getByText('row_id', { exact: true }).waitFor();
  await editor.press('Escape');
  await editor.press('Control+Shift+Space');
  await list.getByText('row_id', { exact: true }).waitFor();
  await editor.press('Tab');
  assert.equal(await editor.inputValue(), 'SELECT "row_id"');
  await editor.fill('SELECT * FROM data');
  await editor.evaluate((field) => field.setSelectionRange(7, 8));
  await populated.locator('#sql-source th button').first().click();
  assert.equal(await editor.inputValue(), 'SELECT "row_id" FROM data');
  assert.ok(await populated.locator('#query:focus').isVisible());
  await complete();
  await populated.getByRole('button', { name: '列名を挿入' }).click();
  await list.getByText('row_id', { exact: true }).waitFor();
  await editor.press('Tab');
  assert.equal(await editor.inputValue(), 'SELECT "row_id"');
  await auto.click();
  await complete();
  await list.getByText('row_id', { exact: true }).click();
  assert.equal(await editor.inputValue(), 'SELECT "row_id"');
  // Exercise Chromium's edit history independently of VS Code's keyboard routing.
  assert.equal(await editor.evaluate((field) => field.ownerDocument.execCommand('undo')), true);
  assert.equal(await editor.inputValue(), 'SELECT ro');
  const runQuery = async (sql) => {
    await editor.fill(sql);
    await populated.getByRole('button', { name: '実行', exact: true }).click();
  };
  const aggregate = 'SELECT count(*) AS n, sum(row_id) AS total FROM data';
  assert.ok(await populated.locator('#sql-limit').isVisible());
  assert.match(await populated.locator('#sql-limit').innerText(), /表示.*コピー.*CSV 保存.*先頭 100 行/);
  await runQuery(aggregate);
  await populated.locator('#sql-result').getByText('549756338176', { exact: true }).waitFor();
  assert.deepEqual(await populated.locator('#sql-result tbody td').allTextContents(), ['1048576', '549756338176']);
  assert.match(await populated.locator('#sql-summary').innerText(), /^1 行 · [\d,]+ ms$/);
  assert.equal(await populated.locator('#highlight .token-keyword').first().textContent(), 'SELECT');
  assert.equal(await populated.locator('#highlight .token-function').first().textContent(), 'count');
  await capture('sql');
  await sourceTab.click();
  assert.ok(await populated.locator('#export-csv').isHidden());
  assert.ok(await populated.locator('#sql-result').isHidden());
  assert.equal(await editor.inputValue(), aggregate);
  await populated.locator('#sql-source tbody td').first().click();
  await resultTab.click();
  assert.equal(await populated.locator('#sql-result tbody td').last().innerText(), '549756338176');
  assert.ok(await populated.locator('#copy-selection').isDisabled());
  await populated.locator('#export-csv').click();
  await saveInput.waitFor();
  await saveInput.press('Escape');
  await populated.locator('#export-csv:enabled').waitFor();
  assert.equal(await populated.locator('#export-status').innerText(), '');
  await populated.locator('#export-csv').click();
  await saveInput.waitFor();
  await page.waitForFunction(() => document.querySelector('.quick-input-widget input')?.value.endsWith('-result.csv'));
  assert.ok((await saveInput.inputValue()).endsWith("Phase 0's fixture-result.csv"));
  await saveInput.press('Enter');
  await populated.getByText('保存しました。', { exact: true }).waitFor();
  assert.equal(await readFile(join(work, "Phase 0's fixture-result.csv"), 'utf8'), '\uFEFFn,total\r\n1048576,549756338176\r\n');
  const sqlCopyActions = populated.locator('#sql-actions #copy-actions');
  assert.ok(await sqlCopyActions.isVisible());
  const copyBounds = await sqlCopyActions.boundingBox();
  const resultBounds = await populated.locator('#sql-result').boundingBox();
  const copyGap = resultBounds.y - (copyBounds.y + copyBounds.height);
  assert.ok(copyGap >= 8 && copyGap <= 12, 'SQL copy controls are just above the result');
  await populated.locator('#sql-result tbody td').first().click();
  await page.keyboard.press('Shift+ArrowRight');
  assert.equal(await populated.locator('#sql-result td[aria-selected="true"]').count(), 2);
  await copyTrigger.press('Enter');
  await copyMenu.locator('#copy-selection:focus').waitFor();
  await page.keyboard.press('ArrowDown');
  assert.ok(await copyMenu.locator('#copy-headers:focus').isVisible());
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await copyMenu.waitFor({ state: 'hidden' });
  assert.equal(await populated.locator('#sql-result td[aria-selected="true"]').count(), 2);
  await editor.focus();
  await page.keyboard.press('Meta+a');
  assert.equal(await editor.evaluate((input) => input.selectionEnd - input.selectionStart), aggregate.length);
  await runQuery('SELECT row_id FROM data ORDER BY row_id LIMIT 100');
  await populated.locator('#sql-summary').getByText(/^100 行 ·/).waitFor();
  assert.equal(await populated.locator('#export-csv').getAttribute('title'), 'SQL の結果をすべて保存');
  await runQuery('SELECT row_id FROM data ORDER BY row_id LIMIT 101');
  await populated.locator('#sql-summary').getByText(/^先頭 100 行を表示.*CSV/).waitFor();
  await capture('sql-limit');
  await populated.locator('#export-csv').click();
  await saveInput.fill(join(work, 'limited.csv'));
  await saveInput.press('Enter');
  await populated.locator('#export-status').getByText('保存しました。', { exact: true }).waitFor();
  const expectedRows = Array.from({ length: 100 }, (_, i) => i + 1).join('\r\n');
  assert.equal(await readFile(join(work, 'limited.csv'), 'utf8'), '\uFEFFrow_id\r\n' + expectedRows + '\r\n');
  const sqlGrid = populated.locator('#sql-result-panel .scroll');
  await sqlGrid.evaluate((scroll) => { scroll.scrollTop = scroll.scrollHeight; });
  await sqlGrid.locator('tr[data-index="99"]').waitFor();
  assert.notEqual(await sqlGrid.locator('tbody tr').first().getAttribute('data-index'), '0');
  const history = populated.locator('#history-menu');
  await populated.locator('#history-trigger').click();
  await capture('history');
  await history.getByText(aggregate, { exact: true }).click();
  assert.equal(await editor.inputValue(), aggregate);
  assert.match(await populated.locator('#sql-summary').innerText(), /^先頭 100/);
  await editor.fill("SELECT '<b>--</b>' FROM data -- 1");
  assert.equal(await populated.locator('#highlight .token-string').textContent(), "'<b>--</b>'");
  assert.equal(await populated.locator('#highlight .token-comment').textContent(), '-- 1');
  assert.equal(await populated.locator('#highlight b').count(), 0);
  await runQuery("SELECT * FROM read_parquet('empty.parquet')");
  await populated.locator('#sql-feedback[data-state="error"]').waitFor();
  assert.equal(await populated.locator('#status').getAttribute('data-state'), 'ready');
  assert.match(await populated.locator('#sql-feedback').innerText(), /読み取り専用の SELECT/);
  assert.ok(await sqlCopyActions.isHidden());
  await runQuery('SELECT SUM((a.row_id + b.row_id) % 17) FROM data a CROSS JOIN data b WHERE a.row_id <= 2048');
  await sourceTab.click();
  await populated.getByRole('button', { name: '中断' }).click({ timeout: 5000 });
  await waitForState(populated, 'cancelled');
  assert.match(await populated.locator('#status').innerText(), /^SQL/);
  assert.ok(await populated.locator('#sql-feedback').isHidden());
  await populated.locator('#sql-result-tab').click();
  await populated.locator('#sql-feedback[data-state="cancelled"]').waitFor();
  await waitForState(populated, 'ready');
  await runQuery(aggregate);
  await populated.locator('#sql-result').getByText('549756338176', { exact: true }).waitFor();
  await populated.locator('#history-trigger').click();
  assert.ok(await populated.locator('#sql-feedback').isHidden());
  assert.equal(await history.locator('button').count(), 4, 'only unique successful queries and Clear');
  await history.getByText('履歴を消去').click();
  assert.ok(await populated.locator('#history-trigger').isDisabled());
  const protection = populated.getByRole('checkbox', { name: 'Excel 数式対策' });
  assert.ok(await protection.isChecked());
  assert.ok(await populated.locator('#output-note').isVisible());
  await runQuery(`SELECT '=1+2' AS "@label", -42 AS n FROM data LIMIT 1`);
  await populated.locator('#sql-result').getByText('=1+2', { exact: true }).waitFor();
  for (const [name, prefix] of [['protected.csv', "'"], ['raw.csv', '']]) {
    if (!prefix) await protection.uncheck();
    await populated.locator('#export-csv').click();
    await saveInput.waitFor();
    await saveInput.fill(join(work, name));
    await saveInput.press('Enter');
    if (prefix) {
      await populated.getByText(/列名とセルの合計 2 件/).waitFor();
      assert.doesNotMatch(await populated.locator('#formula-detail').innerText(), /未編集/);
      await assert.rejects(readFile(join(work, name)), { code: 'ENOENT' });
      await populated.getByText('対策を適用して保存', { exact: true }).press('Enter');
    }
    await populated.locator('#export-status').getByText('保存しました。', { exact: true }).waitFor();
    await populated.locator('#export-csv:focus').waitFor();
    assert.equal(await readFile(join(work, name), 'utf8'), `\uFEFF${prefix}@label,n\r\n${prefix}=1+2,-42\r\n`);
  }
  await populated.getByRole('tab', { name: 'Data', exact: true }).press('Enter');
  assert.equal(await protection.isChecked(), false);
  assert.ok(await populated.locator('#data #copy-actions').isVisible());
  await closeEditor(page, populated);

  const empty = await openFromExplorer(page, files[1][1]);
  await waitForState(empty, 'ready');
  assert.ok(await empty.locator('#protect-formulas').isChecked());
  assert.equal(await empty.locator('#status').innerText(), '0 行 · 5 列 · 812 バイト');
  assert.ok(await empty.locator('#empty').isVisible());
  assert.equal(await empty.locator('#preview th').count(), 5);
  assert.ok(await empty.evaluate(() => !tables.get('preview').range));
  assert.ok(await empty.locator('#wrap-cells').isDisabled());
  assert.equal(await empty.locator('#preview tbody tr').count(), 0);
  await closeEditor(page, empty);

  const interrupted = await openFromExplorer(page, files[2][1]);
  // A warm read can finish before Playwright attaches. If it has, reload
  // the same source and cancel in the same task as the read request.
  await interrupted.waitForFunction(() => {
    if (document.querySelector('#status[data-state="ready"]')) {
      document.querySelector('#preview-source').dispatchEvent(new Event('change'));
    }
    if (typeof pending === 'undefined' || pending?.type !== 'data') return false;
    const button = document.querySelector('button#cancel:not([hidden])');
    if (button?.textContent !== '中断') return false;
    button.click();
    return true;
  }, undefined, { polling: 5, timeout: 5000 });
  await waitForState(interrupted, 'cancelled');
  await interrupted.locator('#sql-tab').click();
  await interrupted.locator('#query').fill('SELECT 1 AS result');
  await interrupted.locator('#run').click();
  await interrupted.locator('#sql-result td').first().waitFor();
  await interrupted.locator('#data-tab').click();
  await waitForState(interrupted, 'cancelled');
  assert.ok(await interrupted.locator('#retry').isVisible());
  await interrupted.locator('#sql-tab').click();
  await interrupted.locator('#query').fill('SELECT SUM((a.row_id + b.row_id) % 17) FROM data a CROSS JOIN data b');
  await interrupted.locator('#run').click();
  await interrupted.evaluate(() => {
    document.querySelector('#data-tab').click();
    if (pending?.type !== 'sql' || currentTab !== 'data' || cancel.hidden) {
      throw new Error('Expected a cancellable SQL query in Data: ' + document.querySelector('#status').textContent);
    }
    cancel.click();
  });
  await waitForState(interrupted, 'cancelled');
  assert.match(await interrupted.locator('#status').innerText(), /^SQL .*Data/);
  await interrupted.locator('#retry').click();
  await waitForState(interrupted, 'ready');
  assert.ok(await interrupted.locator('#preview td').first().isVisible());
  await closeEditor(page, interrupted);

  const reopened = await openFromExplorer(page, files[2][1]);
  await waitForState(reopened, 'ready');
  assert.match(await reopened.locator('#status').innerText(), /^30,000 行 · 5 列/);
  assert.equal(await reopened.locator('#preview').getAttribute('aria-rowcount'), '101');
  await closeEditor(page, reopened);

  await checkWideColumns(page, work);

  const edit = await openFromExplorer(page, 'edit-source.parquet');
  await waitForState(edit, 'ready');
  await edit.locator('#edit-start').click();
  assert.ok(await edit.locator('#sql-tab').isDisabled());
  assert.ok(await edit.locator('#edit-details').isHidden());
  assert.ok(await edit.locator('#edit-warning').isVisible());
  assert.match(await edit.locator('#edit-scope').innerText(), /全 7 行/);
  assert.match(await edit.locator('#edit-warning').innerText(), /未編集.*型の注釈.*日時の単位.*独自メタデータ/);
  await edit.locator('#edit-hint summary').click();
  assert.match(await edit.locator('#edit-details').innerText(), /小数の格納形式/);
  await edit.locator('#edit-hint summary').click();
  await edit.locator('#preview tbody td').first().press('F2');
  await edit.locator('#edit-value').fill('+004');
  await edit.locator('#edit-apply').click();
  assert.ok(await edit.locator('#edit-save').isDisabled());
  const label = edit.locator('#preview tbody tr').first().locator('td').nth(1);
  await label.dblclick();
  await edit.locator('#edit-value').fill('新しい値');
  await edit.locator('#edit-value').press('Enter');
  await edit.locator('#preview td.edited').getByText('新しい値', { exact: true }).waitFor();
  // Switching back to automatic changes the menus but must not rebuild the dirty editor.
  await writeFile(settings, JSON.stringify({ ...preferences, 'goose-parade.language': 'auto' }));
  await sqlMenu(englishTitle);
  await page.keyboard.press('Escape');
  assert.equal(await edit.locator('html').getAttribute('lang'), 'ja');
  assert.equal(await label.innerText(), '新しい値');
  assert.equal(await label.getAttribute('aria-description'), '変更済みのセル');
  await writeFile(settings, JSON.stringify(preferences));
  await sqlMenu(japaneseTitle);
  await page.keyboard.press('Escape');
  await edit.locator('#edit-undo').click();
  assert.equal(await label.getAttribute('aria-description'), null);
  assert.equal(await label.innerText(), 'four');
  await label.press('F2');
  await edit.locator('#edit-value').fill('変更済み');
  await edit.locator('#edit-apply').click();
  await edit.locator('#edit-exit').click();
  await edit.locator('#edit-keep').click();
  await capture('edit');
  await edit.locator('#edit-save').click();
  await saveInput.waitFor();
  await saveInput.press('Escape');
  await waitForState(edit, 'ready');
  assert.match(await edit.locator('#status').innerText(), /^7 行 · 5 列/);
  assert.equal(await label.innerText(), '変更済み');
  await edit.locator('#edit-save').click();
  await saveInput.waitFor();
  await saveInput.fill(join(work, 'copy.parquet'));
  await saveInput.press('Enter');
  await edit.locator('#edit-result').getByText('別名で保存しました。原本を表示しています。', { exact: true }).waitFor();
  assert.equal(await label.innerText(), 'four');
  // Return focus from the VS Code save picker to the grid before closing.
  await label.click();
  await closeEditor(page, edit);
  const saved = await openFromExplorer(page, 'copy.parquet');
  await waitForState(saved, 'ready');
  assert.equal(await saved.locator('#preview tbody tr').first().locator('td').nth(1).innerText(), '変更済み');
  await closeEditor(page, saved);
  console.log('Parquet edit, undo, cancellation, Save As and reopen passed.');

  const precision = await openFromExplorer(page, 'required.parquet');
  await waitForState(precision, 'ready');
  assert.ok(await precision.locator('#edit-start').isDisabled());
  await precision.locator('#schema-tab').click();
  assert.deepEqual(await precision.locator('#schema-table tbody td:last-child').allTextContents(), ['NO', 'NO', 'YES']);
  await precision.locator('#profile-tab').click();
  await precision.locator('#profile-run').click();
  await precision.locator('#profile-table-0').getByText('9007199254740992.5', { exact: true }).waitFor();
  assert.equal(await precision.locator('#profile-table-0 tbody tr').nth(1).locator('td').last().innerText(), '0.5');
  await precision.locator('#compare-tab').click();
  await precision.locator('#compare-kind').getByText('スキーマ比較').click();
  await precision.locator('#compare-add').click();
  await saveInput.waitFor();
  await saveInput.fill(join(work, 'optional.parquet'));
  await saveInput.press('Enter');
  await precision.locator('#compare-run').click();
  await precision.locator('#compare-table-0').getByText('NULL 制約', { exact: true }).waitFor();
  await precision.locator('#sql-tab').click();
  await precision.locator('#query').fill("SELECT (SELECT count(*) FROM data) AS n WHERE EXISTS (SELECT 1 FROM 'optional.parquet')");
  await precision.locator('#run').click();
  await precision.locator('#sql-result td').getByText('2', { exact: true }).waitFor();
  await closeEditor(page, precision);

  // CSV should still open in the text editor unless the user chooses GOOSE PARADE.
  await page.keyboard.press('Meta+Shift+E');
  await page.getByRole('treeitem').filter({ hasText: 'catalog.csv' }).click({ button: 'right' });
  const openWith = page.getByText(/^Open With(?:\.\.\.|…)$/).first();
  await openWith.waitFor();
  await delay(300);
  await openWith.click();
  const csvEditor = page.locator('.quick-input-widget').getByText('GOOSE PARADE', { exact: true });
  await csvEditor.first().waitFor();
  await capture('csv-open');
  await csvEditor.first().click();
  const csv = await findEditor(page);
  await waitForState(csv, 'ready');
  assert.equal(await csv.locator('#preview .width-grip').count(), 0);
  await csv.locator('#preview .column-options').first().click();
  assert.ok(await csv.locator('#width-controls').isHidden());
  await page.keyboard.press('Escape');
  assert.ok(await csv.locator('#csv-header').isChecked());
  assert.ok(await csv.locator('#csv-text').isChecked());
  assert.ok(await csv.locator('#data-pages').isHidden());
  assert.ok(await csv.locator('#data-range').isVisible());
  assert.equal(await csv.locator('#preview tbody td').first().innerText(), '0004');
  assert.ok(await csv.locator('#wrap-option').isHidden());
  await csv.locator('#preview .column-options').first().click();
  assert.ok(await csv.locator('#multi-options').evaluate(group => group.hidden && group.disabled));
  assert.ok(await csv.locator('#regex-option').evaluate(option => option.hidden && option.disabled));
  await page.keyboard.press('Escape');
  assert.ok(await csv.locator('#show-details').isHidden());
  assert.equal(await csv.locator('#preview td.single-line, #preview .mode-icon').count(), 0);
  await capture('csv');
  const csvLabel = csv.locator('#preview tbody tr').first().locator('td').nth(1);
  await csv.locator('#edit-start').click();
  assert.ok(await csv.locator('#convert').isHidden());
  assert.ok(await csv.locator('#edit-warning').isHidden());
  assert.match(await csv.locator('#edit-notice').innerText(), /全 3 行.*元の順/);
  for (const control of ['csv-encoding', 'csv-header', 'csv-delimiter', 'csv-text', 'sql-tab', 'preview-source']) {
    assert.ok(await csv.locator('#' + control).isDisabled());
  }
  await csvLabel.dblclick();
  assert.equal(await csv.locator('#edit-label').innerText(), '原本のデータ 1 行目 · 商品名（文字列）');
  await csv.locator('#edit-value').fill('あ'.repeat(4001));
  await csv.locator('#edit-apply').click();
  assert.match(await csv.locator('#edit-error').innerText(), /4,000 文字以内/);
  await csv.locator('#edit-value').fill('変更');
  await csv.locator('#edit-apply').click();
  await csv.locator('#edit-undo').click();
  assert.equal(await csvLabel.innerText(), 'りんご');
  await csvLabel.press('F2');
  await csv.locator('#edit-value').fill('=りんご, "青森"');
  await csv.locator('#edit-apply').click();
  await capture('csv-edit');
  await csv.locator('#edit-save').click();
  await saveInput.waitFor();
  assert.ok((await saveInput.inputValue()).endsWith('catalog-edited.csv'));
  await saveInput.press('Escape');
  await waitForState(csv, 'ready');
  assert.equal(await csvLabel.innerText(), '=りんご, "青森"');
  await csv.locator('#edit-save').click();
  await saveInput.waitFor();
  await saveInput.fill(join(work, 'catalog-edited.csv'));
  await saveInput.press('Enter');
  const formulaDialog = csv.getByRole('dialog', { name: 'Excel 数式対策を適用して保存しますか？' });
  await formulaDialog.getByText(/列名とセルの合計 1 件/).waitFor();
  assert.match(await formulaDialog.innerText(), /未編集/);
  assert.ok(await csv.locator('#formula-cancel:focus').count());
  assert.ok(await formulaDialog.evaluate((dialog) => dialog.matches(':modal')));
  await capture('csv-confirm');
  await page.keyboard.press('Escape');
  await waitForState(csv, 'ready');
  await csv.locator('#edit-save:focus').waitFor();
  await assert.rejects(readFile(join(work, 'catalog-edited.csv')), { code: 'ENOENT' });
  assert.equal(await csvLabel.innerText(), '=りんご, "青森"');
  await csv.locator('#edit-save').click();
  await saveInput.waitFor();
  await saveInput.fill(join(work, 'catalog-edited.csv'));
  await saveInput.press('Enter');
  await formulaDialog.getByText('対策を適用して保存', { exact: true }).press('Enter');
  await csv.locator('#edit-result').getByText('別名で保存しました。原本を表示しています。', { exact: true }).waitFor();
  await csv.locator('#edit-start:focus').waitFor();
  assert.equal(await readFile(join(work, 'catalog-edited.csv'), 'utf8'), csvText.replace('りんご', '"\'=りんご, ""青森"""'));
  assert.equal(await csvLabel.innerText(), 'りんご');
  assert.ok(await csv.locator('#csv-text').isEnabled());
  console.log('CSV cell editing, undo, locked import settings, cancel and Save As passed.');
  await csv.locator('#csv-header').uncheck();
  await csv.locator('#preview tbody').getByText('商品コード', { exact: true }).waitFor();
  await csv.locator('#csv-header').check();
  await csv.locator('#preview thead').getByText('商品コード', { exact: true }).waitFor();
  await csv.locator('#csv-delimiter').selectOption('semicolon');
  await csv.locator('#preview th').getByText('商品コード,商品名,価格', { exact: true }).waitFor();
  await csv.locator('#csv-delimiter').selectOption('comma');
  await csv.locator('#preview thead').getByText('価格', { exact: true }).waitFor();
  await csv.locator('#metadata-tab').click();
  await csv.locator('#footer').getByText('UTF-8', { exact: true }).waitFor();
  assert.ok(await csv.locator('#parquet-details').isHidden());
  assert.ok(await csv.locator('#edit-start').isHidden());
  await csv.locator('#sql-tab').click();
  const csvQuery = csv.locator('#query');
  await csvQuery.fill('SELECT 商品コード FROM data LIMIT 1');
  await csv.locator('#run').click();
  await csv.locator('#sql-result td').getByText('0004', { exact: true }).waitFor();
  await csv.locator('#csv-text').uncheck();
  await csv.locator('#csv-mode').getByText('型を自動推定', { exact: true }).waitFor();
  await csv.locator('#schema-tab').click();
  await csv.locator('#schema-table td').getByText('BIGINT', { exact: true }).waitFor();
  await csv.locator('#sql-tab').click();
  assert.ok(await csv.locator('#export-csv').isHidden());
  assert.equal(await csvQuery.inputValue(), 'SELECT 商品コード FROM data LIMIT 1');
  await csv.locator('#sources-trigger').click();
  await csv.locator('#add-source').click();
  await saveInput.waitFor();
  await saveInput.fill(join(work, files[3][1]));
  await saveInput.press('Enter');
  await csv.getByText('テーブル 2', { exact: true }).waitFor();
  // An uncached JOIN source must populate the popup without another keystroke.
  const part = "'year=2025/part-000.parquet'";
  const from = "\nFROM 'catalog.csv' AS c\nJOIN " + part + " p ON c.商品コード::BIGINT = p.row_id";
  const insertAt = async (start) => {
    await csvQuery.fill(start + from);
    await csvQuery.evaluate((field, pos) => field.setSelectionRange(pos, pos), start.length);
  };
  const suggestions = csv.locator('#field-list');
  await insertAt('SELECT p');
  await csvQuery.press('.');
  await suggestions.getByText('row_id', { exact: true }).waitFor();
  await csvQuery.press('Escape');
  await csvQuery.fill(`SELECT 商品名, 価格
FROM 'catalog.csv' c
JOIN 'year=2025/part-000.parquet' p ON c.商品コード::BIGINT = p.row_id
ORDER BY 価格`);
  await csv.locator('#run').click();
  await csv.locator('#sql-result td').getByText('ぶどう', { exact: true }).waitFor();
  assert.equal(await csv.locator('#sql-result tbody tr').count(), 3);
  await capture('csv-join');
  const previousSize = page.viewportSize();
  await page.setViewportSize({ width: 1440, height: 900 });
  const joinText = await csvQuery.inputValue();
  await csv.locator('#sql-source-tab').click();
  await csv.locator('#sql-source td').getByText('りんご', { exact: true }).waitFor();
  await csv.locator('#sql-source tbody tr').last().scrollIntoViewIfNeeded();
  await capture('sql-source');
  const target = csv.locator('#sql-target');
  assert.equal(await target.inputValue(), '');
  // Temporarily move only the scratch copy, preserving the registered file identity.
  const partFile = join(work, files[3][1]);
  const unavailable = join(scratch, 'unavailable.parquet');
  const retrySource = csv.locator('#sql-source-retry');
  await rename(partFile, unavailable);
  try {
    await target.selectOption('2');
    await retrySource.waitFor();
    await retrySource.click();
    await retrySource.waitFor();
  } finally {
    await rename(unavailable, partFile);
  }
  await csvQuery.press('Control+Space');
  await suggestions.getByText('p.row_id', { exact: true }).waitFor();
  await csvQuery.press('Escape');
  await csv.locator('#sql-source th').getByText('row_id', { exact: true }).waitFor();
  assert.ok(await retrySource.isHidden());
  console.log('Source preview reload after failure and manual completion recovery passed.');
  assert.equal(await csv.locator('#sql-source tbody tr').count(), 7);
  assert.equal(await csvQuery.inputValue(), joinText);
  await csv.locator('#sql-result-tab').click();
  await csv.locator('#sql-result td').getByText('ぶどう', { exact: true }).waitFor();
  await target.selectOption('');
  await csv.locator('#sql-source-tab').click();
  await csv.locator('#sql-source th').getByText('商品コード', { exact: true }).waitFor();
  await csvQuery.fill('SELECT * FROM ' + part);
  await csv.locator('#sql-source th').getByText('row_id', { exact: true }).waitFor();
  await csvQuery.fill("SELECT * FROM 'catalog.csv'");
  await csv.locator('#sql-source th').getByText('商品名', { exact: true }).waitFor();
  await insertAt('SELECT ');
  await csvQuery.press('Control+Space');
  await suggestions.getByText('c.商品名', { exact: true }).waitFor();
  await suggestions.getByText('p.row_id', { exact: true }).waitFor();
  await capture('sql-join-completion');
  await suggestions.getByText('c.商品名', { exact: true }).click();
  assert.equal(await csvQuery.inputValue(), 'SELECT c."商品名"' + from);
  await insertAt('SELECT p');
  await csvQuery.press('.');
  await suggestions.getByText('row_id', { exact: true }).waitFor();
  assert.equal(await suggestions.getByText('商品名').count(), 0);
  await csv.locator('#sql-source th').getByText('row_id', { exact: true }).waitFor();
  await capture('sql-alias-completion');
  await csvQuery.press('Tab');
  assert.equal(await csvQuery.inputValue(), 'SELECT p."row_id"' + from);
  await csv.locator('#run').click();
  await csv.locator('#sql-result th').getByText('row_id', { exact: true }).waitFor();
  assert.equal(await csv.locator('#sql-result tbody tr').count(), 3);
  await page.setViewportSize(previousSize);
  console.log('FROM preview, JOIN candidates, alias insertion and execution passed.');
  await csv.locator('#data-tab').click();
  assert.equal(await csv.locator('#preview-source').inputValue(), '1');
  await csv.locator('#preview-source').selectOption('2');
  await csv.locator('#preview thead').getByText('row_id', { exact: true }).waitFor();
  assert.ok(await csv.locator('#csv-options').isHidden());
  await csv.locator('#preview-source').selectOption('1');
  await csv.locator('#preview thead').getByText('商品コード', { exact: true }).waitFor();
  assert.equal(await csv.locator('#csv-text').isChecked(), false);
  assert.ok(await csv.locator('#edit-start').isDisabled());
  await csv.locator('#csv-mode').getByText(/全列を文字列で読む/).waitFor();
  await csv.locator('#convert').click();
  assert.match(await csv.locator('#convert-detail').innerText(), /推定した型.*先頭のゼロ/);
  await csv.locator('#convert-cancel').click();
  await csv.locator('#csv-text').check();
  await csv.locator('#preview td').getByText('0004', { exact: true }).waitFor();
  const addAndSelect = async (name, id) => {
    await csv.locator('#sql-tab').click();
    await csv.locator('#sources-trigger').click();
    await csv.locator('#add-source').click();
    await saveInput.fill(join(work, name));
    await saveInput.press('Enter');
    await csv.getByText('テーブル ' + id, { exact: true }).waitFor();
    await csv.locator('#data-tab').click();
    await csv.locator('#preview-source').selectOption(id);
  };
  const convert = async (name) => {
    await csv.locator('#convert-save').click();
    await saveInput.fill(join(work, name));
    await saveInput.press('Enter');
    await csv.locator('#edit-result').getByText(/変換して保存/).waitFor();
  };
  await csv.getByRole('button', { name: 'Parquet に変換' }).click();
  await csv.locator('#convert-detail').getByText(/全列を文字列/).waitFor();
  await capture('convert-parquet');
  await convert('converted.parquet');
  assert.equal(await csv.locator('#edit-result').getAttribute('data-state'), 'saved');
  await addAndSelect('converted.parquet', '3');
  await csv.locator('#preview td').getByText('0004', { exact: true }).waitFor();
  assert.equal(await csv.locator('#edit-result').getAttribute('data-state'), null);
  await csv.getByRole('button', { name: 'CSV に変換' }).click();
  assert.match(await csv.locator('#convert-detail').innerText(), /型情報とメタデータは引き継ぎません/);
  await csv.locator('#convert-encoding').selectOption('cp932');
  await capture('convert-csv');
  await convert('legacy.csv');
  const legacy = await readFile(join(work, 'legacy.csv'));
  assert.equal(new TextDecoder('shift_jis', { fatal: true }).decode(legacy), csvText.slice(1));
  await addAndSelect('legacy.csv', '4');
  await waitForState(csv, 'error');
  await csv.locator('#csv-encoding').selectOption('cp932');
  await csv.locator('#preview td').getByText('りんご', { exact: true }).waitFor();
  await capture('csv-cp932');
  await csv.locator('#edit-start').click();
  await csvLabel.dblclick();
  await csv.locator('#edit-value').fill('🍎');
  await csv.locator('#edit-apply').click();
  await csv.locator('#edit-save').click();
  await saveInput.fill(join(work, 'legacy-edited.csv'));
  await saveInput.press('Enter');
  await waitForState(csv, 'error');
  assert.match(await csv.locator('#status').innerText(), /CP932.*編集内容は残っています/);
  await assert.rejects(readFile(join(work, 'legacy-edited.csv')), { code: 'ENOENT' });
  assert.equal(await csvLabel.innerText(), '🍎');
  await csv.locator('#edit-undo').click();
  await csv.locator('#edit-exit').click();
  await csv.locator('#metadata-tab').click();
  await csv.locator('#footer').getByText('Shift_JIS (CP932)', { exact: true }).waitFor();
  await csv.locator('#sql-tab').click();
  await csvQuery.fill("SELECT 商品名 FROM 'legacy.csv' WHERE 商品コード = '0004'");
  await csv.locator('#run').click();
  await csv.locator('#sql-result td').getByText('りんご', { exact: true }).waitFor();
  await csv.locator('#sql-encoding').selectOption('cp932');
  await csv.locator('#export-csv').click();
  await saveInput.fill(join(work, 'legacy-result.csv'));
  await saveInput.press('Enter');
  await csv.locator('#export-status').getByText('保存しました。', { exact: true }).waitFor();
  assert.equal(new TextDecoder('shift_jis').decode(await readFile(join(work, 'legacy-result.csv'))), '商品名\r\nりんご\r\n');
  assert.deepEqual(await readFile(join(work, 'legacy.csv')), legacy);
  console.log('CSV to Parquet, Parquet to CP932, encoding recovery, metadata and SQL export passed.');
  await writeFile(join(scratch, 'revised.csv'), '商品コード,商品名,価格\r\n0004,りんご,180\r\n0002,みかん,210\r\n0003,もも,390\r\n');
  await csv.locator('#compare-tab').click();
  await csv.locator('#compare-left').selectOption('1');
  await csv.locator('#compare-add').click();
  await saveInput.fill(join(scratch, 'revised.csv'));
  await saveInput.press('Enter');
  await csv.locator('#compare-right option[value="5"]').waitFor({ state: 'attached' });
  await csv.locator('#compare-key').click();
  await csv.locator('#compare-choices').getByRole('checkbox', { name: '商品コード' }).check();
  await page.keyboard.press('Escape');
  await csv.locator('#compare-run').click();
  await csv.locator('#compare-summary').getByText('変更 1', { exact: true }).waitFor();
  const changed = csv.locator('#compare-table-0 tbody td');
  assert.deepEqual(await changed.allTextContents(), ['0004', '価格', '150', '180']);
  assert.equal(await csv.locator('#compare-table-1 tbody td').first().innerText(), '0003');
  assert.equal(await csv.locator('#compare-table-2 tbody td').first().innerText(), '0001');
  await capture('compare-key');
  await csv.locator('#compare-swap').click();
  assert.ok(await csv.locator('#compare-output').isHidden());
  await csv.locator('#compare-run').click();
  await csv.locator('#compare-summary').getByText('変更 1', { exact: true }).waitFor();
  assert.deepEqual(await changed.allTextContents(), ['0004', '価格', '180', '150']);
  await csv.locator('#compare-key').click();
  await csv.locator('#clear-compare-keys').click();
  assert.ok(await csv.locator('#compare-output').isHidden());
  await writeFile(join(scratch, 'duplicate.csv'), '商品コード,商品名,価格\r\n0004,りんご,150\r\n0004,青りんご,170\r\n');
  await csv.locator('#compare-add').click();
  await saveInput.fill(join(scratch, 'duplicate.csv'));
  await saveInput.press('Enter');
  await csv.locator('#compare-right option[value="6"]').waitFor({ state: 'attached' });
  assert.equal(await csv.locator('#compare-right').inputValue(), '6');
  await csv.locator('#compare-key').click();
  await csv.locator('#compare-choices').getByRole('checkbox', { name: '商品コード' }).check();
  await page.keyboard.press('Escape');
  assert.match(await csv.locator('#compare-key-label').innerText(), /商品コード/);
  await csv.locator('#compare-run').click();
  await waitForState(csv, 'error');
  assert.match(await csv.locator('#status').innerText(), /変更後.*重複/);
  assert.ok(await csv.locator('#compare-actions').isHidden());
  await csv.locator('#compare-key').click();
  await csv.locator('#compare-choices').getByRole('checkbox', { name: '商品名' }).check();
  await page.keyboard.press('Escape');
  await csv.locator('#compare-run').click();
  await csv.locator('#compare-summary').getByText('変更 1', { exact: true }).waitFor();
  assert.deepEqual(await changed.allTextContents(), ['0004', 'りんご', '価格', '180', '150']);
  console.log('Keyed row comparison, change details, additions, removals and reversal passed.');
  await closeEditor(page, csv);
  assert.equal(await readFile(catalog, 'utf8'), csvText);
  console.log('CSV preview, options, schema, metadata, mixed JOIN and unchanged CSV passed.');

  const existing = await checkMulti();
  // Change only the temporary profile. The open editor keeps its query and language.
  const previousSql = await existing.locator('#query').inputValue();
  await writeFile(settings, JSON.stringify({ ...preferences, 'goose-parade.language': 'en', 'workbench.colorTheme': 'Light Modern' }));
  const englishCommand = await sqlMenu(englishTitle);
  assert.equal(await existing.locator('html').getAttribute('lang'), 'ja');
  assert.equal(await existing.locator('#query').inputValue(), previousSql);
  await englishCommand.click();
  const english = await findEditor(page, 'html[lang=en] #run');
  await waitForState(english, 'ready');
  assert.ok(await english.getByRole('checkbox', { name: 'Excel formula protection' }).isChecked());
  assert.ok(await english.getByRole('switch', { name: 'Autocomplete' }).isVisible());
  assert.ok(await english.getByRole('tab', { name: 'Source preview' }).isVisible());
  const runEnglish = english.getByRole('button', { name: 'Run', exact: true });
  assert.match(await english.locator('#sql-limit').innerText(), /copy.*CSV.*first 100 rows/);
  await english.locator('body.vscode-light').waitFor();
  await english.locator('#data-tab').click();
  await checkWidthMenu(english, 'Column width');
  const englishWrap = english.getByRole('button', { name: 'Wrap text', exact: true });
  await english.locator('#preview th .mode-icon').first().click();
  await english.getByRole('button', { name: 'Single line', exact: true }).click();
  assert.equal(await englishWrap.getAttribute('aria-pressed'), 'false');
  await englishWrap.click();
  assert.equal(await englishWrap.getAttribute('aria-pressed'), 'true');
  assert.ok(await english.getByRole('button', { name: 'Apply to entire table' }).isEnabled());
  await english.locator('#sql-tab').click();
  assert.ok(await englishWrap.isHidden());
  const amber = 'rgb(255, 176, 68)';
  await checkBrand(english, true);
  await english.locator('#query').fill('SELECT 1 AS result');
  assert.equal(await runEnglish.evaluate((button) => getComputedStyle(button).backgroundColor), amber);
  await runEnglish.click();
  await english.locator('#sql-result td').first().waitFor();
  assert.match(await english.locator('#sql-summary').innerText(), /^1 row · /);
  await capture('sql-en');
  const resultCell = english.locator('#sql-result td').first();
  await resultCell.click();
  assert.ok(await resultCell.evaluate((cell) => cell.classList.contains('numeric')));
  assert.equal(await resultCell.evaluate((cell) => getComputedStyle(cell).backgroundColor), 'rgb(255, 221, 169)');
  await english.locator('#query').fill("SELECT * FROM read_parquet('empty.parquet')");
  await runEnglish.click();
  await english.locator('#sql-feedback[data-state="error"]').waitFor();
  assert.match(await english.locator('#sql-feedback').innerText(), /read-only SELECT/);
  await english.locator('#metadata-tab').click();
  await english.getByText('Parquet format version', { exact: true }).waitFor();
  await english.locator('#profile-tab').click();
  await english.getByRole('button', { name: 'Inspect', exact: true }).click();
  await english.locator('#profile-table-0').getByText('Distinct', { exact: true }).waitFor();
  await english.getByRole('button', { name: 'Save Markdown' }).click();
  await saveInput.waitFor();
  await saveInput.fill(join(work, 'english.md'));
  await saveInput.press('Enter');
  await english.locator('#profile-saved').getByText('Saved.', { exact: true }).waitFor();
  assert.match(await readFile(join(work, 'english.md'), 'utf8'), /^# GOOSE PARADE · Column statistics\n\n- File · /);
  await english.locator('#compare-tab').click();
  assert.match(await english.locator('#compare-hint').innerText(), /Add another file/);
  assert.doesNotMatch(await english.locator('body').evaluate((body) => [
    body.textContent, ...[...body.querySelectorAll('[title],[aria-label],[placeholder]')].flatMap((node) =>
      [node.title, node.getAttribute('aria-label'), node.getAttribute('placeholder')]),
  ].join(' ')), /[ぁ-んァ-ン一-龥]/);
  console.log('Explicit Japanese and English, retained editor state and English report passed.');
  await page.keyboard.press('Meta+Shift+E');
  await page.getByRole('treeitem').filter({ hasText: 'catalog.csv' }).click({ button: 'right' });
  await englishCommand.waitFor();
  await delay(300);
  await englishCommand.click();
  const csvSql = await findEditor(page, 'html[lang=en] #csv-options:visible');
  await waitForState(csvSql, 'ready');
  assert.ok(await csvSql.getByRole('checkbox', { name: 'All columns as text' }).isChecked());
  assert.equal(await csvSql.locator('#query').inputValue(), "SELECT * FROM 'catalog.csv' LIMIT 100");
  await csvSql.locator('#data-tab').click();
  await csvSql.getByRole('button', { name: 'Edit cells' }).click();
  assert.match(await csvSql.locator('#edit-notice').innerText(), /all 3 rows.*source order.*filters and sorting/);
  assert.ok(await csvSql.locator('#edit-warning').isHidden());
  await csvSql.locator('#preview tbody td').first().press('F2');
  assert.equal(await csvSql.locator('#edit-label').innerText(), 'Source data row 1 · 商品コード (text)');
  await csvSql.locator('#edit-value').fill('=1+2');
  await csvSql.getByRole('button', { name: 'Apply', exact: true }).click();
  await csvSql.getByRole('button', { name: 'Save as CSV' }).click();
  await saveInput.waitFor();
  await saveInput.fill(join(work, 'edited-raw.csv'));
  await saveInput.press('Enter');
  const englishConfirm = csvSql.getByRole('dialog', { name: 'Save with Excel formula protection?' });
  await englishConfirm.getByText(/to the start of 1 field\./).waitFor();
  await csvSql.locator('body.vscode-light #formula-dialog[open]').waitFor();
  assert.equal(await englishConfirm.evaluate((dialog) => getComputedStyle(dialog, '::backdrop').backdropFilter), 'none');
  await capture('csv-confirm-light');
  await englishConfirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await waitForState(csvSql, 'ready');
  await assert.rejects(readFile(join(work, 'edited-raw.csv')), { code: 'ENOENT' });
  await csvSql.getByRole('checkbox', { name: 'Excel formula protection' }).uncheck();
  await csvSql.getByRole('button', { name: 'Save as CSV' }).click();
  await saveInput.waitFor();
  await saveInput.fill(join(work, 'edited-raw.csv'));
  await saveInput.press('Enter');
  await csvSql.locator('#edit-result[data-state="saved"]').getByText('Copy saved. Showing the original.', { exact: true }).waitFor();
  assert.equal(await readFile(join(work, 'edited-raw.csv'), 'utf8'), csvText.replace('0004', '=1+2'));
  await csvSql.getByRole('button', { name: 'GOOSE PARADE settings' }).click();
  assert.equal(await csvSql.getByRole('switch', { name: 'Agent integration' }).getAttribute('aria-checked'), 'false');
  await csvSql.getByLabel('Agent extension').waitFor();
  assert.match(await csvSql.locator('#agent-chat-step').innerText(), /Attach to Codex.*send it yourself/s);
  await capture('agent-settings-light');
  await page.keyboard.press('Escape');
  await csvSql.locator('#settings-dialog').waitFor({ state: 'hidden' });
  await csvSql.locator('#sql-tab').click();
  assert.equal(await csvSql.locator('#request-open').innerText().then((s) => s.trim()), 'Draft SQL');
  assert.ok(await csvSql.locator('#request-open').isHidden());
  await csvSql.locator('#run').click();
  await csvSql.locator('#sql-result').getByText('0004', { exact: true }).waitFor();
  assert.equal(await readFile(catalog, 'utf8'), csvText);
  assert.deepEqual(await Promise.all(files.map(([, name]) => sha256(join(work, name)))), originalHashes,
    'the installed VSIX left the input files unchanged');

  console.log(development ? 'Development host' : 'Installed VSIX', 'passed multi-file Explorer SQL, add/rename/remove, JOIN, UNION, Data sorting, filtering, pagination, virtual scrolling, selection, schema, metadata, SQL highlighting, timing, history, CSV export, policy, cancellation, reopen, empty state, profiling, distribution, key checks, Markdown, schema and row comparison.');
  if (!development) console.log(`Verified VSIX SHA-256: ${await sha256(archive)}`);
} finally {
  if (browser) await browser.close().catch(() => {});
  if (child && child.exitCode === null && child.signalCode === null) {
    const stopped = new Promise((done) => child.once('exit', done));
    child.kill('SIGTERM');
    await Promise.race([stopped, delay(4000, undefined, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await stopped;
    }
  }
  await rm(scratch, { recursive: true, force: true });
}
