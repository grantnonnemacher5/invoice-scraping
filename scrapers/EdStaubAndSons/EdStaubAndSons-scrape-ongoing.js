require("dotenv").config();
const debug = require('debug')('ep-scraper:edstaubandsons');
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
    sleep,
    waitForFileToStabilize,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// --- Verified via Chrome inspection on 2026-04-03 ---------------------------------
//
// Platform: MyFuelPortal -- Ed Staub & Sons
//   Site: https://edstaub.myfuelportal.com/
//
// Auth:
//   URL: /Account/Login
//   - Email input:    #EmailAddress
//   - Password input: #Password
//   - Submit button:  button[type="submit"]  (first one, text "Log In")
//   - Success:        page redirects to / (Account Overview)
//   - Popup overlay:  #jpwClose -- click if present after login
//
// History page:
//   URL: /History
//   - Date range:    #DateRange  (litepicker-daterange, default 30 days)
//                    Form: #historyform (POST /History)
//                    Search button: input[type="submit"].btn-primary (text "Search")
//   - Table:         #DataTables_Table_0  (jQuery DataTables)
//   - Length select: select[name="DataTables_Table_0_length"]  -> set to "100"
//   - Row cells:     td[0]=Transaction Date  td[1]=Transaction  td[2]=Type  td[3]=Sub Type
//                    td[4]=Due Date  td[5]=Amount  td[6]=Amount Remaining  td[7]=Details
//   - Type values:   "Wholesale Delivery", "Misc", "Payment"
//   - Details cell:  class "modalbutton"; contains an <a class="btn btn-primary"> -- click to open modal
//   - Next page btn: #DataTables_Table_0_next (li); has class "disabled" at last page
//
// Transaction Details modal:
//   - Container:     #myModal  (Bootstrap 3 -- gains class "in" when fully visible)
//   - Content:       <iframe> injected inside modal
//                    src = /History/DetailPartial/{txId}?detailType=WholesaleDelivery
//   - Inside iframe: a[href*="ViewInvoicePdf"]  (class "btn btn-danger pull-right")
//                    href = /History/ViewInvoicePdf?documentId={txId}&isLube=False
//   - The "View Invoice" link is ONLY present when an invoice exists for the delivery
//
// PDF download:
//   Full URL: https://edstaub.myfuelportal.com/History/ViewInvoicePdf?documentId={txId}&isLube=False
//   Triggered via an <a download="filename"> anchor in the main page context.
//   Same-origin URL so the download attribute forces a file save (no navigation).
//
// File naming: EdStaubAndSons_{acctNum}_{YYYYMMDD}.pdf
//   Multiple deliveries on the same date get numeric suffixes:
//   EdStaubAndSons_{acctNum}_{YYYYMMDD}_1.pdf, _2.pdf, _3.pdf ...
//
// utility_company_id: 1327

const UTILITY_COMPANY_ID = 1327;
const LOGIN_URL  = 'https://edstaub.myfuelportal.com/Account/Login';
const HISTORY_URL = 'https://edstaub.myfuelportal.com/History';
const BASE_URL   = 'https://edstaub.myfuelportal.com';
const DELIVERY_TYPE = 'Wholesale Delivery';

const browserHelper = new browserHelperClass({
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout:           120 * 1000,
    headless: false,
});

// --- Date helpers -------------------------------------------------------------------

