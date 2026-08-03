require("dotenv").config()
const debug = require('debug')('ep-scraper:virginianaturalgas');
const { arrayUniq } = require("../../helpers/arrayHelpers");
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts,
    sleep,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// ── Stealth helpers ──────────────────────────────────────────────────────────

/** Gaussian-ish random via Box-Muller (clamped to [min, max]) */
function gaussianRandom(mean, stddev, min, max) {
    let u1, u2, z;
    do {
        u1 = Math.random();
        u2 = Math.random();
        z = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
    } while (false);
    return Math.min(max, Math.max(min, Math.round(mean + z * stddev)));
}

/** Random int in [min, max] inclusive */
function randInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

/**
 * Type text with realistic, variable per-keystroke delays.
 * Humans type in bursts with occasional pauses — this replicates that.
 */
async function humanType(page, selector, text, { baseMean = 95, baseStd = 35, pauseChance = 0.08, pauseMin = 200, pauseMax = 600 } = {}) {
    await page.focus(selector);
    await sleep(randInt(150, 400)); // brief pause after focusing, like a human would
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        // occasional longer pause mid-typing (thinking / looking at keyboard)
        if (Math.random() < pauseChance) {
            await sleep(randInt(pauseMin, pauseMax));
        }
        const delay = gaussianRandom(baseMean, baseStd, 35, 260);
        await page.keyboard.type(char, { delay });
    }
}

/**
 * Move the mouse to an element's bounding box in a natural-looking way
 * with slight overshoot and jitter, then optionally click.
 */
async function humanMouseMove(page, selector, { click = false } = {}) {
    const el = await page.$(selector);
    if (!el) return;
    const box = await el.boundingBox();
    if (!box) return;

    // target a random point inside the element (not dead-centre)
    const targetX = box.x + box.width * (0.25 + Math.random() * 0.5);
    const targetY = box.y + box.height * (0.25 + Math.random() * 0.5);

    // move in 2-4 intermediate steps to look organic
    const steps = randInt(2, 4);
    const currentPos = await page.evaluate(() => ({ x: window.__mouseX || 0, y: window.__mouseY || 0 }));
    let cx = currentPos.x || randInt(100, 400);
    let cy = currentPos.y || randInt(100, 300);

    for (let s = 1; s <= steps; s++) {
        const progress = s / steps;
        const jitterX = randInt(-8, 8);
        const jitterY = randInt(-6, 6);
        const nx = cx + (targetX - cx) * progress + jitterX;
        const ny = cy + (targetY - cy) * progress + jitterY;
        await page.mouse.move(nx, ny, { steps: randInt(3, 8) });
        await sleep(randInt(15, 50));
    }
    // final correction to land on the actual target
    await page.mouse.move(targetX, targetY, { steps: randInt(2, 5) });

    if (click) {
        await sleep(randInt(40, 150));
        await page.mouse.click(targetX, targetY);
    }
}

/** Scroll the page like a human skimming content */
async function humanScroll(page, { scrolls = null, minPx = 80, maxPx = 300 } = {}) {
    const numScrolls = scrolls || randInt(2, 5);
    for (let i = 0; i < numScrolls; i++) {
        const distance = randInt(minPx, maxPx);
        await page.evaluate((d) => window.scrollBy(0, d), distance);
        await sleep(randInt(300, 900));
    }
}

/** Slight random viewport size — avoids the 800×600 Puppeteer default fingerprint */
function randomViewport() {
    const widths  = [1366, 1440, 1536, 1600, 1920];
    const heights = [768, 900, 864, 900, 1080];
    const idx = randInt(0, widths.length - 1);
    return { width: widths[idx] + randInt(-20, 20), height: heights[idx] + randInt(-10, 10) };
}

/** Pick a random accept-language that looks like a real US browser */
function randomAcceptLanguage() {
    const options = [
        'en-US,en;q=0.9',
        'en-US,en;q=0.9,es;q=0.8',
        'en-US,en;q=0.9,fr;q=0.8',
        'en-US,en;q=0.9,de;q=0.7',
        'en-US,en;q=0.8',
    ];
    return options[randInt(0, options.length - 1)];
}

/** Pick a random but realistic platform string */
function randomPlatform() {
    const options = ['Win32', 'Win32', 'Win32', 'MacIntel', 'MacIntel']; // weighted toward Windows
    return options[randInt(0, options.length - 1)];
}

/**
 * Fingerprint hardening script injected via evaluateOnNewDocument.
 * Runs BEFORE any site JavaScript — critical, because bot detectors probe
 * the environment immediately on page load, before DOMContentLoaded.
 */
