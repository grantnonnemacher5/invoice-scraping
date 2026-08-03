require("dotenv").config()
const debug = require('debug')('ep-scraper:dominioneastohio');
const browserHelperClass = require("../../helpers/browserHelper");
const {removeRepeatedHalf} = require("../../helpers/stringHelpers")
const {
    sleep,
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName, 
    deleteFileIfExists,
    deleteFilesWithoutPrefix,
    getAccounts
} = require("../../helpers/scraperHelpers");
const { savePuppeteerError } = require("../../helpers/errorHelpers");

const vendor = getCompanyNameFromFile(__filename);


const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __requiresStealth: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    scraperId: 13,
    headless: false
}

let loginDetails = {
    loginUrl: 'https://mydom.dominionenergy.com/',
    usernameSelector: "input[name='USER']",
    passwordSelector: "input[name='PASSWORD']",
    loginButtonSelector: 'button#btnSubmit',
    loginSuccessSelector: 'a[href*="/signout"]',
    securityQuestionSelector: "#securityQuestion",
    securityQuestionAnswerSelector: "#answer",
    securityQuestionSubmitSelector: "button#btnSubmit",
    badSecurityQuestionSelector: "#errorDiv p:nth-child(2), div.row.errorMessage p",
    badCredentialsSelector: "#errorDiv p:nth-child(2), div.row.errorMessage p",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
    online_access_security_question_answer: "Olive",

};
const dashboardSelectors = {
    accountsListSelector: '#ddlAccountDropdownList',
    viewBillSelector: 'a[href*="/Ebill/ViewBill?"]'
}

async function isElementClickable(page, selector) {
    const isVisible = await page.evaluate(selector => {
        const e = document.querySelector(selector);
        if (!e) return false;
        const style = window.getComputedStyle(e);
        return style && style.display !== 'none' && style.visibility !== 'hidden' && e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0;
    }, selector);

    if (!isVisible) return false;

    const isNotDisabled = await page.evaluate(selector => {
        const e = document.querySelector(selector);
        return e && !e.disabled;
    }, selector);

    if (!isNotDisabled) return false;

    return true;
}

async function confirmEmailIfNeeded(page) {

    const confirmEmailButton = await page.$("button.btn-success[value='confirm']")
    if (confirmEmailButton) {
        debug("Clicking confirm email button")
        const navigationPromise = page.waitForNavigation()
        await confirmEmailButton.click()
        await navigationPromise;
        await randomSleepDuration(debug, 2,5)
    }
}

