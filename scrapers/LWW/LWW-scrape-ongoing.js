require("dotenv").config();
const debug = require('debug')('ep-scraper:lww');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
    sleep,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id = 221
const UTILITY_COMPANY_ID = 221;

// ─── Verified via Chrome inspection on 2026-04-08 ────────────────────────────
//
// Site: Lincoln Water & Wastewater System (React SPA)
//       https://waterbill.lincoln.ne.gov
//
// This vendor does NOT provide downloadable PDF bills.
// Instead we screenshot pages and combine them into a PDF:
//   Page 1 — "Bill History" header + most-recent bill card (date, charges, total)
//   Page 2 — "Meter Readings" modal (serial ID, meter start/end, date read, diameter)
//
// Login flow (Azure AD B2C OAuth):
//   1. Navigate to https://waterbill.lincoln.ne.gov/quickpay
//   2. Click "Click Here" link at bottom (triggers B2C redirect)
//   3. On B2C login page: fill Email Address + Password, click "Sign in"
//   4. Redirects back to /statement-summary on success
//
// Per-account flow (accounts are tied to a login, selectable via dropdown):
//   1. Navigate to /bill-history
//   2. If multiple accounts under one login, select the target account from dropdown
//   3. Wait for bill cards to load
//   4. Screenshot: the <h3> "Bill History for {acctNum}" header + the first (most recent) bill card
//   5. Click "View Meter Readings" on the first card to open the modal
//   6. Screenshot: the modal content (header "Meter Readings for {date}" + table)
//   7. Close the modal
//   8. Combine both screenshots into a 2-page PDF
//
// Key selectors:
//   - Login page (B2C):
//       Email:    input[placeholder="Email Address"]
//       Password: input[placeholder="Password"]
//       Sign In:  button[type="submit"] (text "Sign in")
//   - Post-login (React SPA):
//       Nav:              .navbar a[href="/bill-history"]
//       Account dropdown: select.account-number-select
//       Bill History h3:  .page-content-bills > h3
//       Bill cards:       .bill-grids table.bill-grid
//       First card date:  .bill-grids table.bill-grid:first-child th (first <th>)
//       Meter Readings btn: .meter-read-btn (click to open modal)
//       Modal:            #meter-read-modal
//       Modal header:     .meter-reading-header
//       Modal table:      #meter-read-modal .meter-read-table
//       Modal close:      #close-modal
//       Log out:          (React-managed, visible in nav)

const BASE_URL = "https://waterbill.lincoln.ne.gov";
const QUICKPAY_URL = `${BASE_URL}/quickpay`;
const BILL_HISTORY_URL = `${BASE_URL}/bill-history`;

// B2C login page (we don't navigate here directly — the "Click Here" link redirects)
const B2C_HOST = "lnkutilitybilling.b2clogin.com";

