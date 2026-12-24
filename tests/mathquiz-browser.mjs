// Run with node tests/mathquiz-browser.mjs. Use real avatar rigging and a
// synthetic camera/pose, with all network requests fulfilled in the browser.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '..');
const origin = 'http://127.0.0.1';
const errors = [];
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});

try {
  const page = await browser.newPage({ permissions: ['camera'] });
  page.setDefaultTimeout(60_000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => { errors.push(dialog.message()); return dialog.dismiss(); });
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.pathname === '/functions/v1/fashion-avatars') {
      return route.fulfill({ json: request.postDataJSON().action === 'upload'
        ? { id: 'test-avatar', saved: true } : { avatars: [], version: 'empty' } });
    }
    if (url.pathname === '/functions/v1/ai-fashion-api') {
      if (url.searchParams.get('action') !== 'status') errors.push('Unexpected AI request');
      return route.fulfill({ json: { configured: true, registered: true } });
    }
    if (url.origin !== origin) return route.abort();
    const path = resolve(root, '.' + url.pathname);
    if (!path.startsWith(root + '/')) return route.abort();
    if (url.pathname !== '/js/main.js') return route.fulfill({ path });
    const body = (await readFile(path, 'utf8'))
      .replace("import * as Motion from './motion.js';", `import * as RealMotion from './motion.js';
        const Motion = { ...RealMotion, initTrackers: async () => {}, detect: () => {},
          getPoseSnapshot: () => ({ present: true, pts: {}, vis: {}, ...window.quizPose }) };`)
      .replace('CamBG.init().catch', 'Promise.resolve().catch');
    return route.fulfill({ body, contentType: 'text/javascript' });
  });
  await page.goto(origin + '/index.html');
  await page.waitForFunction(() => !document.querySelector('#btn-upload').matches(':disabled'));
  const quiz = page.locator('#btn-quiz');
  const motionQuiz = page.locator('#btn-mission');
  const steps = page.locator('.avatar-steps > .avatar-step');
  assert.deepEqual(await steps.evaluateAll(nodes => nodes.map(node => node.id)),
    ['btn-upload', 'btn-realify', 'btn-done', 'btn-quiz', 'btn-mission']);
  assert.deepEqual(await steps.locator('.step-number').allTextContents(), ['01', '02', '03', '04', '05']);
  assert.deepEqual(await steps.locator('strong').allTextContents(), ['아바타 업로드', 'AI 실사화', '모션 인식', '수학퀴즈', '모션퀴즈']);
  for (const control of [quiz, motionQuiz]) {
    assert.equal(await control.count(), 1);
    assert.ok(await control.isVisible() && await control.isEnabled(), 'quiz must be usable without opening other experiences');
  }

  for (const [width, height] of [[320, 568], [390, 844], [768, 1024], [1366, 768]]) {
    await page.setViewportSize({ width, height });
    const boxes = await steps
      .evaluateAll(nodes => nodes.map(node => ({ ...node.getBoundingClientRect().toJSON(), id: node.id })));
    for (const [i, a] of boxes.entries()) {
      assert.ok(a.left >= 0 && a.right <= width && a.top >= 0, 'step bounds at ' + width);
      if (width >= 390) assert.ok(a.bottom <= height, a.id + ' outside initial viewport at ' + width);
      assert.ok(a.height >= 42, a.id + ' touch target at ' + width);
      for (const b of boxes.slice(i + 1)) {
        assert.ok(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top,
          'home controls overlap at ' + width);
      }
    }
    if (process.env.QUIZ_SCREENSHOTS) {
      await page.screenshot({ path: resolve(process.env.QUIZ_SCREENSHOTS, 'math-home-' + width + '.png') });
    }
  }

  await page.click('#start-explore');
  await page.locator('#btn-pe').waitFor();
  await page.click('#start-explore');

  // Enter the motion quiz directly, then skip the one mission and return home.
  await page.evaluate(() => localStorage.setItem('fas_mission_settings_v1', JSON.stringify({ totalMissions: 1, passCount: 1 })));
  await motionQuiz.click();
  await page.locator('body.mission-on #mm-title').waitFor();
  await page.keyboard.press('n');
  await page.click('#mm-result-next');
  await page.locator('#screen-start.active').waitFor();
  await quiz.click();
  await page.locator('#qz-level').waitFor();
  assert.deepEqual(await page.locator('.qz-level-grade').allTextContents(), ['초등 1~2학년', '초등 3~6학년', '중학생']);
  await page.click('[data-level="easy"]');
  await page.locator('#quiz-root[data-phase="howto"]').waitFor();
  await page.click('#qz-home');

  // A pending drawing must become the active avatar, without AI conversion.
  await page.setInputFiles('#vrm-file', resolve(root, 'character.png'));
  await page.locator('.avatar-steps[data-step="2"]').waitFor();
  await quiz.click();
  const apply = page.locator('dialog[aria-label="아바타 관절 맞추기"] [data-apply]');
  await page.locator('#qz-level').or(apply).first().waitFor();
  if (await apply.isVisible()) await apply.click();
  await page.locator('#qz-level').waitFor();
  assert.equal(await page.locator('.avatar-steps').getAttribute('data-step'), '3');
  assert.ok(await page.evaluate(() => document.querySelector('#cam').srcObject?.active));
  await page.click('[data-level="normal"]');
  await page.locator('#quiz-root[data-phase="question"]').waitFor();
  assert.equal(await page.textContent('#qz-num'), '연습 문제');
  // Release both hands before raising the one on the side showing 2.
  await page.waitForFunction(() => document.querySelector('#qz-timer-text').textContent === '9초');
  await page.evaluate(() => {
    const side = document.querySelector('#qz-c0').textContent === '2' ? 'L' : 'R';
    window.quizPose = {
      pts: { [side + '_SH']: { y: 0.3 }, [side + '_WR']: { y: 0.5 } },
      vis: { [side + '_WR']: 1 },
    };
  });
  await page.locator('#qz-reveal.show.ok').waitFor();
  await page.evaluate(() => { delete window.quizPose; });
  await page.locator('#quiz-root[data-phase="question"]').waitFor();
  assert.equal(await page.textContent('#qz-num'), '문제 1 / 5');
  assert.equal(await page.textContent('#qz-correct'), '0');
  assert.deepEqual(errors, []);
  console.log('Quiz shortcuts, both elementary levels and uploaded-avatar quiz passed.');
} finally {
  await browser.close();
}