async function dismissEbillPopupIfNeeded(page) {
    const noThanksSelector = "#eBillNoThanksbtn"
    const noThanksButton = await page.$(noThanksSelector)
    if (noThanksButton && (await isElementClickable(page, noThanksSelector))) {
        debug("Dismissing Ebill Popup")
        const navigationPromise = page.waitForNavigation()
        await noThanksButton.click()
        await navigationPromise;
        await randomSleepDuration(debug, 2,5)
    }
}
    

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);
const EXCLUDED_USERNAMES = ['********']

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    browserHelper.__screenshotDir = await ensureFolderExists(vendor, "logs")
    await ensureFolderExists(vendor)
    const {uniqueAccounts, acctNums} = await getAccounts(38, {EXCLUDED_USERNAMES, dateThreshold: 28});

    for (let account of uniqueAccounts ) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        const baseError = {
            utility_company_scraper_id: 13,
            online_access_username: loginDetails.online_access_username,
        }
        try {
            await browserHelper.logIn(loginDetails);
            await confirmEmailIfNeeded(browserHelper.page)
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
            browserHelper.screenshotLog = []
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        debug("Doing long sleep... Starting at", new Date().toLocaleString())
        // await sleep(900000)
        // await sleep(5000)
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(page, account) {

    // get list of accounts from the dropdown list

    await randomSleepDuration(debug)
    const accounts = await getAccountsListFromSelectDiv(page);
    debug(`[${account.online_access_username}]: found ${accounts.length} accounts `, JSON.stringify(accounts));

    // loop through the accounts and scrape each one
    for (let i = 0; i < accounts.length; i++) {
        debug(`[${account.online_access_username}]: START scraping account [${accounts[i].name}]: ${i + 1} of ${accounts.length} `);
        await page.goto(`https://gasapps.dominionenergy.com/GasMYAWeb/Shared/ChangeAccount?d=${accounts[i].value}`, {waitUntil: 'networkidle0'});
        await randomSleepDuration(debug);
        await scrapeAccount(page, accounts[i]);
        await randomSleepDuration(debug);
        debug(`[${account.online_access_username}]: END scraping account [${accounts[i].name}]: ${i + 1} of ${accounts.length} `);
    }
    if (!accounts.length) {
        await randomSleepDuration(debug);
        const acctNum = await page.$eval('#spnAccountNameNumber', el => el.innerText.trim());
        await scrapeAccount(page, {name: acctNum});
        await randomSleepDuration(debug);
    }
}

async function getAccountsListFromSelectDiv(page) {
    const selector = dashboardSelectors.accountsListSelector; // Assumes '#ddlAccountDropdownList'

    try {
        // Wait for the select element to be visible
        await page.waitForSelector(selector, { visible: true, timeout: 15000 });
        debug(`Found <select> element: ${selector}`);

        // Wait for options to be populated (handles dynamic loading)
        await page.waitForFunction(
            (sel) => {
                const select = document.querySelector(sel);
                return select && select.options && select.options.length > 0;
            },
            { timeout: 15000 },
            selector
        );
        debug(`Options populated in <select>`);

        // Log raw HTML for debugging
        const selectHtml = await page.$eval(selector, el => el.outerHTML);
        debug(`<select> HTML: ${selectHtml}`);

        // Extract options
        const accounts = await page.evaluate((sel) => {
            const select = document.querySelector(sel);
            const options = Array.from(select.options);
            return options
                .filter(option => option.value && option.textContent.trim()) // Exclude invalid options
                .map(option => ({
                    value: option.value,
                    name: option.textContent.trim()
                }));
        }, selector);

        debug(`Extracted ${accounts.length} valid accounts: ${JSON.stringify(accounts)}`);
        return accounts;
    } catch (error) {
        debug(`Error retrieving accounts: ${error.message}`);
        return [];
    }
}

async function scrapeAccount(page, account) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
    let invoiceFileNameFromServer = null;
    const viewBillButton = await page.$(dashboardSelectors.viewBillSelector);
    if (!viewBillButton) {
        debug(`[${account.name}]: No invoices found for account!`);
        return;
    }
    // removing the target="_blank" attribute so the pdf network request is done in the same page context and we can intercept it (needed below)
    await viewBillButton.evaluate(element => {
        element.removeAttribute('target');
    });

    debug(`[${account.name}]: Found a downloadable invoice for account!`);
    await dismissEbillPopupIfNeeded(page)
    await browserHelper.elementClickUsingEvaluate(dashboardSelectors.viewBillSelector);
    debug(`[${account.name}]: Clicked on the invoice's download button...`);

    // the dashboard page does not have the invoice's date, so we need to get it from the response headers (another option is to visit the billing history pages, there's the date in that page)
    // extract the filename from the Content-Disposition header, example of such header's value below:
    // attachment; filename="bill_December 21, 2023.pdf"
    const response = await page.waitForResponse(response => response.url().includes('/Ebill/ViewBill?'));
    const contentDispositionHeader = response.headers()['content-disposition'];
    if (contentDispositionHeader) {
        invoiceFileNameFromServer = contentDispositionHeader.split('filename=')[1]?.replace(/"/g, '');
        await deleteFileIfExists(`${browserHelper.__downloadPath}\\${invoiceFileNameFromServer}`)
    }
    if (!invoiceFileNameFromServer) {
        debug(`[${account.name}]: could not parse the invoice's file name!`);
        debug("contentDispositionheader", contentDispositionHeader)
        return;
    }
    const invoiceDate = getInvoiceDateFromFileName(invoiceFileNameFromServer);
    const accountNumber = removeRepeatedHalf(account.name.replace(/[^\d]/g, ""));

    // there's no unique information about the Invoice number, so we simply use the account name and the invoice's date as the pdf file name
    const targetBillFileName = `${vendor}_${accountNumber}_${invoiceDate}.pdf`;
    debug(`[${account.name}]: INFO | billFileName, ${targetBillFileName} | invoiceFileNameFromServer ${invoiceFileNameFromServer}`);
    debug(`[${account.name}]: ${targetBillFileName} Download started`);
    await deleteFileIfExists(`${browserHelper.__downloadPath}\\${invoiceFileNameFromServer}`)

    await waitUntilFilesExist(browserHelper.__downloadPath, [targetBillFileName, invoiceFileNameFromServer]);
    await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetBillFileName, invoiceFileNameFromServer);
    await deleteFileIfExists(`${browserHelper.__downloadPath}\\${invoiceFileNameFromServer}`)
    debug(`[${account.name}]: ${targetBillFileName} Download finished.`);
}



function getInvoiceDateFromFileName(billFileName) {
    const dateString = billFileName.replace(/bill_|\.pdf/g, "");
    const formattedDate = new Date(dateString);
    const year = formattedDate.getFullYear();
    const month = String(formattedDate.getMonth() + 1).padStart(2, '0');
    const day = String(formattedDate.getDate()).padStart(2, '0');
    return `${year}${month}${day}`;
}

main()
