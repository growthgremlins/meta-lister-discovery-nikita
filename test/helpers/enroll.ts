import type { Page } from 'playwright';

/**
 * TEST FIXTURE ONLY. Stands in for the salesperson signing in themselves through the remote enrollment screen
 * (not built yet). Product code must never type a salesperson's password; this helper lives under test/ on purpose.
 */
export async function fixtureSignIn(page: Page, baseUrl: string, username: string, password: string): Promise<void> {
  await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
  await page.fill('input[name=username]', username);
  await page.fill('input[name=password]', password);
  await Promise.all([page.waitForURL(/\/listings\/mine$/), page.click('[data-testid=login-submit]')]);
}
