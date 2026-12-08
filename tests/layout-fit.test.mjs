import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, extname, join, normalize, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Every screen must fit the first view: header, main content, actions and footer
// visible without scrolling the page. Long lists scroll inside their own panel.
// Drives a locally installed Chrome or Edge over the DevTools pipe, so the suite
// keeps zero dependencies; without a browser the test is skipped.

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const VIEWPORTS = [
    { width: 390, height: 664, mobile: true },   // phone, below the browser bars
    { width: 768, height: 1024, mobile: true },  // tablet
    { width: 1280, height: 720, mobile: false },
    { width: 1440, height: 900, mobile: false }
];

// One walk through every screen and state, secondary sections closed: each
// step's clicks run after the previous step's, then the screen is measured.
const WALK = [
    ['PC programs', []],
    ['Emulation', ['.main-tab-btn[data-tab="emulation"]']],
    ['APK files', ['.main-tab-btn[data-tab="apk-files"]']],
    ['PC Setup, choose', ['.main-tab-btn[data-tab="pc-programs"]', '#startWindowsSetup']],
    ['PC Setup, review', ['#applyZeroFilezSelection', '#setupStep1Next']],
    ['PC Setup, install', ['#setupStep2Next']],
    ['Vault', ['#modeToggle']]
];

const LANGUAGES = ['it', 'en'];

// A list squeezed below this height no longer shows a useful amount of content.
const MIN_LIST_HEIGHT = 88;

const CONTENT_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon'
};

function findBrowser() {
    const candidates = [process.env.CHROME_PATH];
    if (process.platform === 'win32') {
        for (const base of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]) {
            if (!base) continue;
            candidates.push(join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
            candidates.push(join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
        }
    } else if (process.platform === 'darwin') {
        candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
        candidates.push('/Applications/Chromium.app/Contents/MacOS/Chromium');
    } else {
        for (const dir of (process.env.PATH || '').split(delimiter)) {
            for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
                candidates.push(join(dir, name));
            }
        }
    }
    return candidates.find(candidate => candidate && existsSync(candidate));
}

function serveSite() {
    const server = createServer((request, response) => {
        const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
        const file = normalize(join(ROOT, path === '/' ? 'index.html' : path));
        if (!file.startsWith(ROOT + sep) || !existsSync(file) || statSync(file).isDirectory()) {
            response.writeHead(404);
            response.end();
            return;
        }
        response.writeHead(200, { 'content-type': CONTENT_TYPES[extname(file)] || 'application/octet-stream' });
        response.end(readFileSync(file));
    });
    return new Promise(done => server.listen(0, '127.0.0.1', () => done(server)));
}

function launchBrowser(executable) {
    const profile = mkdtempSync(join(tmpdir(), 'zerofilez-layout-'));
    const args = [
        '--headless=new', '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check',
        '--disable-gpu', '--disable-extensions', `--user-data-dir=${profile}`
    ];
    // CI Linux runners restrict the user-namespace sandbox; the page is our own local site.
    if (process.platform === 'linux' && process.env.CI) args.push('--no-sandbox');
    args.push('about:blank');

    const child = spawn(executable, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    const pending = new Map();
    let nextId = 0;
    let buffer = '';

    child.stdio[3].on('error', () => {});
    child.stdio[4].setEncoding('utf8');
    child.stdio[4].on('data', chunk => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\0')) >= 0) {
            const message = JSON.parse(buffer.slice(0, end));
            buffer = buffer.slice(end + 1);
            const waiter = pending.get(message.id);
            if (!waiter) continue;
            pending.delete(message.id);
            if (message.error) waiter.reject(new Error(message.error.message));
            else waiter.resolve(message.result);
        }
    });
    child.on('exit', () => {
        for (const waiter of pending.values()) waiter.reject(new Error('The browser closed unexpectedly.'));
        pending.clear();
    });

    // Every command gets a deadline, so a stuck browser fails the test instead of hanging CI.
    const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`${method} got no answer from the browser.`));
        }, 30_000);
        const settle = finish => value => {
            clearTimeout(timer);
            finish(value);
        };
        pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
        child.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });

    const close = async () => {
        if (child.exitCode === null && child.signalCode === null) {
            const exited = new Promise(done => child.once('exit', done));
            // Browser.close also stops the helper processes; force it if Chrome hangs.
            send('Browser.close').catch(() => {});
            const force = setTimeout(() => child.kill('SIGKILL'), 5_000);
            await exited;
            clearTimeout(force);
        }
        try {
            rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        } catch {
            // A helper process may still be writing; a leftover temp profile is harmless.
        }
    };

    return { send, close };
}

