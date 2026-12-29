import { request as httpRequest } from 'node:http';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { LOCKED_PORT, OPEN_PORT, RUN_ID, SCRIPT, TOKEN } from './fixtures.mjs';

/** Collects script errors and CSP violations, both of which must stay empty. */
function watch(page: Page): string[] {
  const problems: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(message.text());
  });
  page.on('pageerror', (error) => problems.push(error.message));
  return problems;
}

/** Playwright will not override Host, so the raw client does. */
function statusFor(path: string, headers: Record<string, string>, port = OPEN_PORT) {
  return new Promise<number>((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, path, headers }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on('error', reject);
    request.end();
  });
}

test('goes from the list of runs to the evidence', async ({ page }) => {
  const problems = watch(page);
  await page.goto('/');
  await page.getByRole('link', { name: 'Changed' }).click();
  await expect(page).toHaveURL(`/runs/${RUN_ID}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('1 of 1 consumer affected');
  await expect(page.getByText('returns "$-5.00"')).toBeVisible();
  await expect(page.getByText('returns "-$5.00"')).toBeVisible();
  await expect(page.getByText('Written by test-model')).toBeVisible();
  await page.getByText('Reproduction script').click();
  await expect(page.getByText("require('fixture-lib')")).toBeVisible();
  expect(problems).toEqual([]);
});

test('shows third-party text as text', async ({ page }) => {
  const problems = watch(page);
  for (const path of ['/', `/runs/${RUN_ID}`, '/dependencies?library=fixture-lib']) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    for (const details of await page.locator('details > summary').all()) await details.click();
    expect(await page.evaluate(() => (window as { __pwned?: number }).__pwned)).toBeUndefined();
    await expect(page.locator('main img')).toHaveCount(0);
    await expect(page.locator('a[href^="javascript:"]')).toHaveCount(0);
    expect(await page.locator('main').innerText()).not.toContain('\u202e');
  }
  await page.goto(`/runs/${RUN_ID}`);
  await expect(page.getByText(`formats ${SCRIPT}`)).toBeVisible();
  expect(problems).toEqual([]);
});

test('drills into one export of the dependency matrix', async ({ page }) => {
  await page.goto('/dependencies');
  await page.getByRole('link', { name: 'format' }).click();
  await expect(page.getByRole('heading', { name: 'Calls to format' })).toBeVisible();
  await expect(page.getByText('src/money.js:4')).toBeVisible();
});

test('has no detectable accessibility violations, light or dark', async ({ page }) => {
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    for (const path of ['/', `/runs/${RUN_ID}`, '/dependencies']) {
      await page.goto(path);
      const { violations } = await new AxeBuilder({ page }).analyze();
      expect(
        violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(' ')}`),
        `${path} ${colorScheme}`,
      ).toEqual([]);
    }
  }
});

test('fits a phone without scrolling the page sideways', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const path of ['/', `/runs/${RUN_ID}`, '/dependencies']) {
    await page.goto(path);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow, path).toBe(0);
  }
});

test('sends a strict policy with a fresh nonce', async ({ request }) => {
  const first = (await request.get('/')).headers();
  const second = (await request.get('/')).headers();
  const policy = first['content-security-policy'] ?? '';
  expect(policy).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic';/);
  expect(policy).not.toContain('unsafe');
  expect(second['content-security-policy']).not.toBe(policy);
  expect(first).toMatchObject({
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
  });
  expect(first['x-powered-by']).toBeUndefined();
});

test('refuses other hosts, writes and unknown addresses', async ({ request }) => {
  expect(await statusFor('/', { host: 'rebound.example' })).toBe(421);
  expect(await statusFor('/', { host: `localhost:${OPEN_PORT}` })).toBe(200);
  expect((await request.post('/')).status()).toBe(405);
  expect((await request.delete(`/runs/${RUN_ID}`)).status()).toBe(405);
  for (const path of [
    '/runs/nope',
    '/runs/..%2F..%2F..%2Fetc%2Fpasswd',
    '/runs/99999999-9999-4999-8999-999999999999',
    '/.env',
  ]) {
    const response = await request.get(path);
    expect(response.status(), path).toBe(404);
    expect(await response.text()).not.toContain('root:');
  }
});

test.describe('with a token', () => {
  const url = `http://127.0.0.1:${LOCKED_PORT}`;

  test('challenges every request, prefetches included', async ({ request }) => {
    const paths = ['/', `/runs/${RUN_ID}`, '/dependencies', '/icon.svg'];
    for (const path of paths) {
      expect((await request.get(url + path)).status(), path).toBe(401);
    }
    const prefetch = await request.get(`${url}/runs/${RUN_ID}`, {
      headers: { rsc: '1', 'next-router-prefetch': '1', purpose: 'prefetch' },
    });
    expect(prefetch.status()).toBe(401);
    expect(prefetch.headers()['www-authenticate']).toContain('Basic');
    // A header that once let requests skip Next.js middleware.
    const bypass = await request.get(url, {
      headers: { 'x-middleware-subrequest': 'proxy:proxy:proxy:proxy:proxy' },
    });
    expect(bypass.status()).toBe(401);
  });

  test('admits the right token only', async ({ request }) => {
    const get = (token: string) =>
      request.get(url, { headers: { authorization: `Bearer ${token}` } });
    expect((await get('wrong')).status()).toBe(401);
    expect((await get(TOKEN)).status()).toBe(200);
  });
});