function getFingerprintHardeningScript() {
    const platform = randomPlatform();
    const lang = randomAcceptLanguage().split(',')[0]; // primary language

    // We return a string that will be evaluated in page context
    return `
    (() => {
        // ── chrome.runtime ──
        // Puppeteer's bundled Chromium is missing chrome.runtime which real Chrome has.
        if (!window.chrome) window.chrome = {};
        if (!window.chrome.runtime) {
            window.chrome.runtime = {
                connect: function() {},
                sendMessage: function() {},
                id: undefined
            };
        }

        // ── navigator.webdriver ──
        // Belt-and-suspenders: stealth plugin should handle this, but just in case
        Object.defineProperty(navigator, 'webdriver', { get: () => false });

        // ── navigator.plugins ──
        // Headless/automated Chrome often has 0 plugins — a major fingerprint signal.
        // Inject a realistic plugin list that matches a typical Chrome install.
        Object.defineProperty(navigator, 'plugins', {
            get: () => {
                const fakePlugins = [
                    { name: 'Chrome PDF Plugin', filename: 'internal-pdf-viewer', description: 'Portable Document Format', length: 1 },
                    { name: 'Chrome PDF Viewer', filename: 'mhjfbmdgcfjbbpaeojofohoefgiehjai', description: '', length: 1 },
                    { name: 'Native Client', filename: 'internal-nacl-plugin', description: '', length: 2 },
                ];
                const arr = Object.create(PluginArray.prototype);
                fakePlugins.forEach((p, i) => {
                    const plugin = Object.create(Plugin.prototype);
                    Object.defineProperties(plugin, {
                        name: { value: p.name },
                        filename: { value: p.filename },
                        description: { value: p.description },
                        length: { value: p.length },
                    });
                    arr[i] = plugin;
                });
                Object.defineProperty(arr, 'length', { value: fakePlugins.length });
                arr.item = (i) => arr[i] || null;
                arr.namedItem = (name) => Array.from({length: arr.length}, (_, i) => arr[i]).find(p => p.name === name) || null;
                arr.refresh = () => {};
                return arr;
            }
        });

        // ── navigator.languages & language ──
        Object.defineProperty(navigator, 'languages', { get: () => ${JSON.stringify(randomAcceptLanguage().split(',').map(l => l.split(';')[0]))} });
        Object.defineProperty(navigator, 'language', { get: () => '${lang}' });

        // ── navigator.platform ──
        Object.defineProperty(navigator, 'platform', { get: () => '${platform}' });

        // ── navigator.hardwareConcurrency ──
        // Puppeteer sometimes leaks 1 or 2 cores; real machines have more
        Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => ${randInt(4, 16)} });

        // ── navigator.deviceMemory ──
        Object.defineProperty(navigator, 'deviceMemory', { get: () => ${[4, 8, 8, 16][randInt(0, 3)]} });

        // ── Permissions API ──
        const origQuery = navigator.permissions?.query?.bind(navigator.permissions);
        if (origQuery) {
            navigator.permissions.query = (params) =>
                params.name === 'notifications'
                    ? Promise.resolve({ state: Notification.permission })
                    : origQuery(params);
        }

        // ── WebGL renderer/vendor ──
        // Bot detectors check for "Google SwiftShader" which is the headless GPU emulator.
        const getParameterOrig = WebGLRenderingContext.prototype.getParameter;
        WebGLRenderingContext.prototype.getParameter = function(param) {
            // UNMASKED_VENDOR_WEBGL
            if (param === 0x9245) return 'Intel Inc.';
            // UNMASKED_RENDERER_WEBGL
            if (param === 0x9246) return 'Intel(R) Iris(TM) Plus Graphics 640';
            return getParameterOrig.call(this, param);
        };
        // Same for WebGL2
        if (typeof WebGL2RenderingContext !== 'undefined') {
            const getParam2Orig = WebGL2RenderingContext.prototype.getParameter;
            WebGL2RenderingContext.prototype.getParameter = function(param) {
                if (param === 0x9245) return 'Intel Inc.';
                if (param === 0x9246) return 'Intel(R) Iris(TM) Plus Graphics 640';
                return getParam2Orig.call(this, param);
            };
        }

        // ── Canvas fingerprint noise ──
        const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
        HTMLCanvasElement.prototype.toDataURL = function(type) {
            if (this.width === 0 || this.height === 0) return origToDataURL.apply(this, arguments);
            const ctx = this.getContext('2d');
            if (ctx) {
                try {
                    const imgData = ctx.getImageData(0, 0, 1, 1);
                    imgData.data[0] = imgData.data[0] ^ 1;
                    ctx.putImageData(imgData, 0, 0);
                } catch(e) {} // ignore tainted canvas errors
            }
            return origToDataURL.apply(this, arguments);
        };

        // ── Prevent detection of automation CDP targets ──
        // Some bot detectors call window.Reflect.ownKeys(window) and look for __puppeteer, cdc_,
        // or other CDP injected variables. Clean them up.
        const cdpKeys = Object.keys(window).filter(k => k.match(/^(cdc_|__puppeteer|callPhantom|_phantom|__nightmare|domAutomation|callSelenium|_selenium|__webdriver)/));
        cdpKeys.forEach(k => { try { delete window[k]; } catch(e) {} });
    })();
    `;
}

