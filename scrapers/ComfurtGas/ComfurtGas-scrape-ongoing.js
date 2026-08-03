require("dotenv").config();
const debug = require('debug')('ep-scraper:comfurtgas');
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

// utility_company_id = 1748
const UTILITY_COMPANY_ID = 1748;

// ─── Verified via Chrome inspection on 2026-04-08 ────────────────────────────
//
// Site: WebHub (RCCBI) — Angular Material SPA
//       https://webhub.rccbi.com/v2/?logical=comgasd1
//
// This vendor does NOT provide downloadable PDF bills.
// Instead we screenshot pages and combine them into a PDF:
//   Page 1 — Header card (account name, address, email, balance)
//   Page 2 — Most recent transaction row from the History section
//
// Login flow:
//   URL: https://webhub.rccbi.com/v2/?logical=comgasd1
//   1. Fill "Customer Id" input
//   2. Fill "Password" input
//   3. Click "SIGN IN" button
//   4. Lands on /v2/home
//
// Per-account flow:
//   1. Click "Transactions" in left sidebar (or navigate to /v2/transactions)
//   2. Wait for page to load (Angular SPA — needs networkidle + extra settle)
//   3. Screenshot the header region (toolbar + breadcrumb + header card)  → page 1
//   4. Find the most recent "Bulk-Commerical Non-Tax" row in History
//   5. Click it to open the "History Detail" modal dialog
//   6. Screenshot the datatable inside the modal (with column headers)    → page 2
//   7. Close the modal, read date from that row for the filename
//   8. Combine both screenshots into a multi-page PDF
//   9. Logout and repeat for next account

const LOGIN_URL = "https://webhub.rccbi.com/v2/?logical=comgasd1";
const TRANSACTIONS_URL = "https://webhub.rccbi.com/v2/transactions";

// ─── Selectors ──────────────────────────────────────────────────────────────

const SELECTORS = {
    // Login page (Angular Material + reactive forms)
    customerIdInput:    'input[formcontrolname="customerId"]',
    passwordInput:      'input[formcontrolname="password"]',
    signInButton:       'button[type="submit"]',

    // Sidebar navigation
    transactionsLink:   'a[href="/v2/transactions"]',

    // Transactions page — header area
    toolbar:            'mat-toolbar.top-toolbar',
    breadcrumb:         'app-breadcrumb',
    summaryHeader:      'app-summary-header',
    headerCard:         'mat-card.header-card',

    // Transactions page — history rows
    historyTitle:       'mat-card.user-content',
    transactionCard:    'app-transactions-card',
    transactionMatCard: 'app-transactions-card mat-card',
    dateSpan:           'span.absolute-position',

    // Transaction detail modal (opens when clicking a history row)
    dialogContainer:    'mat-dialog-container',
    dialogTable:        'mat-dialog-content mat-card',
    dialogCloseButton:  'app-dialog-header button.close-button-height',

    // Account name heading
    accountNameH3:      'app-summary-header h3',

    // Logout
    settingsButton:     'mat-toolbar button.mat-icon-button',
    logoutMenuItem:     'a.mat-menu-item[role="menuitem"]',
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
        const acctNum = String(account.acct_num);
        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${acctNum} =====`);

        try {
            await scrapeAccount(browserHelper.page, account, acctNum);
        } catch (err) {
            debug(`[${acctNum}] Fatal error:`, err);
            await savePuppeteerError({ online_access_username: account.online_access_username, acct_num: acctNum }, err);
        }

        debug(`END: ===== ${vendor} | ${acctNum} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeCurrentContext();
    await browserHelper.closeBrowser();
    process.exit();
}

// ─── In-page screenshot via html2canvas (locally installed) ─────────────────
const HTML2CANVAS_PATH = require.resolve('html2canvas/dist/html2canvas.min.js');

async function clipScreenshot(page, selector) {
    const needsInject = await page.evaluate(() => typeof html2canvas !== 'function');
    if (needsInject) {
        debug('Injecting html2canvas from local file...');
        await page.addScriptTag({ path: HTML2CANVAS_PATH });
        await page.waitForFunction(() => typeof html2canvas === 'function', { timeout: 15000 });
        debug('html2canvas ready');
    }

    const base64 = await page.evaluate(async (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        el.scrollIntoView({ block: 'start', behavior: 'instant' });
        await new Promise(r => setTimeout(r, 300));
        try {
            const canvas = await html2canvas(el, {
                scale: 2,
                useCORS: true,
                logging: false,
                backgroundColor: '#ffffff',
                windowWidth:  document.documentElement.scrollWidth,
                windowHeight: document.documentElement.scrollHeight,
            });
            return canvas.toDataURL('image/jpeg', 1.0).split(',')[1];
        } catch (e) {
            console.error('html2canvas error:', e);
            return null;
        }
    }, selector);

    return base64;
}

