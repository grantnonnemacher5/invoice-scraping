require("dotenv").config()
const debug = require('debug')('ep-scraper:dukeenergy');
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const browserHelperClass = require("../../helpers/browserHelper");
const path = require('path');

const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
    deleteFileIfExists, deleteFilesWithoutPrefix
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000
}

let loginDetails = {
    loginUrl: 'https://www.duke-energy.com/my-account/sign-in',
    usernameSelector: "input[name*='usernameInput']",
    passwordSelector: "input[name*='passwordInput']",
    loginButtonSelector: '.container-sm button[type="submit"]',
    loginSuccessSelector: '.UserNameMain1,.UserNameMain',
    badCredentialsSelector: ".text-red span",
    invalidFormDataEntered: ".form-field-error.text-red",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    billsHistoryPage: 'https://businessportal2.duke-energy.com/billinghistory',
    billsHistoryApiPath: '/api/autopayment/getinvoicehistory',
    viewBillSelector: 'a.tabledownloadlink',
    viewBillApiPath: '/pdf/getpdf',
    invoiceFileNameFromServer: 'Billing.pdf'
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts} = await getAccounts();
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, loginDetails);
        } catch (err) {
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        await randomSleepDuration(debug);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

const EXCLUDED_USERNAMES = ['********']

// TODO refactor this and move it to scraperHelpers and pass it utility_company_id (116 in this case) but kept here only as we start
async function getAccounts() {

/*
    return {
        uniqueAccounts: [
            {
                online_access_username: '____',
                online_access_password: '____'
            },
        ]
    };
*/
    const accounts = await db("utility_accounts")
        .where("delivery_method", "LIKE", "%online%")
        .whereIn("status", ["Active", "Onboarding"])
        .andWhere({utility_company_id: 116})
        .select("online_access_username", "online_access_password", "acct_num")

    const acctNums = accounts.map(a => a.acct_num)
    const uniqueAccounts = arrayUniq(accounts, ["online_access_username", "online_access_password"]).filter(a => a.online_access_username && !EXCLUDED_USERNAMES.includes(a.online_access_username))
    debug(uniqueAccounts);
    return {uniqueAccounts, acctNums};
}

async function scrapeGlobalAccount(page) {

    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)

    const [, invoicesResponse] = await Promise.all([
        page.goto(dashboardSelectors.billsHistoryPage),
        page.waitForResponse(response => response.url().includes(dashboardSelectors.billsHistoryApiPath) && response.request().method() === 'POST')
    ]);
    if (invoicesResponse.status() !== 200) {
        debug("Failed to listen for /getinvoicehistory response!")
        return;
    }
    let invoicesData = await invoicesResponse.json();
    invoicesData = invoicesData?.Result[0]?.invoiceRecords || [];
    debug("invoicesData from API", JSON.stringify(invoicesData));

    const accountsWithTheirMostRecentBill = {};

    for (let i = 0; i < invoicesData.length; i++) {
        const currentInvoice = invoicesData[i];
        if (
            !currentInvoice.documentNumber || // some (very recent) invoices don't have a downloadable pdf, so we skip them
            accountsWithTheirMostRecentBill[currentInvoice.contractAccountNumber] && (currentInvoice.billEndDate.replace(/(\d{2})\/(\d{2})\/(\d{4})/, "$3$1$2") <= accountsWithTheirMostRecentBill[currentInvoice.contractAccountNumber].billEndDate)) {
            continue;
        }
        currentInvoice.billEndDate = currentInvoice.billEndDate.replace(/(\d{2})\/(\d{2})\/(\d{4})/, "$3$1$2");
        accountsWithTheirMostRecentBill[currentInvoice.contractAccountNumber] = currentInvoice;
    }

    const finalInvoices = Object.values(accountsWithTheirMostRecentBill);

    debug("most recent accounts invoices", JSON.stringify(finalInvoices));

    await downloadInvoices(page, finalInvoices);


}

async function downloadInvoices(page, invoices) {

    for (let i = 0; i < invoices.length; i++) {

        const currentInvoice = invoices[i];

        const invoiceFileNameFromServer = dashboardSelectors.invoiceFileNameFromServer;
        const invoiceNumber = currentInvoice.invoiceNumber;
        const accountNumber = currentInvoice.contractAccountNumber;
        const invoiceDate = currentInvoice.billEndDate;

        await deleteFileIfExists(path.join(browserHelper.__downloadPath, invoiceFileNameFromServer));

        debug(`[${accountNumber}] Downloading invoice ${invoiceNumber}`);

        if (!((i + 1) % 25)) { // just in case, refresh the page after 25 files download so the jwt gets refreshed & does not expire (because we're not sure when it would)
            debug(`[${accountNumber}] Refreshing page to avoid JWT expiration`);
            await page.reload();
            await page.waitForSelector(dashboardSelectors.viewBillSelector);
            debug(`[${accountNumber}] Page refreshed`);
            await randomSleepDuration(debug);
        }

        const viewBillAnchor = await page.$(dashboardSelectors.viewBillSelector);

        // set id attribute to viewBillAnchor so we can click it and wait for the response
        debug(`[${accountNumber}] Setting id attribute to viewBillAnchor`);
        await viewBillAnchor.evaluate((element, documentNumber) => {
            element.setAttribute('id', documentNumber);
        }, currentInvoice.documentNumber);
        debug(`[${accountNumber}] id attribute set to viewBillAnchor`, currentInvoice.documentNumber);

        // click viewBillAnchor and wait for the response
        debug(`[${accountNumber}] Clicking viewBillAnchor`);
        const [, invoiceResponse] = await Promise.all([
            viewBillAnchor.click(),
            page.waitForResponse(response => response.url().includes(dashboardSelectors.viewBillApiPath) && response.request().method() === 'POST')
        ]);
        debug(`[${accountNumber}] Clicked viewBillAnchor`);

        if (invoiceResponse.status() !== 200) {
            debug("Failed to download invoice", currentInvoice);
            return;
        }

        const targetBillFileName = `${vendor}_${accountNumber}_${invoiceDate}_${invoiceNumber}.pdf`;

        debug(`[${accountNumber}] Downloading invoice ${targetBillFileName} | invoiceFileNameFromServer ${invoiceFileNameFromServer}`);

        await waitUntilFilesExist(browserHelper.__downloadPath, [targetBillFileName, invoiceFileNameFromServer]);
        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetBillFileName, invoiceFileNameFromServer);
        debug(`[${accountNumber}]: ${targetBillFileName} Download finished.`);
        await deleteFileIfExists(path.join(browserHelper.__downloadPath, invoiceFileNameFromServer));
        await randomSleepDuration(debug, 15, 20);
    }
}

main()