// ── Launch options ───────────────────────────────────────────────────────────

const customPuppeteerLaunchOptions = {
    defaultTimeout: 60 * 1000,
    __clickUsingEvaluate: true,
    filterAccounts: false,
    scraperId: 7, //TODO: Update this
    __requiresStealth: true,
    __useDefaultUserAgent: true, // let stealth plugin manage the UA for consistency
    headless: false,             // headful mode — shares full rendering engine, much harder to fingerprint
    args: [
        '--disable-blink-features=AutomationControlled',  // removes navigator.webdriver flag
        `--window-size=${randomViewport().width},${randomViewport().height}`,
        '--disable-features=IsolateOrigins,site-per-process', // reduces cross-origin fingerprinting surface
        '--disable-site-isolation-trials',
        '--disable-features=AutomationControlled',           // belt-and-suspenders with the blink flag above
        '--disable-infobars',                                 // hides "Chrome is being controlled" bar
        '--disable-background-timer-throttling',              // keeps timers realistic in background tabs
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-popup-blocking',
    ]
}

let loginDetails = {
    loginUrl: 'https://customerportal.southerncompany.com/User/Login?LDC=2',
    usernameSelector: 'input[id*="username"]',
    passwordSelector: 'input[id*="inputPassword"]',
    loginButtonSelector: 'input[id*="loginbtn"]',
    loginSuccessSelector: 'a[href="/User/Logout"]',
    badCredentialsSelector: "#errorMessage",
    invalidFormDataEntered: "#errorMessage",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    viewBillSelector: 'a[href*="/Billing/ViewBill?"]',
    accountsListLink: 'https://customerportal.southerncompany.com/Account/AccountList',
    goBackToAccountsSummarySelector: '[name="Action::NavigateToAccountSummary"]',
    accountListItemSelector: 'td a[href*="NavigateToAccountSummary?accntId"]',
    accountSummary: 'li a[href="/Account/AccountList"]',
    billDetailsApiPath: '/Billing/ViewBill?',
    downloadedFileName: "ViewBill.pdf"
}

// NOTE: we now create a *new* browserHelper per account so each one gets a
// completely fresh browser process — different TLS fingerprint, no shared CDP
// state, no detectable context re-use.
//
// Because browserHelper.enableStealth() mutates the module-level `puppeteer`
// variable via puppeteer.use(), we pre-register the stealth plugin ONCE here
// to avoid double-registration across instances.
let _stealthBootstrapped = false;

let browserHelper; // will be initialised per-account in main()