// ─── Capture header region via Puppeteer clip screenshot ────────────────────
// Uses Puppeteer's native screenshot with clip to capture the toolbar,
// breadcrumb, and header card together as one image.
async function captureHeaderRegion(page) {
    // Scroll to top first
    await page.evaluate(() => window.scrollTo(0, 0));
    await sleep(500);

    // Get the bounding rect of the summary header (contains header cards)
    const region = await page.evaluate((selectors) => {
        const toolbar = document.querySelector(selectors.toolbar);
        const summaryHeader = document.querySelector(selectors.summaryHeader);
        if (!toolbar || !summaryHeader) return null;

        const toolbarRect = toolbar.getBoundingClientRect();
        const summaryRect = summaryHeader.getBoundingClientRect();

        return {
            x: 0,
            y: toolbarRect.top,
            width: Math.max(toolbarRect.width, summaryRect.width),
            height: summaryRect.bottom - toolbarRect.top,
        };
    }, SELECTORS);

    if (!region) return null;

    // Use page.screenshot with clip and return base64 JPEG
    const buffer = await page.screenshot({
        type: 'jpeg',
        quality: 100,
        clip: {
            x: region.x,
            y: region.y,
            width: region.width,
            height: region.height,
        },
    });

    return buffer.toString('base64');
}

