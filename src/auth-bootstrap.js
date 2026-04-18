import { chromium } from 'playwright';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36';

function credentialsPath() {
  return path.join(process.cwd(), 'credentials.json');
}

function defaultUserDataDir() {
  return path.join(process.cwd(), '.playwright-google-profile');
}

async function extractAuthToken(page, maxAttempts = 15, delayMs = 2000) {
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
      const token = await page.evaluate(() => {
        // @ts-ignore
        return window?.WIZ_global_data?.SNlM0e || null;
      });
      if (token) {
        return token;
      }
    } catch (error) {
      const message = String(error?.message || '');
      const transientNavigationRace =
        message.includes('Execution context was destroyed') ||
        message.includes('Cannot find context with specified id') ||
        message.includes('Target closed');

      if (!transientNavigationRace) {
        throw error;
      }
    }
    await page.waitForTimeout(delayMs);
  }
  return null;
}

async function resolveChromeExecutable() {
  if (process.env.CHROME_PATH) {
    return process.env.CHROME_PATH;
  }

  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable'
  ];

  for (const file of candidates) {
    try {
      await fs.access(file);
      return file;
    } catch {
      // ignore
    }
  }

  return null;
}

function buildCookieHeader(contextCookies) {
  const cookieMap = new Map();
  for (const c of contextCookies) {
    const domain = c.domain || '';
    if (domain.includes('google.com') || domain.includes('notebooklm.google.com')) {
      cookieMap.set(c.name, c.value);
    }
  }
  if (!cookieMap.has('SAPISID')) {
    const fallbackSapisid =
      cookieMap.get('APISID') ||
      cookieMap.get('__Secure-3PAPISID') ||
      cookieMap.get('__Secure-1PAPISID') ||
      '';
    if (fallbackSapisid) {
      cookieMap.set('SAPISID', fallbackSapisid);
    }
  }
  return Array.from(cookieMap.entries())
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
}

function hasSapisidLikeCookie(contextCookies) {
  const names = new Set(contextCookies.map((c) => c.name));
  return (
    names.has('SAPISID') ||
    names.has('APISID') ||
    names.has('__Secure-3PAPISID') ||
    names.has('__Secure-1PAPISID')
  );
}

function getCookieNames(cookieHeader) {
  return cookieHeader
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((c) => c.split('=')[0])
    .filter(Boolean);
}

async function waitForNotebookLMReady(page, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const url = page.url();
    if (url.includes('notebooklm.google.com')) {
      return;
    }
    const bodyText = await page.locator('body').innerText().catch(() => '');
    if (bodyText.includes('This browser or app may not be secure')) {
      throw new Error(
        'Google blocked sign-in in automated browser context: This browser or app may not be secure.'
      );
    }
    await page.waitForTimeout(1000);
  }
  throw new Error('Timed out waiting for NotebookLM page after login.');
}

async function waitForNotebookLMPageInAnyTab(context, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const pages = context.pages();
    for (const p of pages) {
      const url = p.url();
      if (url.includes('notebooklm.google.com')) {
        return p;
      }
      const bodyText = await p.locator('body').innerText().catch(() => '');
      if (bodyText.includes('This browser or app may not be secure')) {
        throw new Error(
          'Google blocked sign-in in automated browser context: This browser or app may not be secure.'
        );
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error('Timed out waiting for NotebookLM page after login.');
}

async function waitForAuthenticatedSession(context, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const cookies = await context.cookies(
      'https://notebooklm.google.com',
      'https://accounts.google.com',
      'https://www.google.com',
      'https://google.com'
    );
    if (hasSapisidLikeCookie(cookies)) {
      return cookies;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  const cookies = await context.cookies(
    'https://notebooklm.google.com',
    'https://accounts.google.com',
    'https://www.google.com',
    'https://google.com'
  );
  const names = cookies.map((c) => c.name).join(', ');
  throw new Error(`SAPISID not found in extracted cookies. Cookie names: ${names}`);
}

async function tryAutoGoogleLogin(page, email, password) {
  await page.goto('https://accounts.google.com/signin', {
    waitUntil: 'domcontentloaded',
    timeout: 60000
  });

  await page.waitForSelector('input[type="email"], input[name="identifier"]', { timeout: 45000 });
  await page.fill('input[type="email"], input[name="identifier"]', email);
  await page.click('#identifierNext, button:has-text("Next"), button[type="button"]:has-text("Next")');

  await page.waitForSelector('input[type="password"], input[name="Passwd"]', { timeout: 60000 });
  await page.fill('input[type="password"], input[name="Passwd"]', password);
  await page.click('#passwordNext, button:has-text("Next"), button[type="button"]:has-text("Next")');
}

export async function bootstrapCredentialsWithPlaywright(options = {}) {
  const {
    mode = 'manual',
    email,
    password,
    headless = false,
    timeoutMs = 240000,
    userDataDir = defaultUserDataDir()
  } = options;

  let context;
  try {
    const executablePath = await resolveChromeExecutable();
    context = await chromium.launchPersistentContext(userDataDir, {
      ...(executablePath ? { executablePath } : { channel: 'chrome' }),
      headless,
      chromiumSandbox: true,
      userAgent: USER_AGENT,
      viewport: { width: 1280, height: 820 },
      ignoreDefaultArgs: ['--enable-automation'],
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-default-browser-check',
        '--no-first-run'
      ]
    });
    let page = context.pages()[0];
    if (!page) {
      page = await context.newPage();
    }
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', {
        get: () => undefined
      });
    });

    if (mode === 'auto') {
      if (!email || !password) {
        throw new Error('email and password are required for mode=auto');
      }
      try {
        await tryAutoGoogleLogin(page, email, password);
      } catch (error) {
        const message = String(error?.message || '');
        if (!message.includes('not be secure')) {
          throw error;
        }
      }
      await page.goto('https://notebooklm.google.com/', {
        waitUntil: 'domcontentloaded',
        timeout: 90000
      });
      await waitForNotebookLMReady(page, timeoutMs);
    } else {
      await page.goto('https://notebooklm.google.com/', {
        waitUntil: 'domcontentloaded',
        timeout: 90000
      });
      await waitForNotebookLMReady(page, timeoutMs);
    }

    const notebookPage = await waitForNotebookLMPageInAnyTab(context, timeoutMs);
    if (notebookPage !== page) {
      page = notebookPage;
    }

    const contextCookies = await waitForAuthenticatedSession(context, timeoutMs);
    const cookies = buildCookieHeader(contextCookies);
    if (!cookies || cookies.length < 50) {
      throw new Error('Failed to extract valid cookies from Playwright session.');
    }
    if (!cookies.includes('SAPISID=')) {
      const names = getCookieNames(cookies).join(', ');
      throw new Error(`SAPISID not found in extracted cookies. Cookie names: ${names}`);
    }

    const authToken = await extractAuthToken(page);
    if (!authToken) {
      throw new Error('Failed to extract auth token from NotebookLM page.');
    }

    const payload = { authToken, cookies };
    await fs.writeFile(credentialsPath(), JSON.stringify(payload, null, 2), 'utf-8');

    return {
      ok: true,
      savedTo: credentialsPath(),
      profilePath: userDataDir,
      authTokenLength: authToken.length,
      cookiesLength: cookies.length
    };
  } finally {
    if (context) {
      await context.close();
    }
  }
}
