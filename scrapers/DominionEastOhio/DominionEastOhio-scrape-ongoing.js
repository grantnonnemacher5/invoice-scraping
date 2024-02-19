require("dotenv").config()
const debug = require('debug')('ep-scraper:dominioneastohio');
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const browserHelperClass = require("../../helpers/browserHelper");
const {removeRepeatedHalf} = require("../../helpers/stringHelpers")
const fs = require("fs")
const {
    sleep,
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName, 
    deleteFileIfExists,
    deleteFilesWithoutPrefix
} = require("../../helpers/scraperHelpers");
const { savePuppeteerError } = require("../../helpers/errorHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    scraperId: 13
}

let loginDetails = {
    loginUrl: 'https://mydom.dominionenergy.com/',
    usernameSelector: "input[name='USER']",
    passwordSelector: "input[name='PASSWORD']",
    loginButtonSelector: 'button#btnSubmit',
    loginSuccessSelector: 'a[href*="/signout"]',
    badCredentialsSelector: "#errorDiv p:nth-child(2), div.row.errorMessage p",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',

};
const dashboardSelectors = {
    accountsListSelector: '#ddlAccountDropdownList',
    viewBillSelector: 'a[href*="/Ebill/ViewBill?"]'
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
    

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    
    const {uniqueAccounts} = await getAccounts();
    for (let account of uniqueAccounts) {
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
            await savePuppeteerError(baseError, err)
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        debug("Doing long sleep...")
        await sleep(600000)
    }

    await browserHelper.closeBrowser();
    process.exit();
}

const EXCLUDED_USERNAMES = ['********']

// TODO refactor this and move it to scraperHelpers and pass it utility_company_id (38 in this case) but kept here only as we start
async function getAccounts() {

/*
    return {
        uniqueAccounts: [
            {
                online_access_username: '____',
                online_access_password: '______'
            },
        ]
    };
 */
    const accounts = await db("utility_accounts")
        .where("delivery_method", "LIKE", "%online%")
        .whereIn("status", ["Active", "Onboarding"])
        .andWhere({utility_company_id: 38})
        .select("online_access_username", "online_access_password", "acct_num")
    const acctNums = accounts.map(a => a.acct_num)
    const uniqueAccounts = arrayUniq(accounts, ["online_access_username", "online_access_password"]).filter(a => a.online_access_username && !EXCLUDED_USERNAMES.includes(a.online_access_username))
    debug(uniqueAccounts);
    return {uniqueAccounts, acctNums};
}

async function scrapeGlobalAccount(page, account) {

    // get list of accounts from the dropdown list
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
    return await page.evaluate((selectSelector) => {
        const select = document.querySelector(selectSelector);
        if (!select) {
            return [];
        }
        const options = Array.from(select.options);
        return options.map(option => ({
            value: option.value,
            name: option.textContent.trim()
        }));
    }, dashboardSelectors.accountsListSelector);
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