const SELECTORS = {
    // Landing page (quickpay)
    clickHereLink: 'a[href*="Click Here"], a[href*="click"], a',

    // B2C Login
    emailInput:    'input[placeholder="Email Address"], input[id*="email"], input[type="email"]',
    passwordInput: 'input[placeholder="Password"], input[id*="password"], input[type="password"]',
    signInButton:  'button[type="submit"], #next',

    // Post-login nav
    billHistoryLink: 'a[href="/bill-history"]',
    logOutLink:      'a[href=""]',

    // Account selector
    accountDropdown: 'select.account-number-select',

    // Bill History page
    pageContent:     '.page-content-bills',
    billHistoryH3:   '.page-content-bills > h3',
    billGrids:       '.bill-grids',
    billCard:        '.bill-grids table.bill-grid',
    billCardFirst:   '.bill-grids table.bill-grid:first-child',
    meterReadBtn:    '.meter-read-btn',

    // Meter Readings modal
    meterModal:      '#meter-read-modal',
    meterModalForm:  '#meter-read-modal .modal-form',
    meterHeader:     '.meter-reading-header',
    meterTable:      '#meter-read-modal .meter-read-table',
    closeModal:      '#close-modal',
};

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
// Each unique login (username) may have multiple accounts accessible via dropdown.
// We log in once per username, then iterate the accounts under that login.
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID, 'all');

    debug(`${acctNums.length} account numbers to process:`, acctNums);

    await browserHelper.getPage();
    await browserHelper.page.setViewport({
        width: 1920,
        height: 1080,
        deviceScaleFactor: 2,
    });

    for (const account of uniqueAccounts) {
        const username = account.online_access_username;
        const password = account.online_access_password;
        const accountAcctNums = account.acct_nums || [account.acct_num];

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${username} =====`);

        try {
            await loginToSite(browserHelper.page, username, password);

            for (const acctNum of accountAcctNums) {
                debug(`\n  Processing account: ${acctNum}`);
                try {
                    await scrapeAccount(browserHelper.page, acctNum);
                } catch (err) {
                    debug(`[${acctNum}] Fatal error during scrape:`, err);
                    // await savePuppeteerError({ online_access_username: username, acct_num: acctNum }, err);
                }
                await randomSleepDuration(debug, 2, 4);
            }

            // Log out after processing all accounts for this login
            await logOut(browserHelper.page);

        } catch (err) {
            debug(`[${username}] Login/session error:`, err);
            // await savePuppeteerError({ online_access_username: username, acct_num: account.acct_num }, err);
        }

        debug(`END: ===== ${vendor} | ${username} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeCurrentContext();
    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Login ────────────────────────────────────────────────────────────────────
async function loginToSite(page, username, password) {
    debug(`[${username}] Navigating to quickpay landing page...`);
    await page.goto(QUICKPAY_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await sleep(2000);

    // Check if we're already logged in (e.g., previous session still active)
    if (page.url().startsWith(BASE_URL) && !page.url().includes('quickpay')) {
        debug(`[${username}] Already redirected to app — appears logged in. URL: ${page.url()}`);
        return;
    }

    // If on the quickpay page, check if already logged in by looking for nav
    const alreadyLoggedIn = await page.evaluate(() => {
        return !!document.querySelector('select.account-number-select') ||
               !!document.querySelector('a[href="/bill-history"]');
    });
    if (alreadyLoggedIn) {
        debug(`[${username}] Already logged in (nav elements found)`);
        return;
    }

    // Click "Click Here" span to trigger B2C login redirect
    // The element is: <span class="blue-text">Click Here</span> inside a <div>
    debug(`[${username}] Looking for "Click Here" element...`);
    const clickHereClicked = await page.evaluate(() => {
        // Primary target: the span.blue-text with "Click Here" text
        const blueText = document.querySelector('span.blue-text');
        if (blueText && blueText.textContent.toLowerCase().includes('click here')) {
            blueText.click();
            return true;
        }
        // Fallback: search all elements for "click here" text
        const allEls = [...document.querySelectorAll('span, a, div, button')];
        const clickHere = allEls.find(el =>
            el.textContent.trim().toLowerCase() === 'click here'
        );
        if (clickHere) {
            clickHere.click();
            return true;
        }
        return false;
    });

    if (!clickHereClicked) {
        // Maybe we're already on B2C login (session expired redirect)
        debug(`[${username}] "Click Here" not found — checking if already on B2C login...`);
        if (!page.url().includes(B2C_HOST)) {
            throw new Error(`Could not find "Click Here" link and not on B2C login page. URL: ${page.url()}`);
        }
    }

    // Wait for B2C login page to load
    debug(`[${username}] Waiting for B2C login page...`);
    await page.waitForFunction(
        (host) => window.location.host.includes(host) || document.querySelector('input[placeholder="Email Address"]'),
        { timeout: 30000 },
        B2C_HOST
    );
    await sleep(2000);

    // Fill email
    debug(`[${username}] Filling email...`);
    await page.waitForSelector(SELECTORS.emailInput, { visible: true, timeout: 30000 });
    await page.type(SELECTORS.emailInput, username, { delay: 80 });
    await randomSleepDuration(debug, 0.5, 1);

    // Fill password
    debug(`[${username}] Filling password...`);
    await page.waitForSelector(SELECTORS.passwordInput, { visible: true, timeout: 15000 });
    await page.type(SELECTORS.passwordInput, password, { delay: 80 });
    await randomSleepDuration(debug, 0.5, 1);

    // Click Sign In — B2C does multiple redirects, so we catch navigation errors
    debug(`[${username}] Clicking Sign In...`);
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {}),
        page.evaluate((sel) => document.querySelector(sel)?.click(), SELECTORS.signInButton),
    ]);

    // Wait for redirect back to the app (B2C may do several intermediate redirects)
    debug(`[${username}] Waiting for post-login redirect...`);
    await page.waitForFunction(
        (baseUrl) => window.location.href.startsWith(baseUrl),
        { timeout: 60000 },
        BASE_URL
    );
    await sleep(3000);

    debug(`[${username}] Login successful. URL: ${page.url()}`);
}

