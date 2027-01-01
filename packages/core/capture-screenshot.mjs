import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

export function resolveChromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

async function waitForServer(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Preview server did not respond at ${url} within ${timeoutMs}ms`);
}

export async function captureScreenshot({
  repoRoot,
  outPath,
  previewCommand = 'npm run preview',
  url = '',
  viewport = '1280x720',
  mobile = false,
  query = '',
  readySelector = 'canvas, #app, #root, body',
  steps = [],
  initLocalStorage = {},
  blockUrls = ['**/*googlesyndication.com/**', '**/*doubleclick.net/**', '**/*googleadservices.com/**'],
}) {
  const vpMatch = String(viewport).match(/^(\d+)x(\d+)$/i);
  if (!vpMatch) throw new Error(`Invalid viewport "${viewport}" (expected WxH)`);
  const width = Number(vpMatch[1]);
  const height = Number(vpMatch[2]);

  const resolvedOut = path.isAbsolute(outPath) ? outPath : path.resolve(repoRoot, outPath);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });

  let serverProc = null;
  let targetUrl = url;

  if (!targetUrl) {
    const port = 4180 + Math.floor(Math.random() * 200);
    const q = query ? `?${String(query).replace(/^\?/, '')}` : '';
    targetUrl = `http://127.0.0.1:${port}/${q}`;
    const cmd = previewCommand.includes('--port')
      ? previewCommand
      : `${previewCommand} -- --host 127.0.0.1 --port ${port} --strictPort`;
    serverProc = spawn('bash', ['-lc', cmd], {
      cwd: repoRoot,
      stdio: 'ignore',
      detached: true,
    });
    await waitForServer(targetUrl);
  }

  let browser;
  try {
    const executablePath = resolveChromeExecutable();
    browser = await chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });
    const context = await browser.newContext({
      viewport: { width, height },
      hasTouch: mobile,
      isMobile: mobile,
    });
    for (const pattern of blockUrls) {
      await context.route(pattern, (route) => route.abort());
    }
    const page = await context.newPage();

    if (initLocalStorage && Object.keys(initLocalStorage).length > 0) {
      await page.addInitScript((entries) => {
        for (const [k, v] of Object.entries(entries)) {
          localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
        }
      }, initLocalStorage);
    }

    await page.goto(targetUrl, { waitUntil: 'networkidle', timeout: 20000 }).catch(() =>
      page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 20000 })
    );
    if (readySelector) {
      await page.waitForSelector(readySelector, { timeout: 10000 }).catch(() => {});
    }
    await page.waitForTimeout(450);

    for (const step of steps || []) {
      if (step.type === 'click' && step.selector) {
        await page.locator(step.selector).first().click({ timeout: step.timeout || 5000 });
      } else if (step.type === 'waitForSelector' && step.selector) {
        await page.waitForSelector(step.selector, {
          state: step.state || 'visible',
          timeout: step.timeout || 8000,
        });
      } else if (step.type === 'wait') {
        await page.waitForTimeout(Number(step.ms || 400));
      } else if (step.type === 'evaluate' && step.script) {
        await page.evaluate(step.script);
      }
    }

    await page.screenshot({ path: resolvedOut, fullPage: false });
    return { ok: true, outPath: resolvedOut, viewport: `${width}x${height}`, mobile };
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (serverProc?.pid) {
      try {
        process.kill(-serverProc.pid, 'SIGTERM');
      } catch {
        try {
          serverProc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }
  }
}
