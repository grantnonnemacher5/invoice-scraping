require("dotenv").config();
const debug = require('debug')('ep-scraper:wrighthennepincooperative');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id = 90
const UTILITY_COMPANY_ID = 90;

// --- Verified via Chrome inspection on 2026-04-12 ---
//
// Site: Angular SPA portal at billing.whe.org/mcp
//   - Login page:       https://billing.whe.org/mcp/login
//   - Account overview: https://billing.whe.org/mcp/accountoverview
//   - API base:         https://api.whe.org/api
//
// Auth: JWT-based
//   - All API calls use Authorization: Bearer {accessToken}
//   - Token stored in localStorage['mcp_auth-token']
//
// Login flow (browser):
//   URL: https://billing.whe.org/mcp/login
//   1. Fill input[type="text"] (Username) and input[type="password"] (Password)
//   2. Click "Log in" button
//   3. Success: redirects to /mcp/accountoverview
//
// Per-account flow (API-based using JWT from login):
//   1. GET /v1/accounts/member/{memberNumber} -> list of accounts
//   2. GET /v1/account/{accountNumber}/bills -> array of bill objects
//   3. GET /v2/pdfbill/{billViewDownLoadUrl}/{currentDotNetTicks}/{statementStartDate}/
//      - billViewDownLoadUrl is a session-scoped encrypted token (changes per API call)
//      - currentDotNetTicks = current time as .NET DateTime ticks (100ns since 0001-01-01)
//      - Response is JSON: { fileName, billViewUrlFileBytes } where billViewUrlFileBytes is base64 PDF
//   4. Save as WrightHennepinCooperative_{acctNum}_{YYYYMMDD}.pdf

const LOGIN_URL = "https://billing.whe.org/mcp/login";
const API_BASE = "https://api.whe.org/api";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __requiresStealth: true,
    __useDefaultUserAgent: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// --- Main ---
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`${acctNums.length} account number(s) to process:`, acctNums);

    for (const loginAccount of uniqueAccounts) {
        debug(`\n\n\n\nSTART: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 2 });

            const authData = await login(browserHelper.page, loginAccount);
            debug(`[${loginAccount.online_access_username}] Logged in - member #${authData.memberNumber}`);

            await scrapeLogin(browserHelper.page, loginAccount, acctNums, authData);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ online_access_username: loginAccount.online_access_username }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// --- Login ---
async function login(page, loginAccount) {
    const { online_access_username, online_access_password } = loginAccount;

    debug(`[${online_access_username}] Navigating to login page...`);
    await page.goto(LOGIN_URL, { waitUntil: 'networkidle2', timeout: 60000 });

    await page.waitForSelector('input[type="text"]', { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    await page.type('input[type="text"]', online_access_username, { delay: 80 });
    await randomSleepDuration(debug, 0.5, 1);

    await page.type('input[type="password"]', online_access_password, { delay: 80 });
    await randomSleepDuration(debug, 0.5, 1);

    // Click "Log in" button using evaluate per instructions
    await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll('button'));
        const loginBtn = buttons.find(b => b.textContent.trim() === 'Log in');
        if (loginBtn) loginBtn.click();
    });

    await page.waitForFunction(
        () => window.location.href.includes('/accountoverview'),
        { timeout: 30000 }
    );
    await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
    await randomSleepDuration(debug, 2, 3);

    debug(`[${online_access_username}] Login complete - URL: ${page.url()}`);

    // Read the JWT and member info from localStorage
    const authData = await page.evaluate(() => {
        const currentUser = JSON.parse(localStorage.getItem('mcp_currentUser') || '{}');
        return {
            accessToken: currentUser.accessToken || localStorage.getItem('mcp_auth-token'),
            memberNumber: currentUser.memberNumber,
        };
    });

    if (!authData.accessToken) {
        throw new Error(`[${online_access_username}] No access token found after login`);
    }

    debug(`[${online_access_username}] JWT acquired (${authData.accessToken.length} chars), member #${authData.memberNumber}`);
    return authData;
}