// ─── Log Out ──────────────────────────────────────────────────────────────────
async function logOut(page) {
    debug('Logging out...');
    try {
        const loggedOut = await page.evaluate(() => {
            // The "Log out" link in the navbar — find by text content
            const links = [...document.querySelectorAll('a, button, span')];
            const logoutLink = links.find(el =>
                el.textContent.trim().toLowerCase() === 'log out'
            );
            if (logoutLink) {
                logoutLink.click();
                return true;
            }
            return false;
        });

        if (loggedOut) {
            await sleep(3000);
            debug('Logged out successfully');
        } else {
            debug('Log out link not found — navigating to quickpay');
            await page.goto(QUICKPAY_URL, { waitUntil: 'networkidle2', timeout: 30000 });
        }
    } catch (err) {
        debug('Logout failed, navigating fresh:', err.message);
        await page.goto(QUICKPAY_URL, { waitUntil: 'networkidle2', timeout: 30000 });
    }
}

// ─── In-page screenshot via html2canvas ───────────────────────────────────────
const HTML2CANVAS_PATH = require.resolve('html2canvas/dist/html2canvas.min.js');

async function clipScreenshot(page, selector, options = {}) {
    const { padding = 30 } = options;

    // Inject html2canvas if not already present
    const needsInject = await page.evaluate(() => typeof html2canvas !== 'function');
    if (needsInject) {
        debug('Injecting html2canvas from local file...');
        await page.addScriptTag({ path: HTML2CANVAS_PATH });
        await page.waitForFunction(() => typeof html2canvas === 'function', { timeout: 15000 });
        debug('html2canvas ready');
    }

    const base64 = await page.evaluate(async (sel, pad) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        el.scrollIntoView({ block: 'start', behavior: 'instant' });
        await new Promise(r => setTimeout(r, 500));
        try {
            const canvas = await html2canvas(el, {
                scale: 2,
                useCORS: true,
                logging: false,
                backgroundColor: '#ffffff',
                windowWidth: document.documentElement.scrollWidth,
                windowHeight: document.documentElement.scrollHeight,
                x: el.getBoundingClientRect().left - pad,
                y: el.getBoundingClientRect().top - pad + window.scrollY,
                width: el.offsetWidth + (pad * 2),
                height: el.offsetHeight + (pad * 2),
            });
            return canvas.toDataURL('image/jpeg', 1.0).split(',')[1];
        } catch (e) {
            console.error('html2canvas error:', e);
            return null;
        }
    }, selector, padding);

    return base64;
}

