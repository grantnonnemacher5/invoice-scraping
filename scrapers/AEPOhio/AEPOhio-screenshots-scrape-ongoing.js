require("dotenv").config();
const debug = require('debug')('ep-scraper:aepohio-screenshots');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    ensureFolderExists,
    getAccounts,
    sleep,
} = require("../../helpers/scraperHelpers");

// Do NOT derive vendor from filename — it's hardcoded here so the download
// directory and file prefix are always "AEPOhio" regardless of the filename.
const vendor = "AEPOhio";

// ─── Verified via Chrome inspection on 2026-04-13 ────────────────────────────
//
// Site: ASP.NET WebForms SPA at www.aepohio.com
//
// This is a SPECIAL CASE flow for the subset of AEP Ohio accounts whose
// locating_instructions mentions "36-Month Usage History" — i.e. accounts
// where no downloadable PDF bill is available online.  Instead we build a
// PDF from two html2canvas screenshots of the Usage Analysis page:
//   Page 1 — Top header (client name, address, account-selector dropdown)
//   Page 2 — "36-Month Usage History" table header + top (most recent) row
//
// Login / account-selection flow is identical to the main AEPOhio scraper.
// Click "View usage analysis" on the account page to reach the Energy Usage
// report.  The bill date is derived from the "Read Date" of the most recent
// row of the 36-Month Usage History table.
//
// Getting accounts:
//   getAccounts(424, { LOCATING_INSTRUCTIONS_TEXT: "36-Month Usage" })
//     — selects only the five AEP Ohio accounts flagged for this flow.

