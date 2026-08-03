require("dotenv").config()
const debug = require('debug')('ep-scraper:pugetsoundenergy');
const path = require("path");
const fs = require("fs/promises");
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");

const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts
} = require("../../helpers/scraperHelpers");
const {formatDateToYYYYMMDD} = require("../../helpers/dateHelpers")

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    scraperId: 9,
    __requiresStealth: true,
    __customLoginWaitOptions: {timeout: 60 * 1000},
    headless: false
}

let loginDetails = {
    loginUrl: 'https://www.pse.com/en/login',
    usernameSelector: '#Username',
    passwordSelector: '#Password',
    loginButtonSelector: '#signin-btn',
    loginSuccessSelector: '#AccountCard-MakePayment, #NoThanks',
    badCredentialsSelector: "#signinerrormessage",
    invalidFormDataEntered: '.errorMessage [id$="-error"]',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    billsPage: "https://www.pse.com/en/account-and-billing/bill-and-payment-history",
    accountsPage: "https://www.pse.com/en/account-and-billing/manage-account",
    accountsAPIPath: '/api/AccountSelector/GetSortedContractAccountJson',
    accountsSelectionUlSelector: '#user-info-data-table ul:nth-child(1)',
    onlyScrapeActiveAccounts: true
}


const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

const WEBSITE_REGEX = /pse\.com/i