// Parse "M/D/YYYY" or "YYYY-MM-DD" to a local-midnight Date, avoiding the
// UTC-vs-local pitfall that new Date("2026-03-25") causes on non-UTC machines.
function parseLocalDate(str) {
    if (!str) return null;
    // ISO date portion only: "YYYY-MM-DD"
    if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
        const [y, m, d] = str.slice(0, 10).split('-').map(Number);
        return new Date(y, m - 1, d);
    }
    // "M/D/YYYY" -- JS parses this as local midnight already
    const d = new Date(str);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function yyyymmdd(dateStr) {
    const d = parseLocalDate(dateStr);
    return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

// Format a Date as "MM/DD/YYYY" for the litepicker date-range input
function mmddyyyy(date) {
    return `${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}/${date.getFullYear()}`;
}

// --- Main ---------------------------------------------------------------------------

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    debug(`Download path: ${browserHelper.__downloadPath}`);

    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID, {dateThreshold: 7});
    debug(`${uniqueAccounts.length} login(s) to process`);

    for (const loginAccount of uniqueAccounts) {
        debug(`\n\nSTART ===== ${vendor} | ${loginAccount.online_access_username} =====`);
        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 1 });
            await doLogin(browserHelper.page, loginAccount);
            await scrapeAccount(browserHelper.page, loginAccount);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ online_access_username: loginAccount.online_access_username }, err);
        }
        await browserHelper.closeCurrentContext();
        debug(`END   ===== ${vendor} | ${loginAccount.online_access_username} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// --- Login --------------------------------------------------------------------------

async function doLogin(page, account) {
    const { online_access_username, online_access_password } = account;
    debug(`[${online_access_username}] Logging in...`);

    await page.goto(LOGIN_URL, { waitUntil: 'networkidle2' });
    await page.waitForSelector('#EmailAddress', { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 2, 4);

    await page.type('#EmailAddress', online_access_username, { delay: 100 });
    await randomSleepDuration(debug, 1, 2);
    await page.type('#Password', online_access_password, { delay: 100 });
    await randomSleepDuration(debug, 1, 2);

    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
        page.evaluate(() => {
            // Find "Log In" submit button specifically (page also has a "Register" submit)
            const btn = Array.from(document.querySelectorAll('button[type="submit"]'))
                .find(b => b.textContent.trim() === 'Log In');
            (btn || document.querySelector('button[type="submit"]'))?.click();
        }),
    ]);
    debug(`[${online_access_username}] Logged in -- at ${page.url()}`);

    // Dismiss the #jpwClose popup overlay if it appears on the home page
    try {
        const jpw = await page.$('#jpwClose');
        if (jpw) {
            const visible = await page.evaluate(
                el => el.offsetWidth > 0 && el.offsetHeight > 0,
                jpw
            );
            if (visible) {
                await page.evaluate(() => document.querySelector('#jpwClose')?.click());
                await sleep(1000);
                debug(`[${online_access_username}] Dismissed #jpwClose overlay`);
            }
        }
    } catch (_) { /* overlay absent -- ignore */ }
}

// --- Navigate to History, set date range and page size to 100 ----------------------

