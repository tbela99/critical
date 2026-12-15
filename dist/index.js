/* 
	Generate critical CSS path from HTML pages to enable instantaneous rendering

	Author(s): Thierry Bela
	Version: 1.3.2
	License: MIT OR LGPL-3.0
 */
import * as playwright from 'playwright';
import { devices } from 'playwright';
import { chromium } from 'playwright-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { basename, dirname } from 'node:path';
import { readFileSync } from 'node:fs';
import { mkdtemp, writeFile, rm, realpath, mkdir } from 'node:fs/promises';
import { size } from './file/size.js';
import { fontscript } from './critical/fontscript.js';
import { styleText } from 'node:util';
import { parse, EnumToken, render, transform } from '@tbela99/rust-css-parser-napi';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { splitRule } from './utils/splitRule.js';

const require$1 = createRequire(import.meta.url);
const script = readFileSync(require$1.resolve('@tbela99/critical/umd'), { encoding: "utf-8" });
// @ts-ignore
const deviceNames = Object.values(devices);
let stealthLauncher = null;
/**
 * chromium launcher with the puppeteer-extra stealth plugin, created on first use
 */
function stealth() {
    if (stealthLauncher == null) {
        chromium.use(StealthPlugin());
        stealthLauncher = chromium;
    }
    return stealthLauncher;
}
/**
 * open a page without letting a stalled resource block it:
 * - wait for the document (DOMContentLoaded): navigation errors (dns, http, tls) still fail
 * - then for the load event, at most `loadTimeout` ms: a resource that never completes (a tracker blocked by a dns
 *   filter that drops the connections, a hanging third party script) prevented the load event and timed out goto()
 * - then for the network to be idle, at most `idleTimeout` ms: some pages never go idle (google.com, analytics,
 *   long polling)
 * the page is used as it is when a wait gives up: the stylesheets are loaded before the load event of the page
 */
