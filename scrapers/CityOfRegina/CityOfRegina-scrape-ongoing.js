require("dotenv").config()
const debug = require('debug')('ep-scraper:cityofregina');
const db = require("../../data/dw-config")
const browserHelperClass = require("../../helpers/browserHelper");
const fs = require("fs")
const fsPromises = require("fs").promises
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
    deleteFilesWithoutPrefix,
} = require("../../helpers/scraperHelpers");
const path = require("path");
const { savePuppeteerError } = require("../../helpers/errorHelpers");

const vendor = getCompanyNameFromFile(__filename);

// Maps acct_num (as stored in DB / shown on portal) → WaterSmart userID & residenceID
// Discovered by inspecting the userPicker dropdown on reginask.watersmart.com
const ACCOUNT_USER_MAP = {
    '711976-300197': { userID: 68608, residenceID: 68608 },
    '711976-300408': { userID: 68609, residenceID: 68609 },
    '711976-325323': { userID: 68614, residenceID: 68614 },
    '268649-308409': { userID: 34318, residenceID: 34318 },
    '711976-314398': { userID: 68610, residenceID: 68610 },
    '711976-325314': { userID: 68612, residenceID: 68612 },
    '711976-325315': { userID: 68613, residenceID: 68613 },
    '711976-403928': { userID: 68619, residenceID: 68619 },
    '711976-346649': { userID: 68615, residenceID: 68615 },
    '711976-348099': { userID: 68617, residenceID: 68617 },
    '711976-348100': { userID: 68618, residenceID: 68618 },
};

const WATERSMART_BASE_URL = 'https://reginask.watersmart.com';

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 120 * 1000,
    defaultTimeout: 120 * 1000,
    // headless: false
}