const UTILITY_COMPANY_ID = 424; // AEP Ohio only

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __requiresStealth: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: 'https://www.aepohio.com/account/login/',
    usernameSelector: '#cphContentMain_ctl00_ctl00_TbUserID',
    passwordSelector: '#cphContentMain_ctl00_ctl00_TbPassword',
    loginButtonSelector: '#cphContentMain_ctl00_ctl00_BtnLogin',
    loginSuccessSelector: 'select[name*="DdlAccounts"]',
    badCredentialsSelector: '.field-validation-error',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const BASE_URL = 'https://www.aepohio.com';

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists("AEPOhio");

    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID, {
        LOCATING_INSTRUCTIONS_TEXT: "36-Month Usage",
    });

    debug(`Found ${uniqueAccounts.length} unique login(s) for screenshot flow`);

    for (const loginAccount of uniqueAccounts) {
        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        const acctNums = (loginAccount.acct_nums || []).map(n => String(n).trim());

        debug(`\n\n\n\n\nSTART: ===== ${vendor} (screenshots) | ${loginAccount.online_access_username} (${acctNums.length} accounts) =====`);

        if (!acctNums.length) {
            debug('No accounts to process for this login, skipping');
            continue;
        }

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1080,
                deviceScaleFactor: 2,
            });

            await browserHelper.logIn(loginDetails);
            debug(`Logged in as ${loginAccount.online_access_username}`);

            await dismissPaperlessModal(browserHelper.page);

            await scrapeLogin(browserHelper.page, loginAccount.online_access_username, acctNums);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ online_access_username: loginAccount.online_access_username }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} (screenshots) | ${loginAccount.online_access_username} =====\n`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Dismiss paperless billing modal ─────────────────────────────────────────

async function dismissPaperlessModal(page) {
    await randomSleepDuration(debug, 1, 2);
    const dismissed = await page.evaluate(() => {
        const links = Array.from(document.querySelectorAll('a'));
        const link = links.find(a => a.textContent.trim() === 'I Prefer Paper');
        if (link) { link.click(); return true; }
        return false;
    });
    if (dismissed) {
        debug('Dismissed paperless billing modal');
        await randomSleepDuration(debug, 1, 2);
    }
}

// ─── Process all accounts for one login ──────────────────────────────────────

async function scrapeLogin(page, username, acctNums) {
    for (const acctNum of acctNums) {
        debug(`[${username}] Processing account: ${acctNum}`);
        try {
            await captureForAccount(page, acctNum, username);
        } catch (err) {
            debug(`[${username}][${acctNum}] Error: ${err.message}`);
            await savePuppeteerError({ online_access_username: username, acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Capture screenshots + build PDF for a single account ────────────────────

async function captureForAccount(page, acctNum, username) {
    // Derive the 10-digit view code: strip dashes, drop last digit
    //   "076-570-583-1-4" → "07657058314" → "0765705831"
    const viewCode = acctNum.replace(/-/g, '').slice(0, -1);

    const manageAccountsUrl = `${BASE_URL}/account/settings/accounts/`;

    debug(`[${username}][${acctNum}] Loading Manage Accounts page...`);
    await page.goto(manageAccountsUrl, { waitUntil: 'networkidle2', timeout: 60000 });
    await randomSleepDuration(debug, 1, 2);
    await dismissPaperlessModal(page);

    debug(`[${username}][${acctNum}] Selecting account (viewCode: ${viewCode})...`);
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => null),
        page.evaluate((code) => {
            const link = document.querySelector(`a[href="/account/?view=${code}"]`);
            if (link) { link.click(); return true; }
            return false;
        }, viewCode),
    ]);

    if (!page.url().includes(`view=${viewCode}`)) {
        debug(`[${username}][${acctNum}] Account not found on Manage Accounts page — skipping`);
        return;
    }
    await randomSleepDuration(debug, 1, 2);
    await dismissPaperlessModal(page);

    // ── Scroll down and click the "View usage analysis" button ──────────────
    debug(`[${username}][${acctNum}] Looking for "Usage Analysis" button...`);
    const clickedUsage = await page.evaluate(() => {
        const candidates = Array.from(
            document.querySelectorAll('a, button, input[type="button"], input[type="submit"]')
        );
        const target = candidates.find(el => {
            const txt = (el.textContent || el.value || '').trim();
            return /usage analysis/i.test(txt);
        });
        if (!target) return false;
        target.scrollIntoView({ block: 'center', behavior: 'instant' });
        target.click();
        return true;
    });
    if (!clickedUsage) {
        debug(`[${username}][${acctNum}] "Usage Analysis" button not found — skipping`);
        return;
    }

    await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => null);
    await randomSleepDuration(debug, 2, 3);
    await dismissPaperlessModal(page);
    await sleep(2000);

    // ── Screenshot the top header (page 1) ──────────────────────────────────
    debug(`[${username}][${acctNum}] Taking header screenshot...`);
    await page.evaluate(() => window.scrollTo(0, 0));
    await sleep(500);
    const headerScreenshot = await captureHeaderScreenshot(page);
    if (!headerScreenshot) {
        throw new Error(`[${acctNum}] Header screenshot failed`);
    }

    // ── Expand the "36-month usage history" section ─────────────────────────
    debug(`[${username}][${acctNum}] Expanding 36-Month Usage History...`);
    const expanded = await page.evaluate(() => {
        const all = Array.from(document.querySelectorAll('a, button, h1, h2, h3, h4, h5, div, span'));
        const header = all.find(el => {
            const txt = (el.textContent || '').trim().toLowerCase();
            return txt === '36-month usage history' ||
                   txt === '36 month usage history' ||
                   (txt.length < 80 && /36[- ]?month usage history/i.test(txt));
        });
        if (!header) return false;
        header.scrollIntoView({ block: 'center', behavior: 'instant' });
        header.click();
        const clickable = header.closest('a, button, [role="button"], [aria-expanded]');
        if (clickable && clickable !== header) clickable.click();
        return true;
    });
    if (!expanded) {
        debug(`[${username}][${acctNum}] "36-Month Usage History" toggle not found — continuing anyway`);
    }

    await sleep(2500);

    // ── Extract Read Date from first data row + screenshot the table ────────
    const { readDate, tableInfo } = await page.evaluate(() => {
        const tables = Array.from(document.querySelectorAll('table'));
        let target = null;
        let readDateColIndex = -1;
        for (const tbl of tables) {
            const headerCells = Array.from(tbl.querySelectorAll('thead th, tr:first-child th, tr:first-child td'));
            const headerTexts = headerCells.map(c => (c.textContent || '').trim().toLowerCase());
            const idx = headerTexts.findIndex(t => t.includes('read date'));
            if (idx !== -1) {
                target = tbl;
                readDateColIndex = idx;
                break;
            }
        }
        if (!target) return { readDate: null, tableInfo: null };

        const bodyRows = Array.from(target.querySelectorAll('tbody tr'));
        const candidateRows = bodyRows.length
            ? bodyRows
            : Array.from(target.querySelectorAll('tr')).slice(1);
        const firstRow = candidateRows[0];
        let readDate = null;
        if (firstRow) {
            const cells = firstRow.querySelectorAll('td, th');
            const rawDate = cells[readDateColIndex]?.textContent?.trim();
            if (rawDate) readDate = rawDate;
        }

        if (!target.id) {
            target.id = '__usageHistoryTable__';
        }
        if (firstRow) {
            const allRows = Array.from(target.querySelectorAll('tr'));
            const firstIdx = allRows.indexOf(firstRow);
            for (let i = firstIdx + 1; i < allRows.length; i++) {
                allRows[i].style.display = 'none';
            }
        }

        return { readDate, tableInfo: { id: target.id } };
    });

    if (!tableInfo) {
        throw new Error(`[${acctNum}] 36-Month Usage History table not found`);
    }
    if (!readDate) {
        throw new Error(`[${acctNum}] Could not read "Read Date" from first row`);
    }
    debug(`[${username}][${acctNum}] Read Date: ${readDate}`);

    await sleep(500);
    debug(`[${username}][${acctNum}] Taking usage-history table screenshot...`);
    const tableScreenshot = await clipScreenshot(page, `#${tableInfo.id}`);
    if (!tableScreenshot) {
        throw new Error(`[${acctNum}] Usage history table screenshot failed`);
    }

    // ── Build and save the PDF ──────────────────────────────────────────────
    const formattedDate = formatDate(readDate);
    if (!formattedDate) {
        throw new Error(`[${acctNum}] Could not format read date: ${readDate}`);
    }

    const pages = [headerScreenshot, tableScreenshot];
    const fileName = `${vendor}_${acctNum}_${formattedDate}.pdf`;
    await buildPdfFromScreenshots(pages, fileName);
    debug(`[${username}][${acctNum}] Saved: ${fileName} (${pages.length} pages)`);
}