async function clickNoThanksIfVisible(page) {
    const noThanksSelector = loginDetails.loginSuccessSelector.split(',')[1].trim();
    const concreteSuccessfulLoginSelector = loginDetails.loginSuccessSelector.split(',')[0].trim();
    const noThanksButton = await page.$(noThanksSelector)
    if (noThanksButton) {
        debug("clicking 'No Thanks'")
        try {
            if (noThanksButton) await noThanksButton.click()
        } catch (e) {
            debug("Error clicking no thanks:", e)
        }
    }
    await page.waitForSelector(concreteSuccessfulLoginSelector);
}

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts, acctNums} = await getAccounts(167, {dateThreshold: 30});

    for (const account of uniqueAccounts.filter(acc => WEBSITE_REGEX.test(acc.online_access_url))) {
        const baseError = {
            utility_company_scraper_id: 9,
            online_access_username: account.online_access_username
        }
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            await clickNoThanksIfVisible(browserHelper.page);
            await scrapeGlobalAccount(browserHelper.page, loginDetails, account.acct_nums);
        } catch (err) {
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
            await savePuppeteerError(baseError, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        await randomSleepDuration(debug);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(page, loginDetails, acctNums) {

    debug(`[${loginDetails.online_access_username}]: get all available accounts numbers`);
    let accounts = await getAllAccounts(page);
    debug(`[${loginDetails.online_access_username}]: accounts`, accounts.length, JSON.stringify(accounts));

    if (dashboardSelectors.onlyScrapeActiveAccounts) {
        debug(`[${loginDetails.online_access_username}]: onlyScrapeActiveAccounts is true, filtering out inactive accounts`);
        accounts = accounts.filter(account => account.Status === "Active");
        debug(`[${loginDetails.online_access_username}]: filtered accounts`, accounts.length, JSON.stringify(accounts));
    }

    console.log("Before filter:", accounts)
    accounts = accounts.filter(acc => acctNums.map(acctNum => acctNum.replace(/[^\d]/ig, "")).includes(acc.accountNumber ))
    console.log("After filter:", accounts)

    await Promise.all([
        await page.goto(dashboardSelectors.billsPage),
        page.waitForSelector('#billing-history-table')
    ])

    for (let i = 0; i < accounts.length; i++) {

        debug(`[${loginDetails.online_access_username}]: START scraping account ${i + 1} of ${accounts.length} | ${accounts[i].accountNumber}`);

        const account = accounts[i];

        await scrapeAccount(page, account);

        debug(`[${loginDetails.online_access_username}]: END scraping account ${i + 1} of ${accounts.length} | ${accounts[i].accountNumber}`);
        await randomSleepDuration(debug, 5, 10);
    }

}

async function scrapeAccount(page, account) {

    try {

        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

        // we have a single account
        if ((await page.$$(dashboardSelectors.accountsSelectionUlSelector)).length) {
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: selecting account`);
            await Promise.all([
                selectAccount(page, account),
                page.waitForNavigation({waitUntil: 'networkidle0', timeout: 60 * 1000})
            ])
        }
        await randomSleepDuration(debug, 7,10)
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: getting latest bill`);

        // The visible "Bill PDF" anchor href points at a wrapper viewer page, not
        // the PDF itself. The real PDF URL is built by a click handler from the
        // DataTable row data (Id + ConvertedActivityDate → ISO yyyy-mm-dd) and
        // hits /api/AccountHistory/DownloadPaymentHistoryFile?documentId=&documentDate=,
        // which returns Content-Type: application/pdf. Pull the latest bill row
        // straight from the DataTable instance and reconstruct that URL.
        const latestBill = await page.evaluate(() => {
            const dt = window.jQuery('#billing-history-table').DataTable();
            const rows = dt.rows().data().toArray();
            const billRow = rows.find(r => r.BillPdfUrl);
            if (!billRow) return null;
            return {
                id: billRow.Id,
                activityDate: billRow.ConvertedActivityDate,
                dueDate: billRow.ConvertedDueDate
            };
        });

        if (!latestBill) {
            debug(`[${loginDetails.online_access_username}]: No bills found for account ${account.accountNumber}`);
            return;
        }

        // ConvertedActivityDate is "MM/DD/YY" — convert to "YYYY-MM-DD" for the API
        const [m, d, y] = latestBill.activityDate.split('/');
        const isoActivityDate = `20${y}-${m}-${d}`;
        const pdfUrl = `https://www.pse.com/api/AccountHistory/DownloadPaymentHistoryFile?documentId=${encodeURIComponent(latestBill.id)}&documentDate=${encodeURIComponent(isoActivityDate)}`;

        // Filename keeps existing convention: bill due date in YYYYMMDD
        const billDate = formatDateToYYYYMMDD(latestBill.dueDate);
        const billFileName = `${vendor}_${account.accountNumber}_${billDate}.pdf`;

        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)

        debug(`[${loginDetails.online_access_username}]: Started downloading bill : ${billFileName}`);
        // Fetch the PDF bytes inside the page so session cookies go along, then
        // write them straight to disk — bypasses Chrome's PDF Viewer entirely.
        const base64Pdf = await page.evaluate(async (url) => {
            const response = await fetch(url, { credentials: 'include' });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const ct = response.headers.get('content-type') || '';
            if (!ct.includes('pdf')) throw new Error(`Expected PDF, got ${ct}`);
            const buffer = await response.arrayBuffer();
            const bytes = new Uint8Array(buffer);
            let binary = '';
            for (let i = 0; i < bytes.byteLength; i++) {
                binary += String.fromCharCode(bytes[i]);
            }
            return btoa(binary);
        }, pdfUrl);

        const destPath = path.join(browserHelper.__downloadPath, billFileName);
        await fs.writeFile(destPath, Buffer.from(base64Pdf, 'base64'));
        debug(`[${loginDetails.online_access_username}]: Finished downloading bill : ${billFileName}`);

    } catch (err) {
        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Error scraping account`, err);
    }
}

async function getAllAccounts(page) {
    const [, allAccounts] = await Promise.all([
        page.goto(dashboardSelectors.accountsPage),
        page.waitForResponse(response => response.url().includes(dashboardSelectors.accountsAPIPath) && response.request().method() === 'GET' && response.status() === 200)
    ]);

    const accounts = await allAccounts.json();

    return (accounts?.accountselector || []).map(account => {
        return {
            ...account,
            accountNumber: account.ContractAccountId
        }
    });
}

async function selectAccount(page, account) {

    await page.evaluate((accountNumber, accountsSelectionUlSelector) => {
        const accountElement = document.querySelector(accountsSelectionUlSelector);
        accountElement.id = accountNumber;
        accountElement.click();
    }, account.accountNumber, dashboardSelectors.accountsSelectionUlSelector)
}

main()
