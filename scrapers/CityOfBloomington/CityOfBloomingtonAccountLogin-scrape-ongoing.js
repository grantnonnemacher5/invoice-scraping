require("dotenv").config()
const debug = require('debug')('ep-scraper:cityofankeny');
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
    deleteFilesWithoutPrefix,
    getAccounts
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __downloadPath: null,
    __enablePageDebugging: false,
    __requiresRecaptchaSolver: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 60 * 1000,
    scraperId: 10
}

let loginDetails = {
    initialUrl: "https://customerweb.bloomingtonmn.gov/",
    utilityBillsPay: 'a[href*="www.invoicecloud.com"]',
    payNowSelector: 'a[href*="customerlocator.aspx"]',
    loginFormLocateYourAccountSelector: 'span[id*="CustomerLocatorText"]',
    usernameSelector: "input[placeholder*='Account # (xxxxxx-xxxxxx)']",
    passwordSelector: "input[placeholder*='Last Name']",
    loginButtonSelector: 'a[id*="btnSearch"]',
    loginSuccessSelector: '#ctl00_ctl00_cphBody_cphBodyLeft_btnPaySelectedInvoicesBottom',
    badCredentialsSelector: ".alert-danger #ic-well-message",
    invalidFormDataEntered: "p.ic-input-client-error",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
    loginUrl: '$$____________$$',

};
const dashboardSelectors = {
    firstInvoiceSelector: '.ic-table tbody tr',
    viewBillSelector: "a.item-first,a.primary-action",
    invoiceInfoSpanSelector: '.description.atc_node'
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

const EXCLUDED_USERNAMES = "EnergyPrint"

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    browserHelper.submitFormPromise = overrideSubmitFormPromise

    const {uniqueAccounts} = await getAccounts(118, {EXCLUDED_USERNAMES});

    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        const baseError = {
            utility_company_scraper_id: 10,
            online_access_username: loginDetails.online_access_username,
        }
        try {
            await goToLoadCustomerBillsPage();
            await randomSleepDuration(debug);
            // here the form is loaded
            
            
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
            if (err.message.includes("complete the checkbox challenge")) {
                debug("Recaptcha error, skipping account: (", loginDetails.online_access_username, "). Please enable recaptcha solver!");
            } else {
                debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
            }
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function goToLoadCustomerBillsPage() {
    const page = await browserHelper.getPage();
    await page.setUserAgent(browserHelper.__customUserAgent || browserHelper.getUserAgentForUsername(loginDetails.online_access_username));
    await page.goto(loginDetails.initialUrl);
    await page.waitForSelector(loginDetails.utilityBillsPay);
    await randomSleepDuration(debug);
    await browserHelper.elementClickUsingEvaluate(loginDetails.utilityBillsPay);
    await page.waitForSelector(loginDetails.payNowSelector);
    await randomSleepDuration(debug);
    await browserHelper.elementClickUsingEvaluate(loginDetails.payNowSelector);
    await page.waitForSelector(loginDetails.loginFormLocateYourAccountSelector);
    loginDetails.loginUrl = page.url();
}

async function scrapeGlobalAccount(page, account) {

    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
    await randomSleepDuration(debug);
    // get the most recent invoice row
    const mostRecentInvoiceRow = await page.$(dashboardSelectors.firstInvoiceSelector);
    if (!mostRecentInvoiceRow) {
        debug("No invoices found for account: ", account.online_access_username);
        return;
    }
    // grab the bill number and date from the hidden text inside the span
    const hiddenBillInfo = await mostRecentInvoiceRow.$eval(dashboardSelectors.invoiceInfoSpanSelector, el => el?.innerText);
    debug(`[${account.online_access_username}]: hiddenBillInfo: ${hiddenBillInfo}`);
    const invoiceRegex = /Invoice #:(.*?)(?=\\n)/;
    const invoiceMatch = hiddenBillInfo.match(invoiceRegex);
    let invoiceNumber = invoiceMatch ? invoiceMatch[1].trim() : null;
    if (!invoiceNumber) {
        debug(`[${account.online_access_username}]: No invoice number found!`);
        return;
    }
    debug(`[${account.online_access_username}]: invoiceNumber: ${invoiceNumber}`);
    /*
    * INFO: an invoice number is composed of UB-<accountNumber>-<invoiceDate (in MMDDYYYY format)>
    */
    const invoiceDateOriginal = invoiceNumber.split("-").pop();
    const invoiceDate = invoiceDateOriginal.replace(/(\d{2})(\d{2})(\d{4})/, "$3$1$2"); // grab the date from the invoice number and format it to YYYYMMDD

    const fileName = invoiceNumber.replace(/^UB-/, '').replace(`-${invoiceDateOriginal}`, `_${invoiceDate}`); // remove the UB- suffix & replace the original date with the formatted one
    debug(`[${account.online_access_username}]: invoiceNumber: ${invoiceNumber} (not used in file naming) | invoiceDate: ${invoiceDate}`);
    const billFileName = `${vendor}_${fileName}.pdf`;
    const downloadedFileName = "document.pdf";
    try {
        await browserHelper.elementClickUsingEvaluate(dashboardSelectors.viewBillSelector);
        // will click the first invoice view button
        debug(`[${account.online_access_username}]: Started downloading bill : ${billFileName}`);
        await waitUntilFilesExist(browserHelper.__downloadPath, [downloadedFileName, billFileName]);
        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, billFileName, downloadedFileName);
        debug(`[${account.online_access_username}]: Finished downloading bill : ${billFileName}`);
    } catch (err) {
        debug(`[${account.online_access_username}]: Error downloading bill: `, err);
    }
}

async function overrideSubmitFormPromise(loginButtonSelector) {
    if (this.__isRecaptchaSolverEnabled) {
        this.__debug("Solving recaptcha...");
        await this.page.solveRecaptchas();
        this.__debug("Solving recaptcha... OK");
    }
    const promises = [
        this.page.waitForNavigation({waitUntil: 'networkidle0'}),
        this.elementClickUsingEvaluate(loginButtonSelector)
    ]
    await Promise.all(promises);
}

main()