// ─── Capture a composite screenshot of the header + first bill card ──────────
// We create a temporary wrapper div, clone the relevant nodes into it, render
// that wrapper via html2canvas, then remove it.  This gives us a clean image
// with the header and first card together, with nice whitespace margins.
async function captureHeaderAndFirstCard(page, acctNum) {
    debug(`[${acctNum}] Capturing Bill History header + first card...`);

    const base64 = await page.evaluate(async (acctNum) => {
        // Find the h3 header and the first bill card
        const header = document.querySelector('.page-content-bills > h3');
        const firstCard = document.querySelector('.bill-grids table.bill-grid:first-child');
        if (!header || !firstCard) return null;

        // Create a temporary container with white background and padding
        const wrapper = document.createElement('div');
        wrapper.id = '__ep_screenshot_wrapper';
        wrapper.style.cssText = `
            position: absolute;
            left: -9999px;
            top: 0;
            background: #ffffff;
            padding: 40px;
            min-width: 500px;
            max-width: 600px;
            font-family: inherit;
            z-index: 99999;
        `;

        // Clone and style the header
        const headerClone = header.cloneNode(true);
        headerClone.style.cssText = `
            font-size: 22px;
            font-weight: bold;
            color: #1a1a2e;
            margin: 0 0 24px 0;
            padding: 0;
        `;
        wrapper.appendChild(headerClone);

        // Clone and style the first card
        const cardClone = firstCard.cloneNode(true);
        cardClone.style.cssText = `
            border: 1px solid #ddd;
            border-radius: 6px;
            overflow: hidden;
            width: 100%;
            border-collapse: collapse;
        `;

        // Style the card cells for readability
        const tds = cardClone.querySelectorAll('td, th');
        tds.forEach(td => {
            td.style.padding = '8px 16px';
            td.style.fontSize = '14px';
        });

        // Style the "View Meter Readings" button inside the clone
        const meterBtn = cardClone.querySelector('.meter-read-btn');
        if (meterBtn) {
            meterBtn.style.cssText = `
                background-color: #0077b6;
                color: white;
                padding: 8px 20px;
                border-radius: 4px;
                display: inline-block;
                font-weight: bold;
                font-size: 14px;
                text-align: center;
                margin: 8px auto;
            `;
        }

        // Style header rows
        const headerRows = cardClone.querySelectorAll('.table-header');
        headerRows.forEach(row => {
            if (row.tagName === 'TR') {
                row.style.backgroundColor = '#f0f0f0';
            } else {
                row.style.backgroundColor = '#f0f0f0';
            }
        });

        // Bold text
        const bolds = cardClone.querySelectorAll('.bold-txt');
        bolds.forEach(b => { b.style.fontWeight = 'bold'; });

        wrapper.appendChild(cardClone);

        document.body.appendChild(wrapper);

        // Wait for layout
        await new Promise(r => setTimeout(r, 300));

        try {
            const canvas = await html2canvas(wrapper, {
                scale: 2,
                useCORS: true,
                logging: false,
                backgroundColor: '#ffffff',
                windowWidth: document.documentElement.scrollWidth,
                windowHeight: document.documentElement.scrollHeight,
            });
            return canvas.toDataURL('image/jpeg', 1.0).split(',')[1];
        } catch (e) {
            console.error('html2canvas error:', e);
            return null;
        } finally {
            wrapper.remove();
        }
    }, acctNum);

    if (base64) {
        debug(`[${acctNum}] Bill History screenshot captured`);
    } else {
        debug(`[${acctNum}] Bill History screenshot FAILED`);
    }
    return base64;
}

