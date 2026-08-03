require("dotenv").config();
const debug = require('debug')('ep-scraper:nextera');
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
// NextEra Energy Services - eBillOnline (vanguardenergy.net / ebillonline.biz)
//
// Distribution: https://nexteraenergyservices.ebillonline.biz/
//
// Per-username flow:
//   1. Log in (username + password, plain ASP.NET WebForms login).
//   2. Land on /Main/Main.aspx which shows a Statements grid with all invoices
//      in descending issue-date order. Each row links to
//      /Main/StatementProcessing.aspx?stmid=<stmid>.
//   3. Pick the most-recent row (top of table) and read its issue date + stmid.
//   4. Trigger the PDF download by navigating a detached anchor to
//      /Main/PdfProcessing.aspx?stmid=<stmid> — this returns the PDF as an
//      attachment via Content-Disposition, which the configured Page download
//      behavior then writes to disk.
//   5. Single login covers MANY of our utility_accounts — fan the master PDF
//      out by copying it once per acct_num pulled from utility_accounts where
//      online_access_username matches the login.
//
// Why this only loops over usernames (not accounts): unlike Symmetry, this
// portal exposes one combined statement that intentionally bundles every
// service location under the login, so there is no per-account selector to
// drive — we just download once and replicate the master file. (Symmetry uses
// a Locating Instructions / Billing Group dropdown; ebillonline.biz does not.)
// =============================================================================

const vendor = getCompanyNameFromFile(__filename); // "NexteraEnergy"

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __requireStealth: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    // headless: false,
};

