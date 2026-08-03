require("dotenv").config();
const debug = require('debug')('ep-scraper:amicalola');
const path = require('path');
const fs = require('fs').promises;

const browserHelperClass = require("../../helpers/browserHelper");
const db = require("../../data/dw-config");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
} = require("../../helpers/scraperHelpers");
const { savePuppeteerError } = require("../../helpers/errorHelpers");

// =============================================================================
// Amicalola EMC - DNN customer portal (billing.amicalolaemc.com/onlineportal)
//
// Single login covers many of our utility_accounts; the portal exposes one
// combined PDF per cycle (no per-account selector). Flow:
//
//   1. Log in at /onlineportal/Customer-Login.
//   2. Land on /onlineportal/Billing-Payments. Read the most recent "Bill"
//      entry from the Billing & Payment History list to get the issue date
//      (rows are formatted "MM/DD/YY\nBill: $X.XX").
//   3. Trigger the bill PDF: the page's "View Bill" link calls
//      showBillsOfPdf(idx) which opens
//      /DesktopModules/Customizations/ViewMyBill/ViewPdfBills.aspx?idx=0 in
//      a popup. We navigate the existing tab to that URL instead — it does
//      a postback that asynchronously generates the PDF and serves it under
//      /onlineportal/PDFTEMP/<token>.pdf.
//   4. Capture the PDFTEMP URL via a response listener, then fetch the PDF
//      bytes from inside the page (which carries the session cookies) and
//      write them to disk as Amicalola_master_<YYYYMMDD>.pdf.
//   5. Fan the master out by copying it once per Active utility_account on
//      utility_company_id=875, replacing "master" with the acct_num — the
//      same pattern Amicalola-split-bill.js was already using.
// =============================================================================