// ─── Capture the Meter Readings modal content ────────────────────────────────
async function captureMeterReadings(page, acctNum) {
    debug(`[${acctNum}] Opening Meter Readings modal...`);

    // Click the "View Meter Readings" button on the FIRST card
    const clicked = await page.evaluate(() => {
        const btns = document.querySelectorAll('.meter-read-btn');
        if (btns.length > 0) {
            btns[0].click();
            return true;
        }
        return false;
    });

    if (!clicked) {
        debug(`[${acctNum}] Could not find "View Meter Readings" button`);
        return null;
    }

    // Wait for modal to appear
    await sleep(1500);
    const modalVisible = await page.evaluate(() => {
        const modal = document.querySelector('#meter-read-modal');
        return modal && window.getComputedStyle(modal).display !== 'none';
    });

    if (!modalVisible) {
        debug(`[${acctNum}] Meter Readings modal did not open`);
        return null;
    }

    debug(`[${acctNum}] Meter Readings modal open — capturing screenshot...`);

    // Screenshot the modal form content (header + table) with a wrapper for nice whitespace
    const base64 = await page.evaluate(async () => {
        const modalForm = document.querySelector('#meter-read-modal .modal-form');
        if (!modalForm) return null;

        // Create a temporary wrapper
        const wrapper = document.createElement('div');
        wrapper.id = '__ep_meter_wrapper';
        wrapper.style.cssText = `
            position: absolute;
            left: -9999px;
            top: 0;
            background: #ffffff;
            padding: 40px;
            min-width: 500px;
            max-width: 600px;
            font-family: inherit;
            z-index: 99999;
        `;

        const formClone = modalForm.cloneNode(true);

        // Style the header
        const header = formClone.querySelector('.meter-reading-header');
        if (header) {
            header.style.cssText = `
                font-size: 22px;
                font-weight: bold;
                color: #1a1a2e;
                margin: 0 0 16px 0;
                padding: 0;
            `;
        }

        // Style the table
        const table = formClone.querySelector('table');
        if (table) {
            table.style.cssText = `
                width: 100%;
                border-collapse: collapse;
                border: 1px solid #ddd;
                border-radius: 6px;
                overflow: hidden;
            `;

            const tds = table.querySelectorAll('td');
            tds.forEach(td => {
                td.style.padding = '10px 16px';
                td.style.fontSize = '14px';
                td.style.borderBottom = '1px solid #eee';
            });

            // Style header row
            const headerRow = table.querySelector('.table-header');
            if (headerRow) {
                const headerTds = headerRow.querySelectorAll('td');
                headerTds.forEach(td => {
                    td.style.backgroundColor = '#f5f5f5';
                    td.style.fontWeight = 'bold';
                });
            }

            // Bold values
            const bolds = table.querySelectorAll('.bold-txt');
            bolds.forEach(b => { b.style.fontWeight = 'bold'; });
        }

        // Remove the <hr> for a cleaner look — or style it
        const hr = formClone.querySelector('hr');
        if (hr) {
            hr.style.cssText = 'border: none; border-top: 2px solid #ddd; margin: 12px 0 20px 0;';
        }

        wrapper.appendChild(formClone);
        document.body.appendChild(wrapper);

        await new Promise(r => setTimeout(r, 300));

        try {
            const canvas = await html2canvas(wrapper, {
                scale: 2,
                useCORS: true,
                logging: false,
                backgroundColor: '#ffffff',
                windowWidth: document.documentElement.scrollWidth,
                windowHeight: document.documentElement.scrollHeight,
            });
            return canvas.toDataURL('image/jpeg', 1.0).split(',')[1];
        } catch (e) {
            console.error('html2canvas error:', e);
            return null;
        } finally {
            wrapper.remove();
        }
    });

    if (base64) {
        debug(`[${acctNum}] Meter Readings screenshot captured`);
    } else {
        debug(`[${acctNum}] Meter Readings screenshot FAILED`);
    }

    // Close the modal
    debug(`[${acctNum}] Closing Meter Readings modal...`);
    await page.evaluate(() => {
        const closeBtn = document.querySelector('#close-modal');
        if (closeBtn) closeBtn.click();
    });
    await sleep(500);

    return base64;
}

// ─── Navigate to Bill History via nav link click ─────────────────────────────
// This is a React SPA — direct page.goto() causes the app to reload and
// redirect to /statement-summary, losing the intended route.  We must click
// the "Bill History" link in the navbar so React Router handles it client-side.
async function navigateToBillHistory(page) {
    const alreadyOnBillHistory = page.url().includes('/bill-history');
    const hasBillCards = await page.evaluate(() => !!document.querySelector('.bill-grids'));

    if (alreadyOnBillHistory && hasBillCards) {
        debug('Already on Bill History page with bill cards');
        return;
    }

    // Click the "Bill History" link in the navbar
    const clicked = await page.evaluate(() => {
        const links = [...document.querySelectorAll('a[href="/bill-history"]')];
        // Prefer the link in the main (big) nav, not the mobile nav
        const navLink = links.find(a => {
            const parent = a.closest('.big-nav') || a.closest('.navbar');
            return !!parent;
        }) || links[0];
        if (navLink) {
            navLink.click();
            return true;
        }
        return false;
    });

    if (!clicked) {
        throw new Error('Could not find "Bill History" nav link');
    }

    // Wait for the bill history page to render (React route change)
    await page.waitForFunction(
        () => window.location.pathname === '/bill-history' &&
              !!document.querySelector('.page-content-bills'),
        { timeout: 30000 }
    );
    await sleep(2000);
    debug('Navigated to Bill History via nav link');
}