const loginDetails = {
    loginUrl: 'https://nexteraenergyservices.ebillonline.biz/',
    usernameSelector: '#txtUsername',
    passwordSelector: '#txtPassword',
    loginButtonSelector: '#btnLogon',
    // Sign-Out link is only present once authenticated; the User Main link is
    // the dashboard anchor in the top nav after login.
    loginSuccessSelector: 'a[href="/Logout.aspx"]',
    badCredentialsSelector: '.error, .errorMessage, #lblErrorMessage',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    statementsPage: 'https://nexteraenergyservices.ebillonline.biz/Main/Main.aspx',
    statementsTableBody: '#tblMain tbody',
    // Each row's first cell contains an anchor like
    // <a href="StatementProcessing.aspx?stmid=297499782">...</a>. The href is
    // relative; we resolve against the page origin when building the PDF URL.
    statementRowLinkSelector: '#tblMain tbody tr a[href*="StatementProcessing.aspx"]',
    pdfUrlBase: 'https://nexteraenergyservices.ebillonline.biz/Main/PdfProcessing.aspx?stmid=',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    // We only have one login for this distribution today, but we look it up by
    // username so the script will pick up additional logins if/when they're
    // added to utility_accounts without a code change.
    const logins = await db("utility_accounts")
        .where("online_access_url", "LIKE", "%ebillonline.biz%")
        .whereIn("status", ["Active", "Static"])
        .whereNotNull("online_access_username")
        .distinct("online_access_username", "online_access_password", "online_access_url")
        .select("online_access_username", "online_access_password", "online_access_url");

    debug(`Found ${logins.length} ebillonline.biz login(s) to process.`);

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
            await scrapeLogin(browserHelper.page, login);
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

async function scrapeLogin(page, login) {
    const downloadPath = browserHelper.__downloadPath;

    // Make sure the only PDF we see in this run is the one we're about to
    // download — protects the fan-out step from picking up a stray prior file.
    await deleteFilesWithoutPrefix(downloadPath, vendor);

    // Land on the statements grid. Login already redirects here, but go
    // explicitly in case the session was already on a different page.
    await page.goto(dashboardSelectors.statementsPage, { waitUntil: 'networkidle0' });
    await page.waitForSelector(dashboardSelectors.statementRowLinkSelector, {
        visible: true,
        timeout: 60 * 1000,
    });
    await randomSleepDuration(debug, 2, 5);

    // Pull every row in DOM order (the grid's default sort is issue date DESC,
    // so row 0 is the most recent). We also re-sort by issue date below as a
    // belt-and-braces guard against the default sort changing.
    const rows = await page.$$eval(`${dashboardSelectors.statementsTableBody} tr`, trs =>
        trs.map(tr => {
            const cells = Array.from(tr.querySelectorAll('td')).map(td => (td.innerText || '').trim());
            const link = tr.querySelector('a[href*="StatementProcessing.aspx"]');
            const href = link ? link.getAttribute('href') : null;
            const stmidMatch = href ? href.match(/stmid=(\d+)/i) : null;
            return {
                rowId: tr.id || null,
                cells,
                href,
                stmid: stmidMatch ? stmidMatch[1] : null,
                // Column layout (observed):
                // 0: view-link icon, 1: Account #, 2: Name, 3: Invoice #,
                // 4: Issue Date, 5: Balance, 6: Balance Due, 7: empty/payments,
                // 8: combine-pdf checkbox.
                accountNumber: cells[1] || null,
                invoiceNumber: cells[3] || null,
                issueDateRaw: cells[4] || null,
            };
        }).filter(r => r.stmid)
    );

    debug(`Statements grid: ${rows.length} row(s) detected.`);
    if (rows.length === 0) {
        debug(`[${login.online_access_username}]: No statements available — nothing to download.`);
        return;
    }

    // Sort by parsed issue date DESC. ebillonline displays mm/dd/yyyy.
    rows.sort((a, b) => {
        const ta = parseMdY(a.issueDateRaw);
        const tb = parseMdY(b.issueDateRaw);
        if (isNaN(ta) && isNaN(tb)) return 0;
        if (isNaN(ta)) return 1;
        if (isNaN(tb)) return -1;
        return tb - ta;
    });

    const latest = rows[0];
    debug(
        `Most recent statement: stmid=${latest.stmid} invoice=${latest.invoiceNumber} ` +
        `issued=${latest.issueDateRaw} (account on bill: ${latest.accountNumber})`
    );

    const invoiceDate = formatYYYYMMDD(latest.issueDateRaw);
    if (!invoiceDate) {
        throw new Error(`Could not parse issue date "${latest.issueDateRaw}" for stmid=${latest.stmid}`);
    }

    // The login itself isn't always one of our acct_nums (here it's "404551"
    // which IS the account # in the portal but not necessarily our internal
    // record id). We name the master file with the username + date so the
    // fan-out step can find it deterministically before replicating it under
    // each real acct_num.
    const masterFileName = `${vendor}_${login.online_access_username}_${invoiceDate}.pdf`;
    const masterFilePath = path.join(downloadPath, masterFileName);

    // If we've already pulled this exact bill on a previous run, skip the
    // download and jump straight to the fan-out — covers the common case
    // where a previous run failed mid-fan-out.
    let alreadyDownloaded = false;
    try {
        await fs.access(masterFilePath);
        alreadyDownloaded = true;
        debug(`Master file already present at ${masterFilePath} — skipping re-download.`);
    } catch (_) { /* not present, proceed */ }

    if (!alreadyDownloaded) {
        await downloadPdf(page, latest.stmid, downloadPath, masterFileName);
    }

    await fanOutMasterFile(login.online_access_username, masterFileName, downloadPath);
}

async function downloadPdf(page, stmid, downloadPath, targetFileName) {
    const pdfUrl = dashboardSelectors.pdfUrlBase + encodeURIComponent(stmid);
    const targetPath = path.join(downloadPath, targetFileName);
    debug(`Downloading PDF for stmid=${stmid} -> ${targetFileName}`);
    debug(`[dl] pdfUrl=${pdfUrl}`);

    // The endpoint serves the PDF with `Content-Disposition: inline` (not
    // `attachment`), so Chrome opens it in the built-in viewer and never writes
    // a file to disk — which is why the old detached-anchor +
    // Page.setDownloadBehavior approach always timed out despite a healthy 200
    // application/pdf response. Instead we fetch the bytes inside the page
    // (which reuses the authenticated session cookies) and write them ourselves.
    const result = await page.evaluate(async (href) => {
        const res = await fetch(href, { credentials: 'include' });
        const bytes = new Uint8Array(await res.arrayBuffer());
        let binary = '';
        const CHUNK = 0x8000; // chunk to avoid String.fromCharCode arg-count limits
        for (let i = 0; i < bytes.length; i += CHUNK) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
        }
        return {
            ok: res.ok,
            status: res.status,
            contentType: res.headers.get('content-type') || '',
            byteLength: bytes.length,
            b64: btoa(binary),
        };
    }, pdfUrl);

    debug(`[dl] fetch status=${result.status} content-type=${result.contentType} bytes=${result.byteLength}`);
    if (!result.ok) {
        throw new Error(`PDF fetch for stmid=${stmid} returned HTTP ${result.status}`);
    }

    const buffer = Buffer.from(result.b64, 'base64');
    const header = buffer.subarray(0, 5).toString('latin1');
    if (buffer.length < 1024 || header !== '%PDF-') {
        throw new Error(
            `PDF fetch for stmid=${stmid} did not return a valid PDF ` +
            `(${buffer.length} bytes, header="${buffer.subarray(0, 8).toString('latin1')}")`
        );
    }

    await fs.writeFile(targetPath, buffer);
    debug(`Saved ${buffer.length} bytes to ${targetFileName}`);
}