// --- Process all accounts for one login session ---
async function scrapeLogin(page, loginAccount, acctNums, authData) {
    const { online_access_username } = loginAccount;
    const { accessToken, memberNumber } = authData;

    debug(`[${online_access_username}] Fetching account list for member #${memberNumber}...`);
    const accountListJson = await page.evaluate(async (apiBase, memberNum, token) => {
        const res = await fetch(`${apiBase}/v1/accounts/member/${memberNum}`, {
            headers: { 'Authorization': `Bearer ${token}` },
        });
        if (!res.ok) throw new Error(`Account list HTTP ${res.status}`);
        return await res.text();
    }, API_BASE, memberNumber, accessToken);

    const accountList = JSON.parse(accountListJson);
    const portalAccounts = accountList.results || [];
    debug(`[${online_access_username}] Found ${portalAccounts.length} account(s) in portal`);

    // DB stores dashed format (e.g. "150-1689-9983") but the portal API
    // returns bare digits (e.g. "15016899983"), so strip non-digits before comparing.
    const stripNonDigits = (s) => String(s).replace(/\D/g, '');
    const acctNumsNormalized = acctNums.map(stripNonDigits);

    for (const portalAcct of portalAccounts) {
        const acctNum = String(portalAcct.accountNumber);
        const acctNumNormalized = stripNonDigits(acctNum);

        if (acctNumsNormalized.length > 0 && !acctNumsNormalized.includes(acctNumNormalized)) {
            debug(`[${online_access_username}][${acctNum}] Not in target list - skipping`);
            continue;
        }

        // Find the original (dashed) account number from the DB for file naming
        const dbAcctNum = acctNums.find(a => stripNonDigits(a) === acctNumNormalized) || acctNum;

        debug(`[${online_access_username}][${acctNum}] Processing (DB acct: ${dbAcctNum})...`);
        try {
            await downloadForAccount(page, acctNum, online_access_username, accessToken, dbAcctNum);
        } catch (err) {
            debug(`[${online_access_username}][${acctNum}] Error:`, err.message);
            await savePuppeteerError({ online_access_username, acct_num: dbAcctNum }, err);
        }
        await randomSleepDuration(debug, 1, 3);
    }
}

// --- Download the most recent bill PDF for one account ---
async function downloadForAccount(page, acctNum, username, accessToken, dbAcctNum) {
    // 1. Fetch billing history via API
    debug(`[${username}][${acctNum}] Fetching billing history...`);
    const billsJson = await page.evaluate(async (apiBase, accountNumber, token) => {
        const res = await fetch(`${apiBase}/v1/account/${accountNumber}/bills`, {
            headers: { 'Authorization': `Bearer ${token}` },
        });
        if (!res.ok) throw new Error(`Bills API HTTP ${res.status}`);
        return await res.text();
    }, API_BASE, acctNum, accessToken);

    const bills = JSON.parse(billsJson);
    if (!bills || bills.length === 0) {
        debug(`[${username}][${acctNum}] No bills found - skipping`);
        return;
    }

    const bill = bills[0];
    debug(`[${username}][${acctNum}] Most recent bill: ID=${bill.billID}, date=${bill.billDate}`);

    // 2. Parse the bill date -> YYYYMMDD
    const billDateMatch = bill.billDate.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!billDateMatch) {
        debug(`[${username}][${acctNum}] Cannot parse billDate "${bill.billDate}" - skipping`);
        return;
    }
    const invoiceDate = `${billDateMatch[1]}${billDateMatch[2]}${billDateMatch[3]}`;
    debug(`[${username}][${acctNum}] Invoice date: ${invoiceDate}`);

    // 3. Download the PDF via the pdfbill API
    // The URL requires:
    //   - A FRESH billViewDownLoadUrl (changes per API call / session - encrypted token)
    //   - Current timestamp as .NET DateTime ticks (100-nanosecond intervals since 0001-01-01)
    //   - The bill's statementStartDate
    // The response is JSON: { fileName, billViewUrlFileBytes } where billViewUrlFileBytes is base64 PDF
    debug(`[${username}][${acctNum}] Fetching PDF...`);
    const base64Pdf = await page.evaluate(async (apiBase, billViewUrl, stmtStartDate, token) => {
        // .NET ticks: current time as 100ns intervals since Jan 1, 0001
        const dotNetEpochDiff = 621355968000000000n;
        const nowTicks = BigInt(Date.now()) * 10000n + dotNetEpochDiff;
        const url = [apiBase, 'v2/pdfbill', billViewUrl, nowTicks.toString(), stmtStartDate, ''].join('/');
        const res = await fetch(url, {
            headers: { 'Authorization': 'Bearer ' + token },
        });
        if (!res.ok) throw new Error('PDF HTTP ' + res.status + ' ' + res.statusText);
        const json = await res.json();
        return json.billViewUrlFileBytes || null;
    }, API_BASE, bill.billViewDownLoadUrl, bill.statementStartDate, accessToken);

    if (!base64Pdf) {
        debug(`[${username}][${acctNum}] No PDF bytes in response - skipping`);
        return;
    }

    const buffer = Buffer.from(base64Pdf, 'base64');
    if (!buffer || buffer.length < 1000) {
        debug(`[${username}][${acctNum}] PDF buffer too small (${buffer ? buffer.length : 0} bytes) - skipping`);
        return;
    }

    // 4. Save file - use the DB account number (dashed format) for the filename
    const fileAcctNum = dbAcctNum || acctNum;
    const targetFileName = `${vendor}_${fileAcctNum}_${invoiceDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
}

main();