// ─── Scrape a single account ─────────────────────────────────────────────────
async function scrapeAccount(page, acctNum) {
    debug(`[${acctNum}] Navigating to Bill History...`);
    // IMPORTANT: This is a React SPA — direct page.goto() to /bill-history
    // causes the app to reload and redirect to /statement-summary.
    // We must click the nav link instead so React Router handles the route.
    await navigateToBillHistory(page);
    await sleep(2000);

    // Select the correct account from the dropdown if needed
    const currentAccount = await page.evaluate(() => {
        const select = document.querySelector('select.account-number-select');
        return select?.value || null;
    });

    if (currentAccount !== acctNum) {
        debug(`[${acctNum}] Switching account from ${currentAccount} to ${acctNum}...`);
        const switched = await page.evaluate((acctNum) => {
            const select = document.querySelector('select.account-number-select');
            if (!select) return false;
            const option = [...select.options].find(o => o.value === acctNum);
            if (!option) return false;
            // Use native setter + React-compatible event dispatch
            const nativeSetter = Object.getOwnPropertyDescriptor(
                window.HTMLSelectElement.prototype, 'value'
            ).set;
            nativeSetter.call(select, acctNum);
            select.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        }, acctNum);

        if (!switched) {
            debug(`[${acctNum}] Account not found in dropdown — skipping`);
            return;
        }
        await sleep(3000); // React re-render
    }

    // Wait for bill cards to load
    debug(`[${acctNum}] Waiting for bill cards...`);
    try {
        await page.waitForSelector(SELECTORS.billCard, { visible: true, timeout: 30000 });
    } catch {
        debug(`[${acctNum}] No bill cards found after waiting — skipping`);
        return;
    }
    await sleep(2000); // Let React fully render

    // Inject html2canvas upfront
    const needsInject = await page.evaluate(() => typeof html2canvas !== 'function');
    if (needsInject) {
        debug(`[${acctNum}] Injecting html2canvas...`);
        await page.addScriptTag({ path: HTML2CANVAS_PATH });
        await page.waitForFunction(() => typeof html2canvas === 'function', { timeout: 15000 });
    }

    // Get the bill date from the first (most recent) card
    const billDate = await page.evaluate(() => {
        const firstCard = document.querySelector('.bill-grids table.bill-grid:first-child');
        if (!firstCard) return null;
        const th = firstCard.querySelector('th');
        return th?.textContent?.trim() || null;
    });

    if (!billDate) {
        debug(`[${acctNum}] Could not read bill date from first card — skipping`);
        return;
    }
    debug(`[${acctNum}] Most recent bill date: ${billDate}`);

    // ── Page 1: Bill History header + first card ────────────────────────────
    const page1Screenshot = await captureHeaderAndFirstCard(page, acctNum);
    if (!page1Screenshot) {
        throw new Error(`[${acctNum}] Failed to capture Bill History screenshot`);
    }

    // ── Page 2: Meter Readings modal ────────────────────────────────────────
    const page2Screenshot = await captureMeterReadings(page, acctNum);
    if (!page2Screenshot) {
        debug(`[${acctNum}] WARNING: No meter readings captured — building 1-page PDF`);
    }

    // ── Build the PDF ────────────────────────────────────────────────────────
    const pages = [page1Screenshot];
    if (page2Screenshot) pages.push(page2Screenshot);

    const formattedDate = formatDate(billDate);
    const fileName = `${vendor}_${acctNum}_${formattedDate}.pdf`;
    await buildPdfFromScreenshots(pages, fileName);
    debug(`[${acctNum}] Saved: ${fileName} (${pages.length} pages)`);
}

// ─── Build a multi-page PDF from base64 JPEG screenshot images ──────────────
async function buildPdfFromScreenshots(screenshotsBase64, fileName) {
    const jpegBuffers = screenshotsBase64.map(b64 => Buffer.from(b64, 'base64'));
    const pdfBuffer = buildRawJpegPdf(jpegBuffers);
    const filePath = path.join(browserHelper.__downloadPath, fileName);
    await fs.writeFile(filePath, pdfBuffer);
    const stats = await fs.stat(filePath);
    debug(`PDF saved: ${fileName} (${stats.size} bytes)`);
}