// ─── Scrape a single account ─────────────────────────────────────────────────
async function scrapeAccount(page, loginAccount, acctNum) {
    const username = loginAccount.online_access_username;
    const password = loginAccount.online_access_password;

    // ── 1. Navigate to login page ────────────────────────────────────────────
    debug(`[${acctNum}] Navigating to login page...`);
    await page.goto(LOGIN_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector(SELECTORS.customerIdInput, { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    // ── 2. Fill login form and submit ────────────────────────────────────────
    debug(`[${acctNum}] Filling login form for ${username}...`);

    // Clear and type Customer Id (triple-click to select all, then type to replace)
    await page.click(SELECTORS.customerIdInput, { clickCount: 3 });
    await page.type(SELECTORS.customerIdInput, username, { delay: 80 });
    await randomSleepDuration(debug, 0.5, 1);

    // Clear and type Password
    await page.click(SELECTORS.passwordInput, { clickCount: 3 });
    await page.type(SELECTORS.passwordInput, password, { delay: 80 });
    await randomSleepDuration(debug, 0.5, 1);

    // Click SIGN IN — Angular SPA may or may not trigger a full navigation
    debug(`[${acctNum}] Clicking SIGN IN...`);
    await page.evaluate((sel) => document.querySelector(sel)?.click(), SELECTORS.signInButton);
    // Wait for the home page to load (Angular SPA route change)
    await page.waitForFunction(
        () => window.location.pathname.includes('/home') || document.querySelector('app-summary-header'),
        { timeout: 60000 }
    );
    await randomSleepDuration(debug, 2, 3);

    // ── 3. Navigate to Transactions page ─────────────────────────────────────
    debug(`[${acctNum}] Clicking Transactions link...`);
    await page.waitForSelector(SELECTORS.transactionsLink, { visible: true, timeout: 30000 });
    await page.evaluate((sel) => document.querySelector(sel)?.click(), SELECTORS.transactionsLink);
    // Wait for SPA route change to /transactions
    await page.waitForFunction(
        () => window.location.pathname.includes('/transactions'),
        { timeout: 60000 }
    );

    // Wait for Angular SPA to fully render the transactions page
    debug(`[${acctNum}] Waiting for Transactions page to render...`);
    await page.waitForSelector(SELECTORS.headerCard, { visible: true, timeout: 30000 });
    await page.waitForSelector(SELECTORS.transactionCard, { visible: true, timeout: 30000 });
    await sleep(3000); // extra settle time for Angular rendering

    // ── 4. Find and click the most recent "Bulk-Commerical Non-Tax" row ────
    // Note: app-transactions-card is a single wrapper; individual rows are
    // mat-card elements inside it (selector: transactionMatCard).
    debug(`[${acctNum}] Looking for most recent Bulk-Commerical Non-Tax row...`);
    const bulkRowIndex = await page.evaluate((selectors) => {
        const cards = document.querySelectorAll(selectors.transactionMatCard);
        for (let i = 0; i < cards.length; i++) {
            const text = cards[i].textContent;
            if (text.includes('Bulk-Commerical Non-Tax') || text.includes('Bulk-Commercial Non-Tax')) {
                return i;
            }
        }
        return -1;
    }, SELECTORS);

    if (bulkRowIndex === -1) {
        debug(`[${acctNum}] No Bulk-Commerical Non-Tax row found — skipping`);
        return;
    }

    // Extract the date from that specific row before clicking
    const rowDate = await page.evaluate((selectors, idx) => {
        const card = document.querySelectorAll(selectors.transactionMatCard)[idx];
        if (!card) return null;
        const dateSpan = card.querySelector(selectors.dateSpan);
        return dateSpan?.textContent?.trim() || null;
    }, SELECTORS, bulkRowIndex);

    if (!rowDate) {
        debug(`[${acctNum}] Could not extract date from Bulk-Commerical row — skipping`);
        return;
    }
    debug(`[${acctNum}] Most recent Bulk-Commerical Non-Tax date: ${rowDate}`);

    // ── 5. Screenshot the header card area (Page 1) ──────────────────────────
    debug(`[${acctNum}] Taking header region screenshot (Page 1)...`);
    const headerScreenshot = await captureHeaderRegion(page);
    if (!headerScreenshot) {
        throw new Error(`[${acctNum}] Header region screenshot failed`);
    }
    debug(`[${acctNum}] Header screenshot captured`);

    // ── 6. Click the Bulk-Commerical Non-Tax row to open detail modal ────────
    // Must click the mat-grid-list.cursor-pointer inside the mat-card (not the
    // mat-card itself) to trigger the Angular dialog.
    debug(`[${acctNum}] Clicking Bulk-Commerical Non-Tax row (index ${bulkRowIndex})...`);
    await page.evaluate((selectors, idx) => {
        const card = document.querySelectorAll(selectors.transactionMatCard)[idx];
        const grid = card?.querySelector('mat-grid-list.cursor-pointer');
        if (grid) grid.click();
    }, SELECTORS, bulkRowIndex);

    // Wait for the modal to appear
    await page.waitForSelector(SELECTORS.dialogContainer, { visible: true, timeout: 15000 });
    await sleep(1000); // let modal animation finish

    // ── 7. Screenshot the datatable inside the modal (Page 2) ────────────────
    debug(`[${acctNum}] Taking modal datatable screenshot (Page 2)...`);
    const tableScreenshot = await clipScreenshot(page, SELECTORS.dialogTable);
    if (!tableScreenshot) {
        throw new Error(`[${acctNum}] Modal datatable screenshot failed`);
    }
    debug(`[${acctNum}] Modal datatable screenshot captured`);

    // Close the modal
    await page.evaluate((sel) => document.querySelector(sel)?.click(), SELECTORS.dialogCloseButton);
    await sleep(500);

    // ── 8. Build the PDF ─────────────────────────────────────────────────────
    const pages = [headerScreenshot, tableScreenshot];
    const formattedDate = formatDate(rowDate);
    const fileName = `${vendor}_${acctNum}_${formattedDate}.pdf`;
    await buildPdfFromScreenshots(pages, fileName);
    debug(`[${acctNum}] Saved: ${fileName} (${pages.length} pages)`);

    // ── 9. Logout for next account ───────────────────────────────────────────
    debug(`[${acctNum}] Logging out...`);
    await logout(page);
}

// ─── Logout ──────────────────────────────────────────────────────────────────
async function logout(page) {
    try {
        // Click the settings gear icon in the top toolbar to open dropdown menu
        await page.waitForSelector(SELECTORS.settingsButton, { visible: true, timeout: 10000 });
        await page.evaluate((sel) => document.querySelector(sel)?.click(), SELECTORS.settingsButton);
        await sleep(1000);

        // Click the "Log out" menu item
        await page.waitForSelector(SELECTORS.logoutMenuItem, { visible: true, timeout: 10000 });
        // Find the specific "Log out" menu item (there may be others like "My Account")
        await page.evaluate((sel) => {
            const items = document.querySelectorAll(sel);
            for (const item of items) {
                if (item.textContent.toLowerCase().includes('log out')) {
                    item.click();
                    return;
                }
            }
        }, SELECTORS.logoutMenuItem);

        await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
        await randomSleepDuration(debug, 1, 2);
    } catch (err) {
        debug('Logout via menu failed, navigating to login page directly:', err.message);
        await page.goto(LOGIN_URL, { waitUntil: 'networkidle2', timeout: 30000 });
        await randomSleepDuration(debug, 1, 2);
    }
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

// ─── Format date from MM/DD/YY to YYYYMMDD ─────────────────────────────────
function formatDate(dateStr) {
    const match = dateStr.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
    if (!match) return dateStr.replace(/\//g, '');
    let [, month, day, year] = match;
    // Handle 2-digit year (YY → 20YY)
    if (year.length === 2) {
        year = `20${year}`;
    }
    return `${year}${month.padStart(2, '0')}${day.padStart(2, '0')}`;
}

main();