// ─── Capture the top header panel with padding for legibility ────────────────
// Verified via Chrome inspection on 2026-04-13: the header container on the
// AEP Usage Analysis page is ".account-block-wrapper" — it holds the
// customer/business name, street address, Settings link, and (on the right,
// via .abw-dropdown-wrapper) the "Select an account" dropdown with the
// account number.  We temporarily wrap the element in a padded white
// container before running html2canvas so the rendered image has breathing
// room around the text, then restore the original DOM afterwards.
async function captureHeaderScreenshot(page) {
    const candidateSelectors = [
        '.account-block-wrapper',  // primary — verified on aepohio.com
        '.account-hero',
        '.account-header',
        '.usage-header',
        '.page-header',
        'header.hero',
        '.hero',
    ];

    try {
        await page.waitForFunction(() => {
            const el = document.querySelector('.account-block-wrapper');
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 100 && r.height > 40;
        }, { timeout: 20000 });
    } catch (e) {
        debug(`Header wait timed out: ${e.message}`);
    }

    await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (el) el.scrollIntoView({ block: 'start', behavior: 'instant' });
        else window.scrollTo(0, 0);
    }, candidateSelectors[0]);
    await sleep(600);

    for (const sel of candidateSelectors) {
        const exists = await page.evaluate((s) => {
            const el = document.querySelector(s);
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 100 && r.height > 40;
        }, sel);
        if (!exists) continue;

        // Wrap the header element in a padded white container so the
        // rendered image has breathing room around the content.
        const wrapSelector = await page.evaluate((s) => {
            const el = document.querySelector(s);
            if (!el) return null;
            if (el.parentElement && el.parentElement.id === '__aepHeaderPad__') {
                return '#__aepHeaderPad__';
            }
            const wrap = document.createElement('div');
            wrap.id = '__aepHeaderPad__';
            wrap.style.background = '#ffffff';
            wrap.style.padding = '40px 48px';
            wrap.style.boxSizing = 'border-box';
            wrap.style.display = 'block';
            wrap.__aepOrigParent = el.parentElement;
            wrap.__aepOrigNext = el.nextSibling;
            el.parentElement.insertBefore(wrap, el);
            wrap.appendChild(el);
            return '#__aepHeaderPad__';
        }, sel);

        let shot = null;
        try {
            if (wrapSelector) {
                await sleep(200);
                shot = await clipScreenshot(page, wrapSelector);
            } else {
                shot = await clipScreenshot(page, sel);
            }
        } finally {
            await page.evaluate(() => {
                const wrap = document.getElementById('__aepHeaderPad__');
                if (!wrap) return;
                const child = wrap.firstElementChild;
                if (child && wrap.__aepOrigParent) {
                    wrap.__aepOrigParent.insertBefore(child, wrap.__aepOrigNext || null);
                }
                wrap.remove();
            });
        }

        if (shot) {
            debug(`Header captured via selector: ${sel}`);
            return shot;
        }
    }

    debug('Falling back to native Puppeteer header screenshot');
    const nativeShot = await page.screenshot({
        type: 'jpeg',
        quality: 95,
        encoding: 'base64',
        clip: { x: 0, y: 0, width: 1920, height: 500 },
    });
    return nativeShot;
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

    addObject(null);
    addObject(null);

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

    const headerBuf = Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
    const chunks = [headerBuf];
    let pos = headerBuf.length;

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

// ─── Format a date string to YYYYMMDD ───────────────────────────────────────
function formatDate(dateStr) {
    const s = (dateStr || '').trim();
    let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
    if (m) {
        let [, month, day, year] = m;
        if (year.length === 2) year = (parseInt(year, 10) >= 70 ? '19' : '20') + year;
        return `${year}${month.padStart(2, '0')}${day.padStart(2, '0')}`;
    }
    m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (m) {
        const [, year, month, day] = m;
        return `${year}${month.padStart(2, '0')}${day.padStart(2, '0')}`;
    }
    m = s.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/);
    if (m) {
        const MONTHS = {
            jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
            jul: '07', aug: '08', sep: '09', sept: '09', oct: '10', nov: '11', dec: '12',
        };
        const [, monName, day, year] = m;
        const mm = MONTHS[monName.slice(0, 3).toLowerCase()];
        if (mm) return `${year}${mm}${day.padStart(2, '0')}`;
    }
    const parsed = new Date(s);
    if (!isNaN(parsed.getTime())) {
        const y = parsed.getFullYear();
        const mo = String(parsed.getMonth() + 1).padStart(2, '0');
        const d = String(parsed.getDate()).padStart(2, '0');
        return `${y}${mo}${d}`;
    }
    return null;
}

main();