// Runs inside the page: how far the page scrolls, which controls sit below the
// first view outside a scrolling list, and which lists are squeezed too small.
function measureScreen(minListHeight) {
    const viewportHeight = window.innerHeight;
    const scrolls = element => {
        const { overflowY } = getComputedStyle(element);
        return (overflowY === 'auto' || overflowY === 'scroll') && element.scrollHeight > element.clientHeight;
    };
    const insideScrollingList = element => {
        for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
            if (scrolls(parent)) return true;
        }
        return false;
    };
    const visible = element => {
        const box = element.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && getComputedStyle(element).visibility !== 'hidden';
    };
    const name = element => element.id || element.getAttribute('aria-label') ||
        element.textContent.trim().replace(/\s+/g, ' ').slice(0, 40) || element.tagName.toLowerCase();

    const controlsBelowFold = [...document.querySelectorAll('a[href], button, input, select, textarea, summary')]
        .filter(element => visible(element) && element.getBoundingClientRect().bottom > viewportHeight + 1)
        .filter(element => !insideScrollingList(element))
        .map(name);
    const crampedLists = [...document.querySelectorAll('main *')]
        .filter(element => visible(element) && scrolls(element) && element.tagName !== 'TEXTAREA')
        .filter(element => element.clientHeight < minListHeight)
        .map(element => `${name(element)} (${element.clientHeight}px)`);

    return {
        overflow: document.documentElement.scrollHeight - viewportHeight,
        controlsBelowFold,
        crampedLists
    };
}

test('every screen fits the first view at the four reference sizes', { timeout: 180_000 }, async t => {
    const executable = findBrowser();
    if (!executable) {
        t.skip('No Chrome or Edge found; set CHROME_PATH to run the layout check.');
        return;
    }

    const server = await serveSite();
    const origin = `http://127.0.0.1:${server.address().port}`;
    const browser = launchBrowser(executable);

    try {
        const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
        const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
        const page = (method, params) => browser.send(method, params, sessionId);

        const evaluate = async expression => {
            const { result, exceptionDetails } = await page('Runtime.evaluate', {
                expression, awaitPromise: true, returnByValue: true
            });
            if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
            return result.value;
        };
        const waitFor = async (expression, what) => {
            const deadline = Date.now() + 15_000;
            while (Date.now() < deadline) {
                try {
                    if (await evaluate(expression)) return;
                } catch {
                    // The new document may still be replacing the old one.
                }
                await new Promise(done => setTimeout(done, 50));
            }
            throw new Error(`Timed out waiting for ${what}.`);
        };

        const failures = [];
        let visit = 0;

        for (const viewport of VIEWPORTS) {
            await page('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1 });

            for (const lang of LANGUAGES) {
                const visitId = String(++visit);
                await page('Page.navigate', { url: `${origin}/index.html?lang=${lang}&visit=${visitId}` });
                await waitFor(
                    `new URLSearchParams(location.search).get('visit') === '${visitId}' && ` +
                    `document.readyState === 'complete' && ` +
                    `document.querySelector('#pc-programs-list .pc-program-category') !== null`,
                    'the catalog to render'
                );
                await evaluate('document.fonts.ready.then(() => true)');

                for (const [state, clicks] of WALK) {
                    for (const selector of clicks) {
                        await evaluate(`(() => {
                            const control = document.querySelector(${JSON.stringify(selector)});
                            if (!control) throw new Error('Missing control ${selector}');
                            control.click();
                        })()`);
                    }
                    await evaluate('new Promise(done => setTimeout(() => done(true), 80))');

                    const result = await evaluate(`(${measureScreen})(${MIN_LIST_HEIGHT})`);
                    const where = `${viewport.width}×${viewport.height} ${lang} · ${state}`;
                    if (result.overflow > 0) failures.push(`${where}: page scrolls ${result.overflow}px`);
                    if (result.controlsBelowFold.length) {
                        failures.push(`${where}: controls below the first view: ${result.controlsBelowFold.join(', ')}`);
                    }
                    if (result.crampedLists.length) {
                        failures.push(`${where}: list squeezed under ${MIN_LIST_HEIGHT}px: ${result.crampedLists.join(', ')}`);
                    }
                }
            }
        }

        assert.deepEqual(failures, []);
    } finally {
        await browser.close();
        server.closeAllConnections();
        await new Promise(done => server.close(done));
    }
});
