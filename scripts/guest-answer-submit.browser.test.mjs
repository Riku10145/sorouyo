import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { chromium } from 'playwright-core';

const appUrl = process.env.APP_URL ?? 'http://localhost:5173';
const answerUrl = new URL('/api/invite/answer', appUrl).href;
const inviteUrl = new URL('/api/invite', appUrl).href;
const localD1 = (sql) => execFileSync('node', [
  'node_modules/wrangler/bin/wrangler.js', 'd1', 'execute', 'sorouyo', '--local', '--command', sql,
  ...(process.env.SOROUYO_PERSIST_STATE ? ['--persist-to', process.env.SOROUYO_PERSIST_STATE] : []),
], { cwd: fileURLToPath(new URL('..', import.meta.url)) });

async function tap(page, control) {
  await control.scrollIntoViewIfNeeded();
  const box = await control.boundingBox();
  assert.ok(box);
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
}

async function screenshot(page, name) {
  if (!process.env.GUEST_ANSWER_SCREENSHOTS) return;
  await page.evaluate(() => {
    window.getSelection()?.removeAllRanges();
    return document.fonts.ready;
  });
  await page.screenshot({ path: join(process.env.GUEST_ANSWER_SCREENSHOTS, `${name}.png`), fullPage: true });
}

test('pending guest submission locks the form and the receipt matches the saved answer', {
  skip: process.env.BROWSER_TEST !== '1' && 'BROWSER_TEST=1 が必要（npm run test:browser）',
}, async (t) => {
  const id = randomUUID();
  const token = randomUUID();
  const hash = createHash('sha256').update(token).digest('hex');
  const link = new URL(`/r#${token}`, appUrl).href;
  const name = '花子';
  const comment = '当日は参加できます';
  const browser = await chromium.connectOverCDP(process.env.CDP_URL ?? 'http://localhost:29229');
  try {
    localD1(`
      INSERT INTO groups (id, name, created_at) VALUES ('${id}', '友だち', CURRENT_TIMESTAMP);
      INSERT INTO polls (id, group_id, creator_id, title, created_at)
        VALUES ('${id}', '${id}', '${id}', '週末の集まり', CURRENT_TIMESTAMP);
      INSERT INTO candidates (id, poll_id, position, date, start_time) VALUES ('${id}', '${id}', 0, '2026-12-01', '13:00');
      INSERT INTO invites (id, purpose, poll_id, token_hash, created_at)
        VALUES ('${id}', 'answer', '${id}', '${hash}', CURRENT_TIMESTAMP);
    `);
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    const { promise: hold, resolve: release } = Promise.withResolvers();
    try {
      await context.route(answerUrl, async route => {
        await hold;
        await route.continue();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await page.goto(link);
      const nameInput = page.getByLabel('お名前');
      const commentInput = page.getByLabel('ひとこと（任意）');
      await page.getByRole('radio', { name: '○ 参加' }).tap();
      await nameInput.fill(name);
      await commentInput.fill(comment);
      const [request] = await Promise.all([
        page.waitForRequest(answerUrl),
        page.getByRole('button', { name: '回答を送る' }).tap(),
      ]);
      await page.getByRole('button', { name: '送信中…' }).waitFor();
      const disabled = {
        votes: await Promise.all((await page.getByRole('radio').all()).map(radio => radio.isDisabled())),
        name: await nameInput.isDisabled(),
        comment: await commentInput.isDisabled(),
      };

      await tap(page, page.getByRole('radio', { name: '× 欠席' }));
      for (const [input, text] of [[nameInput, '太郎'], [commentInput, '欠席します']]) {
        await tap(page, input);
        await page.keyboard.press('Control+a');
        await page.keyboard.insertText(text);
      }
      await screenshot(page, 'pending');
      const response = page.waitForResponse(answerUrl);
      release();
      assert.equal((await response).status(), 200);
      await page.getByRole('heading', { name: '回答を送りました' }).waitFor();
      const receipt = {
        name: await page.locator('.lead.receipt-text').textContent(),
        comment: await page.locator('.note.receipt-text').textContent(),
        vote: (await page.locator('.receipt .vote-mark').textContent()).trim(),
      };
      await screenshot(page, 'receipt');

      const reopened = await context.newPage();
      const reopenedResponse = reopened.waitForResponse(inviteUrl, { timeout: 10_000 });
      await reopened.goto(link);
      const saved = (await (await reopenedResponse).json()).poll.ownAnswer;
      await reopened.getByLabel('お名前').waitFor({ timeout: 10_000 });
      await screenshot(reopened, 'reopened');
      const { token: _token, ...submitted } = request.postDataJSON();
      t.diagnostic(`POST ${JSON.stringify(submitted)}; reopened ${JSON.stringify(saved)}; receipt ${JSON.stringify(receipt)}`);
      assert.deepEqual(submitted, { name, comment, votes: [{ candidateId: id, value: 'yes' }] });
      assert.deepEqual(saved, { name, comment, votes: { [id]: 'yes' } });
      assert.deepEqual({ disabled, receipt }, {
        disabled: { votes: [true, true, true], name: true, comment: true },
        receipt: { name: `${saved.name}さんの回答を受け付けました。`, comment: `ひとこと：${saved.comment}`, vote: '参加' },
      });
    } finally {
      release();
      await context.close();
    }
  } finally {
    await browser.close();
    localD1(`
      DELETE FROM votes WHERE answer_id IN (SELECT id FROM answers WHERE poll_id = '${id}');
      DELETE FROM answers WHERE poll_id = '${id}';
      DELETE FROM candidates WHERE poll_id = '${id}';
      DELETE FROM invites WHERE id = '${id}';
      DELETE FROM polls WHERE id = '${id}';
      DELETE FROM groups WHERE id = '${id}';
    `);
  }
});
