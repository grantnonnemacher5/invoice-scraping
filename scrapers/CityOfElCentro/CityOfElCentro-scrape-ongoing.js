require("dotenv").config();
const debug = require('debug')('ep-scraper:cityofelcentro');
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

// utility_company_id = 1641
const UTILITY_COMPANY_ID = 1641;

// ─── Verified via Chrome inspection on 2026-04-03 ────────────────────────────
//
// Site: Tyler Technologies Munis Self-Service (ASP.NET WebForms)
//       https://cityofelcentroca.munisselfservice.com
//
// This vendor does NOT provide downloadable PDF bills.
// Instead we screenshot pages and combine them into a PDF:
//   Page 1 — "Search Results" table (account number, customer name, address)
//   Page 2 — "Bill Details" page  (bill date, charges, total due)
//   Page 3 — "Consumption History" table (optional — only if "View Consumption"
//            link exists on the Account Summary page for this account)
//
// Login flow (no real auth — it's a search form):
//   URL: https://cityofelcentroca.munisselfservice.com/css/citizens/UtilityBilling/Default.aspx
//   1. Fill "Account Number" input  (id contains AccountNumberTextBox)
//   2. Fill "Customer ID" input     (id contains CustomerIdTextBox)
//   3. Click "Search" button        (id contains Button1, value="Search")
//   4. Lands on Browse.aspx → "Search Results" table
//
// Per-account flow:
//   1. Screenshot the Search Results table (AccountsGridView)      → page 1
//   2. Click "Manage Bills" link (id contains BillsLink)
//   3. Lands on ViewPayBills.aspx → "Manage Bills" with Outstanding Bills grid
//   4. Read Bill Date from the first outstanding bill row
//   5. Click "Bill Details" link (id contains OutstandingDetailsButton)
//   6. Lands on BillDetails.aspx → "Bill Detail" with charges table
//   7. Screenshot the Bill Detail panel (BillDetailPanel)          → page 2
//   8. Combine both screenshots into a multi-page PDF
//
// History mode (optional, via CLI args):
//   Pass account numbers as CLI args:
//     node CityOfElCentro-scrape-ongoing.js 156025500
//   When an account is in process.argv:
//   1. On ViewPayBills.aspx, navigate to ?showpast=true
//   2. Collect all Past Bills rows from PastBillsGrid
//   3. For each past bill, click its "Bill Details" link → screenshot → PDF
//   4. Reuse the same Search Results screenshot (page 1) across all bills

const BASE_URL = "https://cityofelcentroca.munisselfservice.com/css/citizens/UtilityBilling";
const LOGIN_URL = `${BASE_URL}/Default.aspx`;

// ─── Selectors (ASP.NET WebForms — long but stable IDs) ─────────────────────

const SELECTORS = {
    // Login / Search page
    accountNumberInput: 'input[id*="AccountNumberTextBox"]',
    customerIdInput:    'input[id*="CustomerIdTextBox"]',
    searchButton:       'input[id*="Button1"][value="Search"]',

    // Search Results page (Browse.aspx)
    accountsGrid:       'table[id*="AccountsGridView"]',
    manageBillsLink:    'a[id*="BillsLink"]',

    // Manage Bills page (ViewPayBills.aspx)
    outstandingGrid:    'table[id*="OutstandingBillsGrid"]',
    billDetailsLink:    'a[id*="OutstandingDetailsButton"]',
    showPastBillsLink:  'a[href*="showpast=true"]',
    pastBillsGrid:      'table[id*="PastBillsGrid"]',
    pastBillDetailsLink:'a[id*="BillDetailsButton"]',

    // Bill Details page (BillDetails.aspx)
    billDetailPanel:    'div[id*="BillDetailPanel"]',
    billDateLabel:      'span[id*="BillDateLabel"]',
    billNumberLabel:    'span[id*="BillNumberLabel"]',
    manageBillsNav:     'a[href="ViewPayBills.aspx"]',

    // Account Summary page (AccountDetails.aspx)
    accountSummaryLink: 'a[href="AccountDetails.aspx"]',
    accountSummaryNav:  'a[href="/css/citizens/UtilityBilling/AccountDetails.aspx"]',
    viewConsumptionLink:'a[id*="ConsumptionLink"]',
    servicesGrid:       'table[id*="ServicesGrid"]',

    // Consumption History page (Consumption.aspx)
    consumptionGrid:    'table[id*="ConsumptionGrid"]',

    // Session keep-alive
    sessionYesButton:   'button',
};

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// CLI args: accounts to fetch full history for
const historyAccounts = process.argv.slice(2).filter(a => /^\d+$/.test(a));
if (historyAccounts.length) {
    debug(`History mode enabled for accounts: ${historyAccounts.join(', ')}`);
}