async function load(page, url, label, verbose, loadTimeout = 10000, idleTimeout = 5000) {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    for (const [state, timeout] of [['load', loadTimeout], ['networkidle', idleTimeout]]) {
        await page.waitForLoadState(state, { timeout }).catch(() => {
            if (verbose) {
                console.error(styleText('yellow', `[${label}]> ${state == 'load' ? 'the page is still loading' : 'the network is still busy'} after ${timeout}ms, continuing`));
            }
        });
    }
}
async function sleep(duration) {
    return new Promise(resolve => setTimeout(resolve, duration + Math.ceil(Math.random() * 10)));
}
async function createBrowser(options, dimension, chromium, browserName) {
    const launchOptions = {
        headless: options.headless,
        bypassCSP: !options.secure,
        defaultViewport: {
            isMobile: true,
            isLandscape: false,
        },
        waitForInitialPage: false,
        args: [],
        ignoreDefaultArgs: ['--enable-automation']
    };
    launchOptions.args = [
        '--test-type',
        '--no-startup-window',
        `--window-size=${dimension.width},${dimension.height}`
    ];
    if (!options.secure) {
        launchOptions.args.push('--disable-web-security', '--allow-running-insecure-content', '--no-default-browser-check', '--ignore-certificate-errors', '--disable-site-isolation-trials');
    }
    if (options.container) {
        launchOptions.args.push("--disable-gpu", "--disable-dev-shm-usage", "--disable-setuid-sandbox", "--no-sandbox");
    }
    let contextData = {};
    if (options.browserType != null || options.randomUserAgent || options.randomBrowser) {
        contextData = deviceNames.slice().sort(() => [-1, 0, 1][Math.floor(3 * Math.random())]).filter(d => {
            if (browserName != d.defaultBrowserType) {
                return false;
            }
            if (options.browserType != null) {
                if (options.browserType == 'mobile') {
                    return d.isMobile;
                }
                else {
                    return !d.isMobile;
                }
            }
            return true;
        })[0];
    }
    const browser = await chromium.launch(launchOptions);
    const context = await browser.newContext({
        ...contextData,
        bypassCSP: !options.secure,
        viewport: dimension
    });
    if (options.randomUserAgent) {
        // antibot evasion
        await context.addInitScript(() => {
            Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        });
    }
    const page = await context.newPage();
    return { browser, context, page };
}
async function critical(url, options = {}) {
    if (typeof url === 'object') {
        options = url;
        url = options.url;
    }
    let html = '';
    let fonts = new Set;
    const styles = new Set;
    const stats = [];
    const browserName = (options.randomBrowser ? ['chromium', 'firefox', 'webkit', 'edge', 'chrome'][Math.floor(Math.random() * 5)] : options.browser ?? 'chromium');
    const browserType = (['chromium', 'firefox', 'webkit', 'edge', 'chrome'].includes(browserName) &&
        // @ts-ignore
        playwright[browserName]) ?? playwright.chromium ?? 'chromium';
    // stealth (on by default): the puppeteer-extra stealth evasions hide the headless browser from bot detection
    // (navigator.webdriver, HeadlessChrome user agent, plugins, window.chrome, WebGL vendor, ...). chromium only
    const chromium = options.stealth !== false && browserType.name() == 'chromium' ? stealth() : browserType;
    if (options.input != null) {
        const browser = await chromium.launch({ headless: true });
        const context = await browser.newContext();
        const page = await context.newPage();
        process.chdir(process.cwd());
        await load(page, options.input.startsWith('data:') ? options.input : 'data:text/html;base64,' + Buffer.from(options.input).toString('base64'), 'input', options.verbose);
        let base = options.base ?? 'file://' + process.cwd();
        if (!base.endsWith('/')) {
            base += '/';
        }
        if (!base.match(/^(([a-zA-Z]+:)?\/)?\//)) {
            base = 'file://' + process.cwd() + '/' + base;
        }
        options.input = await page.evaluate((base) => {
            // @ts-ignore
            const baseElement = (document.querySelector('base') ?? document.head.insertBefore(document.createElement('base'), document.head.firstChild));
            baseElement.href = base;
            // @ts-ignore
            const doctype = document.doctype;
            // @ts-ignore
            return `<!Doctype ${doctype.name}`
                + (doctype.publicId ? ` PUBLIC "${doctype.publicId}"` : '')
                + (doctype.systemId
                    ? (doctype.publicId ? `` : ` SYSTEM`) + ` "${doctype.systemId}"`
                    : ``)
                // @ts-ignore
                + `>` + '\n' + document.documentElement.outerHTML;
        }, base);
        const dir = await mkdtemp(tmpdir() + '/');
        await writeFile(dir + '/index.html', options.input);
        url = 'file://' + dir + '/index.html';
        // @ts-ignore
        process.on('exit', async () => await rm(dir, { recursive: true, force: true }));
        // @ts-ignore
        process.on('uncaughtException', async () => await rm(dir, { recursive: true, force: true }));
        // @ts-ignore
        process.on('unhandledRejection', async () => await rm(dir, { recursive: true, force: true }));
        await page.close();
        await context.close();
        await browser.close();
    }
    if (['"', "'"].includes(url.charAt(0))) {
        // @ts-ignore
        url = url.replace(/^(['"])([^\1\s]+)\1$/, '$2');
    }
    if (!url.match(/^([a-zA-Z]+:)?\/\//)) {
        url = 'file://' + (await realpath(url));
    }
    options = {
        headless: true,
        randomBrowser: false,
        fonts: true,
        screenshot: false,
        console: false,
        secure: false,
        filename: '',
        container: false,
        html: false,
        pause: 30,
        verbose: false,
        colorScheme: 'dark',
        output: 'output/', ...options, browser: browserName
    };
    let theUrl = new URL(url);
    let filePath = options.output + (options.output.endsWith('/') ? '' : '/') + browserName + (options.browserType != null ? '-' + options.browserType : '') + ('/' + options.colorScheme);
    let shortUrl = theUrl.protocol == 'data:' ? 'data.html' : (theUrl.protocol == 'file:' ? basename(theUrl.pathname) : theUrl.protocol + '//' + theUrl.host + theUrl.pathname);
    let dimensions;
    if (filePath.slice(-1) != '/') {
        filePath += '/';
    }
    if (theUrl.host !== '') {
        filePath += theUrl.host.replace(':', '@') + '/';
    }
    else {
        filePath += 'local_files/';
    }
    if (theUrl.pathname != '/') {
        filePath += basename(theUrl.pathname).replace(/\.[a-z]{1,4}$/, '').replace(/^[^a-zA-Z0-9_-]+/, '').replace(/[^a-zA-Z0-9_-]+/, '-');
    }
    else {
        filePath += 'index';
    }
    // @ts-ignore
    filePath = filePath.replace(/\/+$/, '');
    await mkdir(dirname(filePath), { recursive: true });
    options.filename = filePath;
    if (options.base != null) {
        if (!options.base.match(/^([a-z]+:\/)?\//)) {
            const parts1 = (filePath.endsWith('/') ? filePath.slice(0, -1) : filePath).split('/');
            const parts2 = (options.base.endsWith('/') ? options.base.slice(0, -1) : options.base).split('/');
            const result = [];
            parts1.pop();
            while (parts1.shift()) {
                result.push('..');
            }
            result.push(...parts2);
            options.base = result.join('/');
        }
    }
    if ('dimensions' in options) {
        dimensions = options.dimensions;
    }
    else {
        dimensions = Number.isInteger(options.width) && Number.isInteger(options.height) ? [{
                width: +options.width,
                height: +options.height
            }] : ['1920x1080', '1440x900', '1366x768', '1024x768', '768x1024', '320x480'];
    }
    if (dimensions.length == 0) {
        throw new Error(`No dimensions specified`);
    }
    if (typeof dimensions == 'string') {
        dimensions = dimensions.split(/\s/);
    }
    else if (!Array.isArray(dimensions)) {
        dimensions = [dimensions];
    }
    dimensions = dimensions.map((dimension) => {
        if (typeof dimension == 'string') {
            const parts = dimension.split(/[xX"']/g);
            return {
                width: +parts[0],
                height: +parts[1]
            };
        }
        return dimension;
    });
    dimensions.sort(() => [-1, 0, 1][Math.floor(3 * Math.random())]);
    // @ts-ignore
    for (const dimension of dimensions) {
        if (options.verbose || options.console) {
            console.error(styleText('blue', `[${shortUrl}]> selected browser `) + styleText('green', chromium.name()));
            console.error(styleText('blue', `[${shortUrl}${size}]> set viewport to `) + styleText('green', `${dimension.width}x${dimension.height}`));
        }
        const { browser, context, page } = await createBrowser(options, dimension, chromium, browserName);
        try {
            const size = ` (${dimension.width}x${dimension.height})`;
            await context.addInitScript(script + ';window.critical=critical;');
            await page.emulateMedia({
                colorScheme: options.colorScheme,
            });
            if (options.console) {
                page.on('console', (message) => 
                // @ts-ignore
                console.error(styleText('yellow', `[${shortUrl}${size}]> ${message.type().replace(/^([a-z])/, (all, one) => one.toUpperCase())} ${message.text()}`)))
                    // @ts-ignore
                    .on('pageerror', ({ message }) => console.error(styleText('red', `[${shortUrl}${size}]> ${message}`)))
                    .on('requestfailed', (request) => {
                    const failure = request.failure();
                    console.error(styleText('red', `[${shortUrl}${size}]> ${failure && failure.errorText} ${request.url()}`));
                });
            }
            console.error(styleText('blue', `[${shortUrl}${size}]> open `) + url);
            if (options.input != null) {
                const dir = await mkdtemp(tmpdir() + '/');
                await writeFile(dir + '/index.html', options.input);
                url = 'file://' + dir + '/index.html';
                // @ts-ignore
                process.on('exit', async () => await rm(dir, { recursive: true }));
                // @ts-ignore
                process.on('uncaughtException', async () => await rm(dir, { recursive: true }));
                // @ts-ignore
                process.on('unhandledRejection', async () => await rm(dir, { recursive: true }));
            }
            await load(page, url, `${shortUrl}${size}`, options.verbose);
            if (options.screenshot) {
                const screenshot = typeof options.screenshot == 'object' && Object.assign({}, options.screenshot) || { path: typeof options.screenshot == 'string' && options.screenshot || options.filename + '.png' || 'screenshot.png' };
                if (dimensions.length > 1) {
                    screenshot.path = screenshot.path.replace(/\.([^.]+)$/, `_${dimension.width}x${dimension.height}.\$1`);
                }
                if (options.verbose) {
                    console.error(styleText('blue', `[${shortUrl}${size}]> generating screenshot at `) + styleText('green', screenshot.path));
                }
                await page.screenshot(screenshot);
            }
            if (options.verbose) {
                console.error(styleText('blue', `[${shortUrl}${size}]> collect critical data`));
            }
            const data = await page.evaluate(async (param) => {
                // @ts-ignore
                return await critical.extract(param.options).then((result) => {
                    if (Array.isArray(result.fonts)) {
                        // @ts-ignore
                        result.fonts = (result.fonts).map((font) => JSON.stringify(font));
                    }
                    // @ts-ignore
                    if (param.options.verbose) {
                        console.error(JSON.stringify({ result }, null, 1));
                    }
                    return result;
                });
            }, { options });
            if (data.styles != null) {
                data.styles.forEach((line) => styles.add(line));
                data.fonts.forEach((line) => fonts.add(line));
                stats.push({ width: dimension.width, height: dimension.height, stats: data.stats });
                if (options.html != null && html === '') {
                    html = data.html ?? '';
                }
            }
        }
        catch (error) {
            console.error(error);
        }
        finally {
            await page.close();
            await context.close();
            await browser.close();
        }
        if (options.pause > 0) {
            await sleep(options.pause);
        }
    }
    let htmlFile = undefined;
    let fontJS = undefined;
    let minCssFile = undefined;
    let rawCssFile = undefined;
    let nestedCssFile = undefined;
    let minNestedCssFile = undefined;
    if (options.filename != null) {
        let rawCSS = [...styles].join('\n');
        let css = rawCSS;
        if (options.advanced) {
            const { browser, context, page } = await createBrowser(options, dimensions[0], chromium, browserName);
            await page.emulateMedia({
                colorScheme: options.colorScheme,
            });
            const dimension = dimensions[0];
            const size = ` (${dimension.width}x${dimension.height})`;
            console.error(styleText('blue', `[${shortUrl}${size}]> open `) + url);
            if (options.input != null) {
                const dir = await mkdtemp(tmpdir() + '/');
                await writeFile(dir + '/index.html', options.input);
                url = 'file://' + dir + '/index.html';
                // @ts-ignore
                process.on('exit', async () => await rm(dir, { recursive: true }));
                // @ts-ignore
                process.on('uncaughtException', async () => await rm(dir, { recursive: true, force: true }));
                // @ts-ignore
                process.on('unhandledRejection', async () => await rm(dir, { recursive: true, force: true }));
            }
            await load(page, url, shortUrl, options.verbose);
            // the ast lives in a native arena: nodes are ids, read and modified through the arena
            const { arena, ast } = await parse(rawCSS, { minify: false });
            arena.expand(ast);
            // the walker reads the children lazily: the current node can be detached
            for (const id of arena.walk(ast)) {
                if (arena.getType(id) == EnumToken.RuleNodeType) {
                    const filtered = await Promise.all(splitRule(arena.getSelector(id)).map(async (sel) => {
                        const rule = sel.filter(sel => !sel.match(/::?((before)|(after))/));
                        if (rule.length == 0) {
                            return sel;
                        }
                        // @ts-ignore
                        return await page.evaluate((param) => document.querySelector(param.sel) != null, { sel: rule.join('') }) ? sel : [];
                    })).then((r) => r.filter((r) => r.length > 0));
                    if (filtered.length == 0) {
                        arena.detach(id);
                    }
                    else {
                        arena.setSelector(id, filtered.reduce((acc, curr) => acc + (acc.length == 0 ? '' : ',') + curr.join(''), ''));
                    }
                }
            }
            css = render(arena, ast, { minify: false, expandNestingRules: true }).code;
            await page.close();
            await context.close();
            await browser.close();
        }
        const { code, unminified } = (await transform(css, { expandNestingRules: true }).then(result => {
            return { code: result.code, unminified: render(result.arena, result.ast, { minify: false, expandNestingRules: true }).code };
        }));
        const { code: nestedCSS, unminified: nestedUnminified } = (await transform(css, { nestingRules: true }).then(result => {
            return { code: result.code, unminified: render(result.arena, result.ast, { minify: false }).code };
        }));
        let cssFile = options.filename;
        if (cssFile.slice(-4) != '.css') {
            cssFile += '.css';
        }
        minCssFile = cssFile.slice(0, -4) + '.min.css';
        rawCssFile = cssFile.slice(0, -4) + '.raw.css';
        minNestedCssFile = cssFile.slice(0, -4) + '.nested.min.css';
        nestedCssFile = cssFile.slice(0, -4) + '.nested.css';
        console.error(styleText('blue', `[${shortUrl}]> writing css at `) + styleText('green', minCssFile + ' [' + size(code.length) + ']'));
        // @ts-ignore
        await writeFile(minCssFile, code);
        console.error(styleText('blue', `[${shortUrl}]> writing css at `) + styleText('green', cssFile + ' [' + size(unminified.length) + ']'));
        await writeFile(cssFile, unminified);
        // @ts-ignore
        await writeFile(rawCssFile, rawCSS);
        console.error(styleText('blue', `[${shortUrl}]> writing css at `) + styleText('green', minNestedCssFile + ' [' + size(nestedCSS.length) + ']'));
        // @ts-ignore
        await writeFile(minNestedCssFile, nestedCSS);
        console.error(styleText('blue', `[${shortUrl}]> writing css at `) + styleText('green', nestedCssFile + ' [' + size(nestedUnminified.length) + ']'));
        await writeFile(nestedCssFile, nestedUnminified);
        // @ts-ignore
        await writeFile(rawCssFile, rawCSS);
        if (options.html != null && html != null && html !== '') {
            const match = html.match(/<style data-critical="true">((.|[\r\n])*?)<\/style>/);
            if (match) {
                html = html.replace(match[0], `<style data-critical="true">${css}</style>`);
            }
            htmlFile = options.filename + '.html';
            // @ts-ignore
            await writeFile(htmlFile, html);
        }
    }
    const fontObjects = new Set([...fonts].map((font) => JSON.parse(font)));
    if (options.fonts) {
        let fontJS = options.filename;
        let data = '/* no font found! */';
        if (fontJS.slice(-3) != '.js') {
            fontJS += '.js';
        }
        if (fontObjects.size == 0) {
            console.error(styleText('yellow', `[${shortUrl}]> no preload font found`));
        }
        else {
            data = fontscript([...fontObjects]);
            console.error(styleText('blue', `[${shortUrl}]> writing `) + styleText('green', fontObjects.size.toString()) + styleText('blue', ` preload font script at `) +
                styleText('green', `${fontJS} [` + size(data.length) + ']'));
        }
        // @ts-ignore
        await writeFile(fontJS, data);
    }
    return {
        styles: [...styles],
        files: {
            html: htmlFile,
            fonts: fontJS,
            css: {
                min: minCssFile,
                raw: rawCssFile,
                nested: nestedCssFile,
                minNested: minNestedCssFile
            }
        }, fonts: [...fonts], stats, html
    };
}

export { critical };
//# sourceMappingURL=index.js.map