async function fanOutMasterFile(username, masterFileName, downloadPath) {
    // Pull every acct_num associated with this login. The bill we just saved
    // bundles all of these accounts together, so each utility_account record
    // gets its own copy named with that acct_num.
    const acctNums = await db("utility_accounts")
        .where({ online_access_username: username })
        .whereIn("status", ["Active", "Static"])
        .pluck("acct_num");

    debug(`Fan-out: ${acctNums.length} acct_num(s) for username=${username}.`);
    if (acctNums.length === 0) {
        debug(`No matching acct_nums for ${username} — leaving master file as-is.`);
        return;
    }

    // The master filename embeds the username; replace it with the acct_num to
    // produce per-account names.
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

    for (const acctNum of acctNums) {
        const perAccountName = masterFileName.replace(username, acctNum);
        const perAccountPath = path.join(downloadPath, perAccountName);
        try {
            await fs.copyFile(masterPath, perAccountPath);
            debug(`  -> wrote ${perAccountName}`);
        } catch (e) {
            debug(`  !! failed to write ${perAccountName}: ${e && e.message ? e.message : e}`);
        }
    }

    // Remove the master so downstream tooling only sees per-account files
    // (mirrors the cleanup in Symmetry's buildAccountFilesFromMasterAccount).
    try {
        await fs.unlink(masterPath);
        debug(`Removed master file ${masterFileName} after fan-out.`);
    } catch (e) {
        debug(`Could not remove master file ${masterFileName}: ${e && e.message ? e.message : e}`);
    }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

// Parse "mm/dd/yyyy" -> ms timestamp (NaN on bad input).
function parseMdY(s) {
    if (!s) return NaN;
    const m = String(s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (!m) return new Date(s).getTime();
    const [, mm, dd, yyyy] = m;
    return new Date(Number(yyyy), Number(mm) - 1, Number(dd)).getTime();
}

// Format "mm/dd/yyyy" -> "yyyymmdd". Returns null if input doesn't parse.
function formatYYYYMMDD(s) {
    const m = String(s || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (!m) return null;
    const [, mm, dd, yyyy] = m;
    return `${yyyy}${mm.padStart(2, '0')}${dd.padStart(2, '0')}`;
}

main();