// myaccount.regina.ca redirects to Azure B2C (reginaidentity.b2clogin.com) for login —
// same pattern as Pepco/Exelon. B2C form IDs are #signInName and #password.
let loginDetails = {
    // Navigating here triggers a redirect to reginaidentity.b2clogin.com (Azure B2C)
    initialUrl: 'https://myaccount.regina.ca/Account/Login',
    usernameSelector: '#email',
    passwordSelector: '#password',
    loginButtonSelector: 'button#next',
    // After successful B2C login, we're redirected back to myaccount.regina.ca
    // where the app-selector page is shown with the eWater link
    loginSuccessSelector: 'a[href*="watersmart.com"]',
    badCredentialsSelector: '#pageErrorLeft strong',
    invalidFormDataEntered: '#error-form-id',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(426, { dateThreshold: 30 });

    debug("Accounts to scrape:", acctNums);

    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;

        debug(`\n\nSTART: ===== ${vendor} | ${loginDetails.online_access_username} =====`);

        try {
            await openLoginPage();
            await browserHelper.logIn(loginDetails);
            debug(`[${loginDetails.online_access_username}] logged into Regina portal`);

            // SSO: navigate to WaterSmart welcome, submit the ReginaOAuth2 form
            await doWaterSmartSSO(browserHelper.page);
            debug(`[${loginDetails.online_access_username}] WaterSmart SSO complete`);

            await scrapeAccounts(browserHelper.page, account.acct_nums);

        } catch (err) {
            debug(`Error scraping account (${loginDetails.online_access_username}):`, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginDetails.online_access_username} =====`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function openLoginPage() {
    debug(`[${loginDetails.online_access_username}] opening login page...`);
    const page = await browserHelper.getPage();
    await page.goto(loginDetails.initialUrl, { waitUntil: 'networkidle0' });
    await page.waitForSelector(loginDetails.usernameSelector, { visible: true });
    loginDetails.loginUrl = page.url();
    debug(`[${loginDetails.online_access_username}] login page ready at ${loginDetails.loginUrl}`);
}

async function doWaterSmartSSO(page) {
    debug(`[${loginDetails.online_access_username}] navigating to WaterSmart welcome for SSO...`);

    await page.goto(`${WATERSMART_BASE_URL}/index.php/welcome`, { waitUntil: 'networkidle0' });

    // If already authenticated on WaterSmart we land on /index.php/Home or /index.php/billing/viewBill
    if (!page.url().includes('/welcome')) {
        debug(`[${loginDetails.online_access_username}] already logged into WaterSmart (redirected to ${page.url()})`);
        return;
    }

    // Click "Login with your Utility Account" — submits POST to /index.php/ReginaOAuth2/auth
    // which exchanges the active Regina session for a WaterSmart session
    const ssoButtonSelector = 'form[action*="ReginaOAuth2"] input[type="submit"]';
    await page.waitForSelector(ssoButtonSelector, { visible: true, timeout: 30000 });

    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 60000 }),
        page.click(ssoButtonSelector),
    ]);

    debug(`[${loginDetails.online_access_username}] WaterSmart SSO complete — now at ${page.url()}`);
}

async function scrapeAccounts(page, acctNums) {
    const baseError = {
        utility_company_scraper_id: 426,
        online_access_username: loginDetails.online_access_username,
    };

    for (const acctNum of acctNums) {
        const mapping = ACCOUNT_USER_MAP[acctNum];

        if (!mapping) {
            debug(`[${acctNum}] no userID mapping found — skipping`);
            continue;
        }

        debug(`[${acctNum}] switching to account (userID=${mapping.userID})...`);

        try {
            await switchToAccount(page, mapping.userID, mapping.residenceID);
            debug(`[${acctNum}] on billing page`);

            await downloadLatestBill(page, acctNum);
            debug(`[${acctNum}] DONE`);

        } catch (e) {
            debug(`[${acctNum}] ERROR:`, e.message);
            await savePuppeteerError(baseError, e);
        }
    }
}

async function switchToAccount(page, userID, residenceID) {
    // Navigating to the userPicker URL selects the account server-side and
    // redirects to the returnUrlOverride (the billing page).
    const switchUrl = `${WATERSMART_BASE_URL}/index.php/userPicker/pick` +
        `?userID=${userID}&residenceID=${residenceID}&combined=0` +
        `&returnUrlOverride=%2Findex.php%2Fbilling%2FviewBill`;

    await page.goto(switchUrl, { waitUntil: 'networkidle0' });

    // Wait for the billing table to render
    await page.waitForSelector('table.bill', { visible: true, timeout: 30000 });
}

async function downloadLatestBill(page, acctNum) {
    // Find the first row in table.bill where Type === "Bill" and a PDF link exists
    const billInfo = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('table.bill tr'));
        for (const row of rows) {
            const tds = row.querySelectorAll('td');
            if (tds.length < 4) continue;
            const type = tds[1].textContent.trim();
            if (type !== 'Bill') continue;

            const pdfLink = row.querySelector('a.pdf[href*="billID"]');
            if (!pdfLink) continue;

            const href = pdfLink.getAttribute('href');
            const billIDMatch = href.match(/billID=(\d+)/);
            if (!billIDMatch) continue;

            // Extract date: <span isolate="">Month</span> <var>Day</var>, <var>Year</var>
            const dateCell = tds[0];
            const month = dateCell.querySelector('span[isolate]')?.textContent?.trim() || '';
            const varEls = dateCell.querySelectorAll('var');
            const day = varEls[0]?.textContent?.trim() || '';
            const year = varEls[1]?.textContent?.trim() || '';

            return { billID: billIDMatch[1], month, day, year };
        }
        return null;
    });

    if (!billInfo) {
        throw new Error(`[${acctNum}] no Bill row with PDF link found on billing page`);
    }

    debug(`[${acctNum}] latest bill: ${billInfo.month} ${billInfo.day}, ${billInfo.year} — billID=${billInfo.billID}`);

    // Format date as YYYYMMDD
    const monthMap = {
        Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06',
        Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12',
    };
    const mm = monthMap[billInfo.month] || billInfo.month;
    const dd = billInfo.day.padStart(2, '0');
    const formattedDate = `${billInfo.year}${mm}${dd}`;

    // Fetch the PDF in-page (same origin, credentials included automatically)
    debug(`[${acctNum}] fetching PDF for billID=${billInfo.billID}...`);
    const pdfBase64 = await page.evaluate(async (billID) => {
        const res = await fetch(`/index.php/billing/billDetails?billID=${billID}`, {
            credentials: 'include',
        });
        if (!res.ok) throw new Error(`PDF fetch failed: HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = '';
        const chunkSize = 8192;
        for (let i = 0; i < bytes.length; i += chunkSize)
            binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
        return btoa(binary);
    }, billInfo.billID);

    const buffer = Buffer.from(pdfBase64, 'base64');
    if (!buffer || buffer.length < 1000) {
        throw new Error(`PDF too small (${buffer?.length} bytes) for account ${acctNum}`);
    }

    const targetFileName = `${vendor}_${acctNum}_${formattedDate}.pdf`;
    const finalFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fsPromises.writeFile(finalFilePath, buffer);
    debug(`[${acctNum}] saved ${targetFileName} (${buffer.length} bytes)`);

    await randomSleepDuration(debug, 3, 6);
    return finalFilePath;
}

main()