async function main() {

    const downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts, acctNums} = await getAccounts(336, {dateThreshold: 28});
    debug("acctNums", JSON.stringify(acctNums));

    for (let i = 0; i < uniqueAccounts.length; i++) {
        const account = uniqueAccounts[i];
        const baseError = {
            utility_company_scraper_id: 7, //TODO: Update this
            online_access_username: account.online_access_username
        }
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        // ── Fresh browser for every account ──
        // Each launch gets a randomised window size, fresh stealth init, and clean state.
        // This is the single biggest anti-detection change: bot detection can no longer
        // correlate accounts via a shared browser instance.
        const vp = randomViewport();
        const perAccountLaunchOptions = {
            ...customPuppeteerLaunchOptions,
            args: [
                ...customPuppeteerLaunchOptions.args.filter(a => !a.startsWith('--window-size')),
                `--window-size=${vp.width},${vp.height}`,
            ]
        };
        browserHelper = new browserHelperClass(perAccountLaunchOptions);
        browserHelper.__downloadPath = downloadPath;

        // On the very first iteration the stealth plugin hasn't been registered yet.
        // On subsequent iterations the module-level puppeteer var already has it,
        // so we tell the new instance "stealth is already on" to prevent double-use().
        if (_stealthBootstrapped) {
            browserHelper.__isStealthEnabled = true;
            browserHelper.__isPuppeteerExtraEnabled = true;
        }

        try {
            // Monkey-patch getNewPage to inject evaluateOnNewDocument BEFORE any navigation.
            // This is critical — the hardening must run before the site's own JS loads.
            const origGetNewPage = browserHelper.getNewPage.bind(browserHelper);
            browserHelper.getNewPage = async function() {
                const page = await origGetNewPage();
                // Set realistic viewport
                await page.setViewport(vp);
                // evaluateOnNewDocument runs before every new page/navigation — so every
                // subsequent page.goto also gets the hardening, not just the first one.
                await page.evaluateOnNewDocument(getFingerprintHardeningScript());
                // Set extra HTTP headers that match a real browser
                await page.setExtraHTTPHeaders({
                    'Accept-Language': randomAcceptLanguage(),
                    'sec-ch-ua-platform': `"${randomPlatform() === 'Win32' ? 'Windows' : 'macOS'}"`,
                });
                return page;
            };

            await browserHelper.logIn(loginDetails);
            _stealthBootstrapped = true; // stealth plugin is now registered on the module-level puppeteer
            await randomSleepDuration(debug, 3, 7);

            await scrapeGlobalAccount(browserHelper.page, loginDetails, acctNums);
        } catch (err) {
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
            await savePuppeteerError(baseError, err)
        }

        // ── Full teardown: kill the entire browser process ──
        await browserHelper.closeBrowser();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        // long pause between accounts — looks like a user closing the tab and coming back later
        if (i < uniqueAccounts.length - 1) {
            const pauseSecs = randInt(15, 40);
            debug(`Waiting ${pauseSecs}s before next account (full browser restart)...`);
            await sleep(pauseSecs * 1000);
        }
    }

    process.exit();
}

async function scrapeGlobalAccount(page, loginDetails, acctNums) {

    let accounts = await getAccountsToScrape(page, acctNums);


    debug(`accounts before filter:`, accounts)
    debug(`acctNums`, acctNums)
    accounts = accounts.filter(acc =>
      acctNums.map(num => num.replace(/[^\d]/g, "").trim()).includes(acc.accountNumber) || acctNums.map(num => num.replace(/[^\d]/g, "").trim().slice(0,-1)).includes(acc.accountNumber)
    )
    debug(`accounts:`, accounts)

    for (let account of accounts) {
        try {
            await scrapeAccount(page, account);
        } catch (err) {
            debug(`[${account.accountNumber}]: Error scraping account`, err);
        }
        // stagger between accounts like a real user browsing
        await randomSleepDuration(debug, 4, 10);
    }
}

async function getAccountsToScrape(page, acctNums) {

    debug(`[${loginDetails.online_access_username}]: opening accounts list page`);
    await randomSleepDuration(debug, 3, 7)

    await page.goto(dashboardSelectors.accountsListLink, { waitUntil: 'networkidle2' });
    await page.waitForSelector(dashboardSelectors.goBackToAccountsSummarySelector);
    // simulate a user skimming the page before interacting
    await humanScroll(page, { scrolls: randInt(1, 3), minPx: 50, maxPx: 200 });
    
    debug(`[${loginDetails.online_access_username}] accounts list page loaded`);
    let accountRows = []
    
    async function fetchAccountRows(page, accountRowSelector, accountsListLink, startPage = 1, endPage = 5) {
        let accountRows = [];
        for (let i = startPage; i <= endPage; i++) {
            if (i > 1) {
                await randomSleepDuration(debug, 2, 5); // pause between pagination like a real user
                await page.goto(`${accountsListLink}?page=${i}`, { waitUntil: 'networkidle2' });
                await page.waitForSelector(dashboardSelectors.goBackToAccountsSummarySelector);
                await humanScroll(page, { scrolls: randInt(1, 2) });
            }
            const pageAccountRows = await page.evaluate((selector) => {
                return Array.from(document.querySelectorAll(selector)).map(row => ({
                    accountHref: row.href,
                    accountNumber: row.innerText.trim()
                }));
            }, accountRowSelector);
            accountRows.push(...pageAccountRows);
        }
        return accountRows;
    }

    let accounts = await fetchAccountRows(page, dashboardSelectors.accountListItemSelector, dashboardSelectors.accountsListLink);

    accounts = arrayUniq(accounts, ["accountHref"])


    debug(`[${loginDetails.online_access_username}]: ${accounts.length} accounts`, JSON.stringify(accounts));

    // eventually filter by accountsNumbers
    if (customPuppeteerLaunchOptions.filterAccounts) {
        accounts = accounts.filter(account => acctNums.includes(account.accountNumber));
        debug(`[${loginDetails.online_access_username}]: filtered accounts`, JSON.stringify(accounts));
    }

    return accounts;
}