// ─── Main ─────────────────────────────────────────────────────────────────────
// For this vendor the "username" IS the account number and "password" IS the
// customer ID.  Each account is its own search — there is no shared login.
// We open one browser context, set the viewport once, and loop through each
// account by submitting the search form fresh each time.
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
// Bypasses Puppeteer's CDP Page.captureScreenshot entirely — no compositor
// flush, no white flash.  html2canvas renders the DOM element to an offscreen
// <canvas> purely in JS, then we export as JPEG base64.
//
// html2canvas is injected via addScriptTag({ path }) which reads the file from
// disk and injects the source inline — this bypasses the site's CSP that
// blocks CDN URLs.
//
// Install:  npm install html2canvas   (from the invoice-scraping directory)
const HTML2CANVAS_PATH = require.resolve('html2canvas/dist/html2canvas.min.js');

async function clipScreenshot(page, selector) {
    // Inject html2canvas if not already present (re-inject after every navigation)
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

// ─── Capture Consumption History (page 3) if available ──────────────────────
// Navigates: current page → Account Summary → View Consumption → screenshot
// Returns base64 JPEG or null if no consumption data exists.
async function captureConsumptionHistory(page, acctNum) {
    try {
        // Navigate to Account Summary (AccountDetails.aspx)
        debug(`[${acctNum}] Navigating to Account Summary...`);
        await page.goto(`${BASE_URL}/AccountDetails.aspx`, {
            waitUntil: 'networkidle2',
            timeout: 60000,
        });
        await randomSleepDuration(debug, 1, 2);

        // Check if "View Consumption" link exists
        const hasConsumption = await page.evaluate(
            (sel) => !!document.querySelector(sel),
            SELECTORS.viewConsumptionLink
        );

        if (!hasConsumption) {
            debug(`[${acctNum}] No "View Consumption" link — skipping page 3`);
            return null;
        }

        // Click "View Consumption" (ASP.NET postback)
        debug(`[${acctNum}] Clicking View Consumption...`);
        await Promise.all([
            page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
            page.evaluate((sel) => document.querySelector(sel)?.click(), SELECTORS.viewConsumptionLink),
        ]);
        await page.waitForSelector(SELECTORS.consumptionGrid, { timeout: 30000 });
        await sleep(3000); // let page fully render

        // Screenshot just the consumption table (not the graph)
        debug(`[${acctNum}] Taking Consumption History screenshot...`);
        const screenshot = await clipScreenshot(page, SELECTORS.consumptionGrid);
        if (screenshot) {
            debug(`[${acctNum}] Consumption History screenshot captured`);
        } else {
            debug(`[${acctNum}] Consumption History table not found`);
        }
        return screenshot;
    } catch (err) {
        debug(`[${acctNum}] Consumption History capture failed: ${err.message}`);
        return null;
    }
}

// ─── Scrape a single account ─────────────────────────────────────────────────
async function scrapeAccount(page, loginAccount, acctNum) {
    const username = loginAccount.online_access_username;
    const password = loginAccount.online_access_password;

    debug(`[${acctNum}] Navigating to search page...`);
    await page.goto(LOGIN_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector(SELECTORS.accountNumberInput, { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    // ── 1. Fill search form and submit ───────────────────────────────────────
    debug(`[${acctNum}] Filling search form...`);
    await page.type(SELECTORS.accountNumberInput, username, { delay: 80 });
    await randomSleepDuration(debug, 0.5, 1);
    await page.type(SELECTORS.customerIdInput, password, { delay: 80 });
    await randomSleepDuration(debug, 0.5, 1);

    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
        page.evaluate((sel) => document.querySelector(sel)?.click(), SELECTORS.searchButton),
    ]);

    // ── 2. Screenshot the Search Results table (page 1) ──────────────────────
    debug(`[${acctNum}] On Search Results page, waiting for paint...`);
    await page.waitForSelector(SELECTORS.accountsGrid, { timeout: 30000 });
    await sleep(3000); // let ASP.NET page fully render + CSS paint

    debug(`[${acctNum}] Taking Search Results screenshot...`);
    const searchResultsScreenshot = await clipScreenshot(page, SELECTORS.accountsGrid);
    if (!searchResultsScreenshot) {
        throw new Error(`[${acctNum}] Search Results table not found or empty`);
    }
    debug(`[${acctNum}] Search Results screenshot captured`);

    // ── 3. Click "Manage Bills" ──────────────────────────────────────────────
    debug(`[${acctNum}] Clicking Manage Bills...`);
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
        page.evaluate((sel) => document.querySelector(sel)?.click(), SELECTORS.manageBillsLink),
    ]);
    await page.waitForSelector(SELECTORS.outstandingGrid, { timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    // Check if this account needs full history
    const needsHistory = historyAccounts.includes(acctNum);

    if (needsHistory) {
        debug(`[${acctNum}] History mode — fetching all bills...`);
        await scrapeHistory(page, acctNum, searchResultsScreenshot);
    } else {
        // ── 4. Get the LAST bill from the outstanding bills grid ─────────────
        // Bills are listed in ascending order, so the most recent bill is the
        // last row.  Walk from the bottom up and grab the date AND the matching
        // details link from the same row so the screenshot stays in sync.
        const lastBill = await page.evaluate((sel) => {
            const grid = document.querySelector(sel);
            if (!grid) return null;
            const rows = grid.querySelectorAll('tr');
            // Last data row first (skip header at index 0)
            for (let i = rows.length - 1; i >= 1; i--) {
                const cells = rows[i].querySelectorAll('td');
                const detailLink = rows[i].querySelector('a[id*="OutstandingDetailsButton"]');
                // Bill Date is the 3rd column (index 2) in Outstanding Bills
                if (cells.length >= 3 && detailLink) {
                    const dateText = cells[2]?.textContent?.trim();
                    if (dateText && dateText.match(/\d+\/\d+\/\d+/)) {
                        return { billDate: dateText, detailLinkId: detailLink.id };
                    }
                }
            }
            return null;
        }, SELECTORS.outstandingGrid);

        if (!lastBill) {
            debug(`[${acctNum}] No bill date found in outstanding bills — skipping`);
            return;
        }
        const billDate = lastBill.billDate;
        debug(`[${acctNum}] Bill date (most recent): ${billDate}`);

        // ── 5. Click "Bill Details" on the most recent outstanding bill ──────
        debug(`[${acctNum}] Clicking Bill Details...`);
        await Promise.all([
            page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
            page.evaluate((id) => document.getElementById(id)?.click(), lastBill.detailLinkId),
        ]);
        await page.waitForSelector(SELECTORS.billDetailPanel, { timeout: 30000 });
        await sleep(3000); // let ASP.NET page fully render + CSS paint

        // ── 6. Screenshot the Bill Detail panel (page 2) ────────────────────
        debug(`[${acctNum}] Taking Bill Detail screenshot...`);
        const billDetailScreenshot = await clipScreenshot(page, SELECTORS.billDetailPanel);
        if (!billDetailScreenshot) {
            throw new Error(`[${acctNum}] Bill Detail panel not found or empty`);
        }
        debug(`[${acctNum}] Bill Detail screenshot captured`);

        // ── 7. Try to capture Consumption History (page 3, optional) ────────
        const consumptionScreenshot = await captureConsumptionHistory(page, acctNum);

        // ── 8. Build the PDF ─────────────────────────────────────────────────
        const pages = [searchResultsScreenshot, billDetailScreenshot];
        if (consumptionScreenshot) pages.push(consumptionScreenshot);

        const formattedDate = formatDate(billDate);
        const fileName = `${vendor}_${acctNum}_${formattedDate}.pdf`;
        await buildPdfFromScreenshots(page, pages, fileName);
        debug(`[${acctNum}] Saved: ${fileName} (${pages.length} pages)`);
    }
}

// ─── Scrape full bill history for one account ────────────────────────────────
// Strategy: first collect ALL bill detail screenshots by navigating through
// each bill, then build all PDFs at the end.  This avoids the problem of
// page.setContent() (used during PDF generation) destroying the ASP.NET
// session/ViewState mid-loop.
async function scrapeHistory(page, acctNum, searchResultsScreenshot) {
    // Navigate to show past bills
    debug(`[${acctNum}] Navigating to show past bills...`);
    await page.goto(`${BASE_URL}/viewpaybills.aspx?showpast=true`, {
        waitUntil: 'networkidle2',
        timeout: 60000,
    });
    await randomSleepDuration(debug, 2, 3);

    // Collect all bills: outstanding + past
    const allBills = await page.evaluate((outstandingSel, pastSel) => {
        const bills = [];

        // Outstanding bills
        const outGrid = document.querySelector(outstandingSel);
        if (outGrid) {
            const rows = outGrid.querySelectorAll('tr');
            for (let i = 1; i < rows.length; i++) {
                const cells = rows[i].querySelectorAll('td');
                const detailLink = rows[i].querySelector('a[id*="DetailsButton"]');
                if (cells.length >= 3 && detailLink) {
                    const billDate = cells[2]?.textContent?.trim();
                    if (billDate && billDate.match(/\d+\/\d+\/\d+/)) {
                        bills.push({
                            billDate,
                            detailLinkId: detailLink.id,
                            type: 'outstanding',
                        });
                    }
                }
            }
        }

        // Past bills
        const pastGrid = document.querySelector(pastSel);
        if (pastGrid) {
            const rows = pastGrid.querySelectorAll('tr');
            for (let i = 1; i < rows.length; i++) {
                const cells = rows[i].querySelectorAll('td');
                const detailLink = rows[i].querySelector('a[id*="DetailsButton"]');
                if (cells.length >= 2 && detailLink) {
                    const billDate = cells[1]?.textContent?.trim();
                    if (billDate && billDate.match(/\d+\/\d+\/\d+/)) {
                        bills.push({
                            billDate,
                            detailLinkId: detailLink.id,
                            type: 'past',
                        });
                    }
                }
            }
        }

        return bills;
    }, SELECTORS.outstandingGrid, SELECTORS.pastBillsGrid);

    debug(`[${acctNum}] Found ${allBills.length} total bills (outstanding + past)`);

    // ── Phase 1: Collect all bill detail screenshots ─────────────────────────
    const collectedBills = []; // { billDate, screenshot }

    for (let i = 0; i < allBills.length; i++) {
        const bill = allBills[i];
        debug(`[${acctNum}] Screenshotting bill ${i + 1}/${allBills.length}: ${bill.billDate} (${bill.type})`);

        try {
            // Click the Bill Details link for this bill
            await Promise.all([
                page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
                page.evaluate((id) => document.getElementById(id)?.click(), bill.detailLinkId),
            ]);
            await page.waitForSelector(SELECTORS.billDetailPanel, { timeout: 30000 });
            await sleep(3000); // let ASP.NET page fully render + CSS paint

            // Screenshot the Bill Detail panel
            const screenshot = await clipScreenshot(page, SELECTORS.billDetailPanel);
            if (!screenshot) {
                debug(`[${acctNum}] Bill Detail panel not found for bill ${bill.billDate} — skipping`);
            } else {
                collectedBills.push({ billDate: bill.billDate, screenshot });
                debug(`[${acctNum}] Screenshot captured for ${bill.billDate}`);
            }

            // Navigate back to Manage Bills with past bills shown
            await page.goto(`${BASE_URL}/viewpaybills.aspx?showpast=true`, {
                waitUntil: 'networkidle2',
                timeout: 60000,
            });
            await randomSleepDuration(debug, 1, 2);

        } catch (err) {
            debug(`[${acctNum}] Error on bill ${bill.billDate}:`, err.message);
            // Try to recover by going back to the bills list
            try {
                await page.goto(`${BASE_URL}/viewpaybills.aspx?showpast=true`, {
                    waitUntil: 'networkidle2',
                    timeout: 60000,
                });
                await randomSleepDuration(debug, 1, 2);
            } catch (_) { /* ignore recovery failure */ }
        }
        await randomSleepDuration(debug, 1, 2);
    }

    // ── Phase 1.5: Capture consumption history (shared across all bills) ───
    const consumptionScreenshot = await captureConsumptionHistory(page, acctNum);

    // ── Phase 2: Build PDFs from collected screenshots ───────────────────────
    debug(`[${acctNum}] Building ${collectedBills.length} PDFs...`);

    for (const bill of collectedBills) {
        try {
            const pages = [searchResultsScreenshot, bill.screenshot];
            if (consumptionScreenshot) pages.push(consumptionScreenshot);

            const formattedDate = formatDate(bill.billDate);
            const fileName = `${vendor}_${acctNum}_${formattedDate}.pdf`;
            await buildPdfFromScreenshots(page, pages, fileName);
            debug(`[${acctNum}] Saved: ${fileName} (${pages.length} pages)`);
        } catch (err) {
            debug(`[${acctNum}] PDF build error for ${bill.billDate}:`, err.message);
        }
    }
}

// ─── Build a multi-page PDF from base64 JPEG screenshot images ──────────────
// Embeds raw JPEG data directly into a PDF via DCTDecode, bypassing Chrome's
// print renderer entirely (which washes out colors in headed mode).
async function buildPdfFromScreenshots(page, screenshotsBase64, fileName) {
    const jpegBuffers = screenshotsBase64.map(b64 => Buffer.from(b64, 'base64'));
    const pdfBuffer = buildRawJpegPdf(jpegBuffers);
    const filePath = path.join(browserHelper.__downloadPath, fileName);
    await fs.writeFile(filePath, pdfBuffer);
    const stats = await fs.stat(filePath);
    debug(`PDF saved: ${fileName} (${stats.size} bytes)`);
}

// ─── Raw PDF builder: one JPEG image per page, no external dependencies ─────
function buildRawJpegPdf(jpegBuffers) {
    // Parse width/height from a JPEG buffer's SOFn marker
    function getJpegDimensions(buf) {
        let offset = 2; // skip SOI (0xFFD8)
        while (offset < buf.length - 1) {
            if (buf[offset] !== 0xFF) break;
            const marker = buf[offset + 1];
            if (marker === 0xD9) break; // EOI
            if (marker === 0x00 || (marker >= 0xD0 && marker <= 0xD7)) {
                offset += 2; continue; // RST or stuffed byte
            }
            const segLen = buf.readUInt16BE(offset + 2);
            // SOF0–SOF15 (excluding DHT=0xC4, JPG=0xC8, DAC=0xCC)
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

    const objects = [];   // each entry: string | Buffer
    const offsets = [];   // byte offset of each object

    // Helper: append a PDF object, return its 1-based object number
    function addObject(content) {
        objects.push(content);
        return objects.length; // 1-based
    }

    // Reserve object numbers up front so we can cross-reference
    // Layout:  1=Catalog  2=Pages  then per page: (Page, ImageXObject, ContentStream)
    const catalogObjNum = 1;
    const pagesObjNum   = 2;
    const firstPageObj  = 3;

    // Placeholder — we'll build these after we know object numbers
    addObject(null); // 1 = Catalog
    addObject(null); // 2 = Pages

    const pageObjNums = [];

    for (let i = 0; i < jpegBuffers.length; i++) {
        const jpeg = jpegBuffers[i];
        const dim = getJpegDimensions(jpeg);
        // Scale to ~8.5in width (612pt) keeping aspect ratio for readable PDF pages
        const pdfWidth  = 612;
        const pdfHeight = Math.round((dim.height / dim.width) * pdfWidth);
        const colorSpace = dim.components === 1 ? '/DeviceGray' : '/DeviceRGB';

        const pageObjNum    = addObject(null); // Page
        const imageObjNum   = addObject(null); // Image XObject
        const contentObjNum = addObject(null); // Content stream

        pageObjNums.push(pageObjNum);

        // Image XObject (raw JPEG via DCTDecode)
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

        // Content stream: draw the image scaled to fill the page
        const drawCmd = `q ${pdfWidth} 0 0 ${pdfHeight} 0 0 cm /Img Do Q`;
        objects[contentObjNum - 1] = [
            `${contentObjNum} 0 obj`,
            `<< /Length ${drawCmd.length} >>`,
            `stream`,
            drawCmd,
            `endstream`,
            `endobj`,
        ].join('\n') + '\n';

        // Page object
        objects[pageObjNum - 1] = [
            `${pageObjNum} 0 obj`,
            `<< /Type /Page /Parent ${pagesObjNum} 0 R`,
            `   /MediaBox [0 0 ${pdfWidth} ${pdfHeight}]`,
            `   /Contents ${contentObjNum} 0 R`,
            `   /Resources << /XObject << /Img ${imageObjNum} 0 R >> >> >>`,
            `endobj`,
        ].join('\n') + '\n';
    }

    // Now fill in Catalog and Pages
    const kidsStr = pageObjNums.map(n => `${n} 0 R`).join(' ');
    objects[catalogObjNum - 1] = `${catalogObjNum} 0 obj\n<< /Type /Catalog /Pages ${pagesObjNum} 0 R >>\nendobj\n`;
    objects[pagesObjNum - 1]   = `${pagesObjNum} 0 obj\n<< /Type /Pages /Kids [${kidsStr}] /Count ${jpegBuffers.length} >>\nendobj\n`;

    // Serialize
    const header = Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
    const chunks = [header];
    let pos = header.length;

    for (let i = 0; i < objects.length; i++) {
        offsets[i] = pos;
        const chunk = Buffer.isBuffer(objects[i]) ? objects[i] : Buffer.from(objects[i]);
        chunks.push(chunk);
        pos += chunk.length;
    }

    // Cross-reference table
    const xrefOffset = pos;
    const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
    for (let i = 0; i < objects.length; i++) {
        xrefLines.push(String(offsets[i]).padStart(10, '0') + ' 00000 n \n');
    }
    const xref = Buffer.from(xrefLines.join(''));
    chunks.push(xref);

    // Trailer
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