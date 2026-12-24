// Two independent storage partitions share only through the simulated gallery service.
// Chromium supplies the camera stream. No requests leave this test server/browser.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve } from 'node:path';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '..');
const original = resolve(root, 'character.png');
const input = await readFile(original);
const result = await readFile(resolve(root, 'assets/kids/approved/boy-front.png'));
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.png': 'image/png', '.wasm': 'application/wasm' };
const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    const file = resolve(root, '.' + (path === '/' ? '/index.html' : path));
    if (!file.startsWith(root + '/')) throw Error();
    res.setHeader('content-type', types[extname(file)] || 'application/octet-stream');
    if (path === '/js/main.js') {
      // Keep real camera startup and image rigging. Skip per-frame video inference
      // and background segmentation on the two simultaneous software renderers.
      const source = (await readFile(file, 'utf8'))
        .replace("import * as Motion from './motion.js';", `import * as RealMotion from './motion.js';
          const Motion = { ...RealMotion, initTrackers: async () => {}, detect: () => {} };`)
        .replace('CamBG.init().catch', 'Promise.resolve().catch');
      return res.end(source);
    }
    res.end(await readFile(file));
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const rows = new Map(), errors = [];
let conversions = 0, confirmations = 0;

async function device({ webgl = true } = {}) {
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 }, permissions: ['camera'] });
  if (!webgl) await context.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function(type, ...args) {
      if (['webgl2', 'webgl', 'experimental-webgl'].includes(type)) return null;
      return getContext.call(this, type, ...args);
    };
  });
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', async dialog => {
    if (dialog.type() === 'confirm') confirmations++;
    else errors.push(dialog.message());
    await dialog.accept();
  });
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin === origin) return route.continue();
    const json = data => route.fulfill({ json: data });
    try {
      if (url.pathname === '/functions/v1/ai-fashion-api') {
        if (url.searchParams.get('action') === 'status') return json({ configured: true, registered: true });
        assert.equal(url.searchParams.get('action'), 'generate');
        assert.ok(req.postDataBuffer().includes(input), 'the uploaded image must reach the conversion step');
        conversions++;
        return json({ data: [{ b64_json: result.toString('base64') }] });
      }
      assert.notEqual(url.pathname, '/functions/v1/fashion-rooms', 'public sharing must not require a class code');
      if (url.pathname === '/functions/v1/fashion-avatars') {
        assert.equal(req.headers()['x-fashion-session'], undefined);
        const body = req.postDataJSON();
        assert.equal(body.scope, 'expo');
        assert.equal(body.roomId, undefined);
        switch (body.action) {
          case 'upload': {
            const { clientId, source, mime, bytes } = body;
            assert.ok(clientId);
            assert.equal(mime, 'image/png');
            assert.ok(['imported', 'generated'].includes(source));
            const prior = [...rows.values()].find(row => row.client_id === clientId);
            if (prior?.ready) return json({ id: prior.id, saved: true });
            const id = crypto.randomUUID();
            rows.set(id, { id, source, mime, bytes, client_id: clientId, created_at: new Date().toISOString(),
              url: url.origin + '/test-storage/' + id });
            return json({ id, uploadUrl: rows.get(id).url });
          }
          case 'complete': {
            const row = rows.get(body.id);
            assert.equal(row.data.length, row.bytes);
            row.ready = true;
            return json({ saved: true });
          }
          case 'list': {
            const avatars = [...rows.values()].filter(row => row.ready).reverse()
              .map(({ data, ready, ...record }) => record);
            const version = String(avatars.length);
            return json(body.version === version ? { unchanged: true, version } : { avatars, version });
          }
          default: throw Error('Unexpected avatar action ' + body.action);
        }
      }
      if (url.pathname.startsWith('/test-storage/')) {
        const row = rows.get(url.pathname.split('/').pop());
        if (req.method() === 'PUT') {
          assert.equal(req.headers()['content-type'], row.mime);
          row.data = req.postDataBuffer();
          assert.ok(row.data.equals(row.source === 'generated' ? result : input), 'storage must receive the correct avatar');
          return json({ ok: true });
        }
        assert.ok(row.ready);
        return route.fulfill({ contentType: row.mime, body: row.data });
      }
      return route.abort();
    } catch (error) {
      errors.push(error.message);
      console.error(error);
      return route.fulfill({ status: 400, json: { error: 'Mock request failed' } });
    }
  });
  await page.goto(origin);
  await page.waitForFunction(() => !document.querySelector('#btn-upload').matches(':disabled'));
  return page;
}