const UTILITY_COMPANY_ID = 875;
const vendor = getCompanyNameFromFile(__filename); // "Amicalola"

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __requireStealth: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: 'https://billing.amicalolaemc.com/onlineportal/Customer-Login',
    usernameSelector: '#txtUsername',
    passwordSelector: '#txtPassword',
    // The DNN module-instance number in the button id (ctr384) can shift
    // between deployments; match by suffix to stay resilient.
    loginButtonSelector: 'input[type="submit"][id$="_btnLogin"]',
    // Post-login the top nav swaps the "Sign In" link for a button with the
    // member's name (id="dnn_customerName"); use that as the success signal.
    loginSuccessSelector: '#dnn_customerName',
    badCredentialsSelector: '#dnn_ctr384_CustomerLogin_lblErrorMessage, .dnnFormMessage.dnnFormError, .errorMessage',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    billingPage: 'https://billing.amicalolaemc.com/onlineportal/Billing-Payments',
    // The dashboard's "View Bill" button corresponds to idx=0 (the most
    // recent bill on the server's bill list). We use idx=0 directly rather
    // than clicking the button, so we don't have to deal with the popup it
    // opens. The actual PDF URL the server creates is dynamic, so we only
    // need to know the loader URL.
    pdfLoaderUrlIdx0: 'https://billing.amicalolaemc.com/onlineportal/DesktopModules/Customizations/ViewMyBill/ViewPdfBills.aspx?idx=0',
    pdftempUrlPattern: /\/onlineportal\/PDFTEMP\/[A-Za-z0-9_\-]+\.pdf/i,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    // We only have one login on this utility today, but discover it from the
    // DB so a future second login picks up automatically.
    const logins = await db("utility_accounts")
        .where({ utility_company_id: UTILITY_COMPANY_ID })
        .whereIn("status", ["Active", "Static"])
        .whereNotNull("online_access_username")
        .distinct("online_access_username", "online_access_password")
        .select("online_access_username", "online_access_password");

    debug(`Found ${logins.length} Amicalola login(s) to process.`);

    for (const login of logins) {
        const baseError = {
            utility_company_scraper_id: 0,
            online_access_username: login.online_access_username,
        };

        loginDetails.online_access_username = login.online_access_username;
        loginDetails.online_access_password = login.online_access_password;

        debug(`\n\nSTART: ===== ${vendor} | ${login.online_access_username} =====`);

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({
                width: 1440,
                height: 900,
                deviceScaleFactor: 1,
            });
            await browserHelper.logIn(loginDetails);
            await scrapeLogin(browserHelper.page);
        } catch (err) {
            debug(`Error scraping ${login.online_access_username}:`, err && err.message ? err.message : err);
            await savePuppeteerError(
                { ...baseError, screenshots: browserHelper.screenshotLog },
                err
            );
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${login.online_access_username} =====`);
        await randomSleepDuration(debug, 5, 10);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeLogin(page) {
    const downloadPath = browserHelper.__downloadPath;

    // Make sure the only PDF visible to fan-out is the one we're about to
    // pull. (Master files only — we don't want a stale per-account file
    // sticking around either.)
    await deleteFilesWithoutPrefix(downloadPath, vendor);

    await page.goto(dashboardSelectors.billingPage, { waitUntil: 'networkidle0' });
    await randomSleepDuration(debug, 2, 4);

    const issueDate = await readMostRecentBillIssueDate(page);
    debug(`Most recent bill issue date detected: ${issueDate || '<none>'}`);
    const yyyymmdd = issueDate || formatYYYYMMDD(new Date());

    const masterFileName = `${vendor}_master_${yyyymmdd}.pdf`;
    const masterFilePath = path.join(downloadPath, masterFileName);

    let alreadyDownloaded = false;
    try {
        await fs.access(masterFilePath);
        alreadyDownloaded = true;
        debug(`Master file ${masterFileName} already on disk — skipping re-download.`);
    } catch (_) { /* missing, proceed */ }

    if (!alreadyDownloaded) {
        const pdfBytes = await downloadMostRecentBill(page);
        await fs.writeFile(masterFilePath, pdfBytes);
        debug(`Wrote ${masterFileName} (${pdfBytes.length} bytes).`);
    }

    await fanOutMasterFile(masterFileName, downloadPath);
}

// Reads the "Billing and Payment History" list and returns the most-recent
// row whose entry says "Bill" (skipping "Payment" rows). Returns YYYYMMDD or
// null when no bill row was visible.
async function readMostRecentBillIssueDate(page) {
    return await page.evaluate(() => {
        const text = document.body ? document.body.innerText : '';
        // Match every "MM/DD/YY\nBill: ..." pair in document order.
        const re = /(\d{2}\/\d{2}\/\d{2})\s*\n\s*Bill\s*:/g;
        const dates = [];
        let m;
        while ((m = re.exec(text)) !== null) dates.push(m[1]);
        if (dates.length === 0) return null;
        // Pick the most-recent date (history is rendered newest-first, but we
        // sort defensively).
        const parsed = dates.map(s => {
            const [mm, dd, yy] = s.split('/').map(Number);
            const yyyy = yy >= 70 ? 1900 + yy : 2000 + yy;
            return { s, t: new Date(yyyy, mm - 1, dd).getTime(), yyyy, mm, dd };
        }).filter(d => !isNaN(d.t));
        parsed.sort((a, b) => b.t - a.t);
        const top = parsed[0];
        const pad = n => String(n).padStart(2, '0');
        return `${top.yyyy}${pad(top.mm)}${pad(top.dd)}`;
    });
}

// Triggers the View Bill flow on the current page and returns the PDF bytes
// as a Node Buffer.
async function downloadMostRecentBill(page) {
    let pdfUrl = null;

    const responseHandler = (response) => {
        try {
            const url = response.url();
            if (!pdfUrl && dashboardSelectors.pdftempUrlPattern.test(url)) {
                pdfUrl = url;
                debug(`Captured PDFTEMP URL from response listener: ${url}`);
            }
        } catch (_) { /* ignore */ }
    };
    const requestHandler = (request) => {
        try {
            const url = request.url();
            if (!pdfUrl && dashboardSelectors.pdftempUrlPattern.test(url)) {
                pdfUrl = url;
                debug(`Captured PDFTEMP URL from request listener: ${url}`);
            }
        } catch (_) { /* ignore */ }
    };
    page.on('response', responseHandler);
    page.on('request', requestHandler);

    try {
        // Navigate to the loader page. It auto-postbacks lnkViewBill, the
        // server generates the PDF, and the page tries to navigate to the
        // PDFTEMP URL — which is exactly what we want to observe.
        try {
            await page.goto(dashboardSelectors.pdfLoaderUrlIdx0, {
                waitUntil: 'networkidle2',
                timeout: 90 * 1000,
            });
        } catch (e) {
            // Navigations that the browser turns into downloads (because the
            // PDF response is application/pdf with attachment) come back as
            // ERR_ABORTED here. That's expected; ignore and proceed.
            const msg = e && e.message ? e.message : String(e);
            if (!/ERR_ABORTED|net::ERR_/i.test(msg)) {
                debug(`pdf loader navigation surfaced an unusual error (continuing anyway): ${msg}`);
            }
        }

        // Give the postback up to 60s to complete and reveal the PDFTEMP URL.
        const deadline = Date.now() + 60 * 1000;
        while (!pdfUrl && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 500));
        }
        if (!pdfUrl) {
            throw new Error("Timed out waiting for PDFTEMP URL after triggering View Bill");
        }

        // Fetch the PDF from inside the page so the session cookies tag along.
        // We pass back a plain array which Node converts to a Buffer (avoids
        // structured-clone pitfalls with TypedArrays).
        const byteArray = await page.evaluate(async (url) => {
            const r = await fetch(url, { credentials: 'include' });
            if (!r.ok) {
                throw new Error(`PDF fetch failed: HTTP ${r.status}`);
            }
            const ab = await r.arrayBuffer();
            return Array.from(new Uint8Array(ab));
        }, pdfUrl);

        if (!byteArray || byteArray.length < 1024) {
            throw new Error(`PDF fetch returned suspiciously few bytes (${byteArray ? byteArray.length : 0})`);
        }
        return Buffer.from(byteArray);
    } finally {
        page.off('response', responseHandler);
        page.off('request', requestHandler);
    }
}

async function fanOutMasterFile(masterFileName, downloadPath) {
    // Match the existing Amicalola-split-bill.js pattern: every Active
    // utility_account on utility_company_id=875 gets a copy named with its
    // acct_num substituted for "master".
    const accounts = await db("utility_accounts as ua")
        .where({ utility_company_id: UTILITY_COMPANY_ID, status: "Active" });

    debug(`Fan-out: ${accounts.length} Active utility_account(s) for ${vendor}.`);
    if (accounts.length === 0) {
        debug(`No Active accounts for utility_company_id=${UTILITY_COMPANY_ID}; leaving master file in place.`);
        return;
    }

    const masterPath = path.join(downloadPath, masterFileName);
    let masterSize = null;
    try {
        const st = await fs.stat(masterPath);
        masterSize = st.size;
    } catch (e) {
        debug(`Master file ${masterPath} unexpectedly missing during fan-out: ${e.message}`);
        return;
    }
    debug(`Master file size: ${masterSize} bytes`);

    for (const account of accounts) {
        const newFileName = masterFileName.replace(/master/i, account.acct_num);
        const toPath = path.join(downloadPath, newFileName);
        try {
            await fs.copyFile(masterPath, toPath);
            debug(`  -> wrote ${newFileName}`);
        } catch (e) {
            debug(`  !! failed to write ${newFileName}: ${e && e.message ? e.message : e}`);
        }
    }

    try {
        await fs.unlink(masterPath);
        debug(`Removed master file ${masterFileName} after fan-out.`);
    } catch (e) {
        debug(`Could not remove master file ${masterFileName}: ${e && e.message ? e.message : e}`);
    }
}

// Format a JS Date as YYYYMMDD.
function formatYYYYMMDD(d) {
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

main();