// ─── Raw PDF builder: one JPEG image per page, no external dependencies ─────
function buildRawJpegPdf(jpegBuffers) {
    function getJpegDimensions(buf) {
        let offset = 2;
        while (offset < buf.length - 1) {
            if (buf[offset] !== 0xFF) break;
            const marker = buf[offset + 1];
            if (marker === 0xD9) break;
            if (marker === 0x00 || (marker >= 0xD0 && marker <= 0xD7)) {
                offset += 2; continue;
            }
            const segLen = buf.readUInt16BE(offset + 2);
            if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
                return {
                    height: buf.readUInt16BE(offset + 5),
                    width:  buf.readUInt16BE(offset + 7),
                    components: buf[offset + 9],
                };
            }
            offset += 2 + segLen;
        }
        return { width: 1920, height: 1080, components: 3 };
    }

    const objects = [];
    const offsets = [];

    function addObject(content) {
        objects.push(content);
        return objects.length;
    }

    const catalogObjNum = 1;
    const pagesObjNum   = 2;

    addObject(null); // 1 = Catalog
    addObject(null); // 2 = Pages

    const pageObjNums = [];

    for (let i = 0; i < jpegBuffers.length; i++) {
        const jpeg = jpegBuffers[i];
        const dim = getJpegDimensions(jpeg);
        const pdfWidth  = 612;
        const pdfHeight = Math.round((dim.height / dim.width) * pdfWidth);
        const colorSpace = dim.components === 1 ? '/DeviceGray' : '/DeviceRGB';

        const pageObjNum    = addObject(null);
        const imageObjNum   = addObject(null);
        const contentObjNum = addObject(null);

        pageObjNums.push(pageObjNum);

        const imageDict = [
            `${imageObjNum} 0 obj`,
            `<< /Type /XObject /Subtype /Image /Width ${dim.width} /Height ${dim.height}`,
            `   /ColorSpace ${colorSpace} /BitsPerComponent 8`,
            `   /Filter /DCTDecode /Length ${jpeg.length} >>`,
            `stream\n`,
        ].join('\n');
        const imageEnd = Buffer.from('\nendstream\nendobj\n');
        objects[imageObjNum - 1] = Buffer.concat([
            Buffer.from(imageDict),
            jpeg,
            imageEnd,
        ]);

        const drawCmd = `q ${pdfWidth} 0 0 ${pdfHeight} 0 0 cm /Img Do Q`;
        objects[contentObjNum - 1] = [
            `${contentObjNum} 0 obj`,
            `<< /Length ${drawCmd.length} >>`,
            `stream`,
            drawCmd,
            `endstream`,
            `endobj`,
        ].join('\n') + '\n';

        objects[pageObjNum - 1] = [
            `${pageObjNum} 0 obj`,
            `<< /Type /Page /Parent ${pagesObjNum} 0 R`,
            `   /MediaBox [0 0 ${pdfWidth} ${pdfHeight}]`,
            `   /Contents ${contentObjNum} 0 R`,
            `   /Resources << /XObject << /Img ${imageObjNum} 0 R >> >> >>`,
            `endobj`,
        ].join('\n') + '\n';
    }

    const kidsStr = pageObjNums.map(n => `${n} 0 R`).join(' ');
    objects[catalogObjNum - 1] = `${catalogObjNum} 0 obj\n<< /Type /Catalog /Pages ${pagesObjNum} 0 R >>\nendobj\n`;
    objects[pagesObjNum - 1]   = `${pagesObjNum} 0 obj\n<< /Type /Pages /Kids [${kidsStr}] /Count ${jpegBuffers.length} >>\nendobj\n`;

    const header = Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
    const chunks = [header];
    let pos = header.length;

    for (let i = 0; i < objects.length; i++) {
        offsets[i] = pos;
        const chunk = Buffer.isBuffer(objects[i]) ? objects[i] : Buffer.from(objects[i]);
        chunks.push(chunk);
        pos += chunk.length;
    }

    const xrefOffset = pos;
    const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
    for (let i = 0; i < objects.length; i++) {
        xrefLines.push(String(offsets[i]).padStart(10, '0') + ' 00000 n \n');
    }
    const xref = Buffer.from(xrefLines.join(''));
    chunks.push(xref);

    const trailer = Buffer.from(
        `trailer\n<< /Size ${objects.length + 1} /Root ${catalogObjNum} 0 R >>\n` +
        `startxref\n${xrefOffset}\n%%EOF\n`
    );
    chunks.push(trailer);

    return Buffer.concat(chunks);
}

// ─── Format date from M/D/YYYY to YYYYMMDD ──────────────────────────────────
function formatDate(dateStr) {
    const match = dateStr.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (!match) return dateStr.replace(/\//g, '');
    const [, month, day, year] = match;
    return `${year}${month.padStart(2, '0')}${day.padStart(2, '0')}`;
}

main();