async function gotoHistoryPage(page, cutoff) {
    await page.goto(HISTORY_URL, { waitUntil: 'networkidle2' });
    await page.waitForSelector('#DataTables_Table_0', { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    // Set the date range to cover from the cutoff date (or 2 years ago) until today
    // The default range is only 30 days which may miss older invoices
    if (cutoff) {
        const startDate = mmddyyyy(cutoff);
        const endDate   = mmddyyyy(new Date());
        const rangeValue = `${startDate} - ${endDate}`;
        debug(`Setting date range: ${rangeValue}`);

        await page.evaluate((val) => {
            const input = document.querySelector('#DateRange');
            if (input) {
                input.value = val;
                input.dispatchEvent(new Event('change'));
            }
        }, rangeValue);
        await randomSleepDuration(debug, 1, 2);

        // Submit the search form to reload with the new date range
        await Promise.all([
            page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
            page.evaluate(() => {
                const form = document.querySelector('#historyform');
                if (form) form.submit();
            }),
        ]);
        await page.waitForSelector('#DataTables_Table_0', { visible: true, timeout: 30000 });
        await randomSleepDuration(debug, 1, 2);
    }

    // Expand to 100 rows per page to minimise pagination
    await page.evaluate(() => {
        const sel = document.querySelector('select[name="DataTables_Table_0_length"]');
        if (sel && sel.value !== '100') {
            sel.value = '100';
            sel.dispatchEvent(new Event('change'));
        }
    });
    await sleep(1500);
    await page.waitForSelector('#DataTables_Table_0 tbody tr', { timeout: 15000 });
}

// --- Click "Next" and wait for the table to refresh --------------------------------

async function gotoNextPage(page) {
    const prevInfo = await page.$eval(
        '#DataTables_Table_0_info',
        el => el.textContent.trim()
    );
    await page.evaluate(() => {
        document.querySelector('#DataTables_Table_0_next a')?.click();
    });
    await page.waitForFunction(
        prev => {
            const el = document.querySelector('#DataTables_Table_0_info');
            return el && el.textContent.trim() !== prev;
        },
        { timeout: 15000 },
        prevInfo
    );
    await randomSleepDuration(debug, 1, 2);
}

// --- Scrape one login's account -----------------------------------------------------

async function scrapeAccount(page, loginAccount) {
    const { online_access_username, latest_invoice_date, acct_num } = loginAccount;
    const cutoff = parseLocalDate(latest_invoice_date);
    debug(`[${online_access_username}] Cutoff: ${cutoff ? cutoff.toDateString() : 'none (fetch all)'}`);

    // -- Pass 1: scan every page of history, collect qualifying Wholesale Delivery rows
    await gotoHistoryPage(page, cutoff);
    const allDeliveries = []; // [{ dateText, txId }]

    while (true) {
        await page.waitForSelector('#DataTables_Table_0 tbody tr', { timeout: 15000 });

        const { found, stop } = await page.evaluate((cutoffMs, deliveryType) => {
            const found = [];
            let stop = false;
            for (const row of document.querySelectorAll('#DataTables_Table_0 tbody tr')) {
                const tds = row.querySelectorAll('td');
                if (tds.length < 8) continue;
                const dateText = tds[0].textContent.trim();
                const txId     = tds[1].textContent.trim();
                const typeText = tds[2].textContent.trim();
                const txMs     = new Date(dateText).getTime();
                // Rows are sorted newest -> oldest; stop once we hit or pass the cutoff
                if (cutoffMs && txMs <= cutoffMs) { stop = true; break; }
                if (typeText === deliveryType) found.push({ dateText, txId });
            }
            return { found, stop };
        }, cutoff ? cutoff.getTime() : 0, DELIVERY_TYPE);

        allDeliveries.push(...found);
        if (stop) break;

        // Check for another DataTables page
        const atEnd = await page.evaluate(() => {
            const li = document.querySelector('#DataTables_Table_0_next');
            return !li || li.classList.contains('disabled');
        });
        if (atEnd) break;

        await gotoNextPage(page);
    }

    if (allDeliveries.length === 0) {
        debug(`[${online_access_username}] No new ${DELIVERY_TYPE} rows found -- nothing to download`);
        return;
    }
    debug(`[${online_access_username}] ${allDeliveries.length} new ${DELIVERY_TYPE} row(s) to process`);

    // -- Compute per-date totals for suffix numbering --------------------------------
    // Multiple deliveries on the same date each get _1, _2, ... suffixes.
    const dateTotals = {};
    for (const { dateText } of allDeliveries) {
        const dk = yyyymmdd(dateText);
        dateTotals[dk] = (dateTotals[dk] || 0) + 1;
    }
    const dateSeen = {};

    // -- Pass 2: return to History, find each row, click Details, download PDF -------
    await gotoHistoryPage(page, cutoff);

    for (const { dateText, txId } of allDeliveries) {
        const dk      = yyyymmdd(dateText);
        dateSeen[dk]  = (dateSeen[dk] || 0) + 1;
        const suffix   = dateTotals[dk] > 1 ? `_${dateSeen[dk]}` : '';
        const fileName = `${vendor}_${acct_num}_${dk}${suffix}.pdf`;
        debug(`[${online_access_username}] txId=${txId} -> ${fileName}`);

        // If this row has scrolled off to a later DataTables page, paginate to it
        const visibleOnPage = await page.evaluate(tid => {
            return Array.from(
                document.querySelectorAll('#DataTables_Table_0 tbody tr td:nth-child(2)')
            ).some(td => td.textContent.trim() === tid);
        }, txId);

        if (!visibleOnPage) {
            let located = false;
            while (!located) {
                const atEnd = await page.evaluate(() => {
                    const li = document.querySelector('#DataTables_Table_0_next');
                    return !li || li.classList.contains('disabled');
                });
                if (atEnd) break;
                await gotoNextPage(page);
                located = await page.evaluate(tid => {
                    return Array.from(
                        document.querySelectorAll('#DataTables_Table_0 tbody tr td:nth-child(2)')
                    ).some(td => td.textContent.trim() === tid);
                }, txId);
            }
            if (!located) {
                debug(`[${online_access_username}] Could not find txId=${txId} in table -- skipping`);
                continue;
            }
        }

        try {
            await processDeliveryRow(page, txId, fileName, online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${txId}] Error: ${err.message}`);
            await savePuppeteerError({ online_access_username, acct_num }, err);
            // Attempt to close modal if it got stuck open
            await page.evaluate(() => {
                const btn = document.querySelector('#myModal [data-dismiss="modal"]') ||
                            document.querySelector('#myModal .close') ||
                            document.querySelector('#myModal button');
                if (btn) btn.click();
            }).catch(() => {});
            await sleep(1500);
        }

        await randomSleepDuration(debug, 2, 4);
    }
}

// --- Open Details modal, wait for iframe, download invoice PDF ----------------------

async function processDeliveryRow(page, txId, fileName, username) {
    // Click the Details button (td.modalbutton a) for the matching transaction row
    await page.evaluate(tid => {
        for (const row of document.querySelectorAll('#DataTables_Table_0 tbody tr')) {
            const cells = row.querySelectorAll('td');
            if (cells.length >= 2 && cells[1].textContent.trim() === tid) {
                const btn = row.querySelector('td.modalbutton a');
                if (btn) { btn.click(); return; }
            }
        }
    }, txId);

    // Wait for Bootstrap modal animation to complete (class "in" = fully open)
    await page.waitForSelector('#myModal.in', { visible: true, timeout: 30000 });
    debug(`[${username}][${txId}] Modal opened`);

    // Wait for the iframe to be injected into the modal
    await page.waitForSelector('#myModal iframe', { timeout: 30000 });
    const iframeEl = await page.$('#myModal iframe');
    if (!iframeEl) throw new Error(`No iframe in modal for txId=${txId}`);

    const frame = await iframeEl.contentFrame();
    if (!frame) throw new Error(`Cannot access iframe contentFrame for txId=${txId}`);

    // Wait up to 30 s for the "View Invoice" link (per spec -- some modals load slowly)
    let pdfUrl = null;
    try {
        await frame.waitForSelector('a[href*="ViewInvoicePdf"]', { timeout: 30000 });
        const rel = await frame.$eval(
            'a[href*="ViewInvoicePdf"]',
            el => el.getAttribute('href')
        );
        pdfUrl = rel.startsWith('http') ? rel : `${BASE_URL}${rel}`;
        debug(`[${username}][${txId}] View Invoice URL: ${pdfUrl}`);
    } catch (_) {
        debug(`[${username}][${txId}] No View Invoice link found -- delivery has no invoice PDF`);
    }

    if (pdfUrl) {
        // Trigger a file download via a programmatic anchor click in the main page context.
        // The 'download' attribute forces a save-to-disk rather than a navigation since
        // the URL is same-origin.
        await page.evaluate((url, name) => {
            let a = document.querySelector('#ep-pdf-getter');
            if (!a) {
                a = document.createElement('a');
                a.id = 'ep-pdf-getter';
                document.body.appendChild(a);
            }
            a.href = url;
            a.download = name;
            a.click();
        }, pdfUrl, fileName);

        // Wait for the file to appear and fully stabilise in the download directory
        const escaped = fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        await waitForFileToStabilize(
            browserHelper.__downloadPath,
            new RegExp(escaped)
        );
        debug(`[${username}][${txId}] Saved: ${fileName}`);
    }

    // Close the modal via Bootstrap data-dismiss, the x button, or any modal button
    await page.evaluate(() => {
        const btn = document.querySelector('#myModal [data-dismiss="modal"]') ||
                    document.querySelector('#myModal .close') ||
                    document.querySelector('#myModal button');
        if (btn) btn.click();
    });
    await sleep(1000);
    debug(`[${username}][${txId}] Modal closed`);
}

main().catch(err => {
    debug('Unhandled error in main:', err);
    process.exit(1);
});