function completed(page) {
  return page.waitForResponse(response => response.url().endsWith('/functions/v1/fashion-avatars') &&
    response.request().postDataJSON()?.action === 'complete' && response.ok());
}
async function waitForMotion(page) {
  const correction = page.locator('dialog[aria-label="아바타 관절 맞추기"]');
  await page.locator('#screen-motion.active').or(correction.locator('[data-apply]')).first().waitFor();
  if (await correction.isVisible()) await correction.locator('[data-apply]').click();
  await page.waitForFunction(() => document.querySelector('#screen-motion.active') &&
    !document.body.classList.contains('preview-on') && document.querySelector('#cam').srcObject?.active);
}
async function upload(page) {
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), page.click('#btn-upload')]);
  await picker.setFiles(original);
}
const ready = () => [...rows.values()].filter(row => row.ready).map(row => row.source);

let browser;
try {
  browser = await chromium.launch({
    headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
      '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  const [sender, receiver] = await Promise.all([device(), device()]);
  assert.equal(await sender.locator('#avatar-room-code').isVisible(), false);
  assert.ok(await sender.locator('#avatar-privacy').isVisible(), 'public visibility is disclosed before upload');
  assert.ok(await sender.locator('#btn-realify').isDisabled(), 'the paid conversion needs a drawing first');
  await receiver.click('#btn-saved-avatars');
  await receiver.locator('#avatar-library[open]').waitFor();
  assert.equal(await receiver.locator('.saved-avatar').count(), 0);

  await Promise.all([completed(sender), upload(sender)]);
  await sender.locator('#selected-avatar-preview').waitFor();
  await receiver.click('#avatar-library-refresh');
  await receiver.locator('.saved-avatar-use').first().waitFor();
  assert.deepEqual(ready(), ['imported']);
  assert.equal(conversions, 0, 'uploading must not trigger a paid request');

  await Promise.all([completed(sender), sender.click('#btn-realify')]);
  await sender.locator('#realify-apply:enabled').waitFor();
  assert.equal(conversions, 1);
  await sender.click('#realify-apply');
  await waitForMotion(sender);
  await sender.click('#btn-home-3');
  await receiver.click('#avatar-library-refresh');
  await receiver.locator('.saved-avatar-use').nth(1).waitFor();
  assert.deepEqual(ready(), ['imported', 'generated']);
  assert.equal(await receiver.locator('.saved-avatar').count(), 2);
  assert.equal(await receiver.locator('.saved-avatar-actions button').filter({ hasText: '삭제' }).count(), 0);
  const ai = receiver.locator('.saved-avatar-use').filter({ hasText: 'AI' });
  await ai.click();
  await waitForMotion(receiver);
  assert.equal(conversions, 1, 'applying a shared result must not trigger another paid request');
  assert.deepEqual(ready(), ['imported', 'generated'], 'using a shared avatar must not publish it again');
  await receiver.click('#btn-home-3');

  // Simulate a pre-update record. Neither opening the gallery nor reconnecting
  // should publish it without an explicit choice on the original device.
  await sender.evaluate(async () => {
    const image = await (await fetch('/character.png')).blob();
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('fashion-avatar-library-v1');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction('avatars', 'readwrite');
      tx.objectStore('avatars').add({ id:'old-avatar', source:'imported', image, createdAt:Date.now() });
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    window.dispatchEvent(new Event('online'));
  });
  await sender.click('#btn-saved-avatars');
  await sender.locator('#avatar-share-all:enabled').waitFor();
  assert.deepEqual(ready(), ['imported', 'generated'], 'old private data must wait for confirmation');
  assert.equal(confirmations, 0);
  await Promise.all([completed(sender), sender.click('#avatar-share-all')]);
  assert.equal(confirmations, 1, 'migration requires a visible confirmation');
  await sender.locator('#avatar-share-all').waitFor({ state: 'hidden' });
  assert.deepEqual(ready(), ['imported', 'generated', 'imported']);
  await receiver.click('#btn-saved-avatars');
  await receiver.locator('.saved-avatar-use').nth(2).waitFor();
  assert.equal(await receiver.locator('.saved-avatar').count(), 3, 'no duplicate gallery copies');
  assert.equal(conversions, 1);
  // A device without 3D rendering can still contribute artwork and browse
  // the same gallery. Its motion button should be unavailable.
  const fallback = await device({ webgl: false });
  assert.ok(await fallback.locator('#btn-upload').isEnabled());
  assert.ok(await fallback.locator('#btn-done').isDisabled());
  assert.ok(await fallback.locator('#btn-quiz').isDisabled());
  assert.ok(await fallback.locator('#btn-mission').isDisabled());
  assert.equal(await fallback.locator('#avatar-room-code').isVisible(), false);
  await fallback.click('#btn-saved-avatars');
  await fallback.locator('#avatar-library[open] .saved-avatar').nth(2).waitFor();
  assert.equal(await fallback.locator('.saved-avatar').count(), 3);
  assert.equal(conversions, 1, 'opening the gallery without WebGL must not trigger AI');
  assert.deepEqual(errors, []);
  console.log('Two devices entered camera mode with one simulated conversion. A third without WebGL opened all three shared avatars.');
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