const closeModalIfVisible = async (page) => {
  const selector = '.close-modal';
  const clickedCount = await page.evaluate((sel) => {
    const buttons = document.querySelectorAll(sel);
    if (buttons.length === 0) {
      console.log('No .close-modal elements found on the page.');
      return 0;
    }

    let clicked = 0;

    buttons.forEach((el) => {
      // Skip if element is not in the DOM anymore (stale reference safety)
      if (!document.body.contains(el)) return;

      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();

      const isTrulyVisible =
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        style.opacity !== '0' &&
        rect.width > 0 &&
        rect.height > 0 &&
        rect.top < window.innerHeight &&
        rect.bottom > 0;

      if (isTrulyVisible) {
        el.click();
        clicked += 1;
        console.log(`Clicked visible .close-modal (index ${Array.from(buttons).indexOf(el)})`);
      }
    });

    

    return clicked;
  }, selector);

  if (clickedCount > 0) {
    console.log(`Successfully clicked ${clickedCount} visible .close-modal button(s).`);

    // wait a short time for modals to animate/close
    await sleep(randInt(400, 800));

    // Additional robust wait: ensure no visible .close-modal remains (optional)
    const stillVisible = await page.evaluate((sel) => {
      return Array.from(document.querySelectorAll(sel)).some((el) => {
        if (!document.body.contains(el)) return false;
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return (
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          style.opacity !== '0' &&
          rect.width > 0 &&
          rect.height > 0
        );
      });
    }, selector);

    if (stillVisible) {
      console.log('Warning: Some .close-modal buttons are still visible after clicking.');
    }
  } else {
    console.log('No visible .close-modal buttons were found and clicked.');
  }

  return clickedCount;
};

async function scrapeAccount(page, account) {

    debug(`[${account.accountNumber}]: start Scrape account`);
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
    await randomSleepDuration(debug, 4, 8)

    // opening the account page
    debug(`[${account.accountNumber}]: opening account page`);
    await page.goto(account.accountHref, { waitUntil: 'networkidle2' });
    await page.waitForSelector(dashboardSelectors.accountSummary);

    // simulate a user reading the account page before acting
    await humanScroll(page, { scrolls: randInt(1, 3), minPx: 60, maxPx: 250 });
    await randomSleepDuration(debug, 2, 5);

    const billLink = await page.evaluate((billLinkSelector) => {
        return document.querySelector(billLinkSelector)?.href;
    }, dashboardSelectors.viewBillSelector);

    if (!billLink) {
        debug(`[${account.accountNumber}]: no bill found`);
        return;
    }

    debug("billLink", billLink);
    const billDetails = extractBillDetailsFromLink(billLink, account.accountNumber);

    // bill information
    const billDate = billDetails.BillDate?.replace(/(\d{2})\/(\d{2})\/(\d{4})/, "$3$1$2");
    const billId = billDetails.BillId;
    const accountNumber = account.accountNumber;
    const targetFileName = `${vendor}_${accountNumber}_${billDate || 'InvoiceDateNotFound'}${billId ? '_' + billId : ''}.pdf`;
    debug(`[${account.accountNumber}]: billDate: ${billDate}, billId: ${billId}, accountNumber: ${accountNumber}, targetFileName: ${targetFileName}`);

    // move mouse toward the bill link area before downloading (mimics intent)
    try { await humanMouseMove(page, dashboardSelectors.viewBillSelector); } catch (_) {}
    await randomSleepDuration(debug, 8, 18)
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
    debug(`[${account.accountNumber}]: downloading the bill`);

    await closeModalIfVisible(page);

    // Use programmatic anchor download so Chrome is forced to save the file
    // rather than opening it in the built-in PDF viewer (which happens with a plain click in headful mode)
    debug(`[${account.accountNumber}]: triggering download via anchor injection`);
    await browserHelper.downloadAccountPDFBill(billLink, dashboardSelectors.downloadedFileName, targetFileName);
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
    debug(`[${account.accountNumber}]: end Scrape account`);
}

extractBillDetailsFromLink = (billLink, accountNumber) => {
    debug(`[${accountNumber}]: extractBillDetailsFromLink`, billLink);
    let billDetails = billLink.replace("/ViewBill?", "&").split('&').reduce((acc, param) => {
        const [key, value] = param.split('=');
        acc[key] = value;
        return acc;
    }, {});
    debug(`[${accountNumber}]: billDetails`, JSON.stringify(billDetails));
    return billDetails;
}

main()
