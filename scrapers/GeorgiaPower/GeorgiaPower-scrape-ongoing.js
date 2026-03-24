require("dotenv").config()
const debug = require('debug')('ep-scraper:georgiapower');
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    getAccounts, ensureFileIsSavedWithCorrectName, deleteFilesWithoutPrefix
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    defaultTimeout: 90 * 1000,
    args: ['--start-maximized'],
    scraperId: 17, //TODO update this,
    // headless: false,
    // __requiresStealth: true
}

let loginDetails = {
    loginUrl: 'https://customerservice2.southerncompany.com/Login?mnuOpco=GPC',
    usernameSelector: 'input[name="username"]',
    passwordSelector: 'input[name="password"]',
    loginButtonSelector: 'button[type="submit"]',
    loginSuccessSelector: '#profileButton > [routerlink="/MyProfile/Overview"]',
    badCredentialsSelector: '#soco-alert .message',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    billsPage: 'https://customerservice2.southerncompany.com/Billing/BillHistory',
    billLinkSelector: 'a[title="View Paper Bill"]',
    noBillsFoundSelector: 'p.no-records',
    accountsItemInListSelector: '.ng-option:not(.ng-option-selected) .acct-num-nav',
    accountSelectedLabel: '.navbar-main .ng-value-container .dd-acct-num',
    tableRowSelector: '[kendogridlogicalrow]',
    downloadedFileName: 'Bill.PDF',
    accountsDropDownTrigger: '.ng-select-container',
    billsHistoryApiPath: '/api/Billing/getHistory'
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts} = await getAccounts(192, {dateThreshold: 25});
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        const baseError = {
            utility_company_scraper_id: 17, //TODO update this
            online_access_username: loginDetails.online_access_username,
        }
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        try {
            const page = await browserHelper.getPage();
            await page.setViewport({width: 1920, height: 1080, deviceScaleFactor: 2});
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            debug("Error scrapping account: ", loginDetails.online_access_username, err)
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(page, account) {

    try {
        debug(`[${loginDetails.online_access_username}] Going to bills page..`);
        await page.goto(dashboardSelectors.billsPage);
    } catch (err) {
        debug(`[${loginDetails.online_access_username}] ignoring load errors`);
    }

    let accounts = await getAccountsListFromSelectDiv(page, account);
    console.log("Accounts before filter:", accounts)
    console.log("Accounts FROM LOGIN:", account.acct_nums)
    accounts = accounts.filter(acc => account.acct_nums.includes(acc.accountNumberWithDash))

    debug(`[${loginDetails.online_access_username}] Found ${accounts.length} accounts:`, JSON.stringify(accounts));

    for (let i = 0; i < accounts.length; i++) {
        await scrapeAccount(page, accounts[i]);
        await randomSleepDuration(debug)
    }
}

async function scrapeAccount(page, account) {

    debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Scraping account...`);
    try {
        await selectAccount(page, account);

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Account loaded account...`);

        const firstBill = await getfirstBill(page, account);
        if (!firstBill) {
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}] No bills found...`);
            return;
        }
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Found first bill...`);
        const billDate = await firstBill.$eval('td:nth-child(2)', element => element?.textContent.trim().replace(/(\d{2})\/(\d{2})\/(\d{4})/, "$3$1$2"));
        const billFileName = `${vendor}_${account.accountNumber}_${billDate}.pdf`;

        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

        // click on anchor tag to download bill
        await firstBill.$eval(dashboardSelectors.billLinkSelector, element => element.click());
        await waitUntilFilesExist(browserHelper.__downloadPath, [dashboardSelectors.downloadedFileName]);
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] renaming file`, dashboardSelectors.downloadedFileName, 'to', billFileName);
        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, billFileName, dashboardSelectors.downloadedFileName);
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Bill downloaded...`, billFileName);
    } catch (err) {
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Error scraping account...`, err);
    }
    await browserHelper.closeAboutBlankPages();
}

async function selectAccount(page, account) {

    debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Selecting account...`);

    const selectedAccount = await page.evaluate((accountSelectedLabel) => {
        return document.querySelector(accountSelectedLabel).innerText.trim();
    }, dashboardSelectors.accountSelectedLabel)

    if (selectedAccount === account.accountNumberWithDash) {
        return debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Account already selected...`);
    }

    // trigger displaying accounts > open
    await page.evaluate((accountsDropDownTrigger) => {
        var element = document.querySelector(accountsDropDownTrigger);
        element.dispatchEvent(new Event('mousedown'));
    }, dashboardSelectors.accountsDropDownTrigger);

    await randomSleepDuration(debug, 5, 6);
    const element = await browserHelper.getElementByTextContent(account.accountNumberWithDash, '.ng-option:not(.ng-option-selected)');

    debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Selecting account...`, account.accountNumberWithDash);
    // select account and wait for selection to apply
    await Promise.all([
        await element.click(),
        await page.waitForResponse((response) => response.url().includes(dashboardSelectors.billsHistoryApiPath) && response.request().method() === 'GET' && response.status() === 200, {timeout: 60000})
    ]);

    await randomSleepDuration(debug, 5, 6);
}

async function getAccountsListFromSelectDiv(page) {
    debug(`[${loginDetails.online_access_username}] Getting accounts list..`);

    await page.waitForSelector(dashboardSelectors.accountsDropDownTrigger);

    // trigger displaying accounts > open
    await page.evaluate((accountsDropDownTrigger) => {
        var element = document.querySelector(accountsDropDownTrigger);
        element.dispatchEvent(new Event('mousedown'));
    }, dashboardSelectors.accountsDropDownTrigger);

    const accounts = await page.evaluate((selectSelector) => {
        let accounts = document.querySelectorAll(selectSelector);
        accounts = Array.from(accounts);
        return accounts.map(function (account) {
            return {
                accountNumber: account.innerText.replace('-', '').trim(),
                accountNumberWithDash: account.innerText.trim()
            };
        });
    }, dashboardSelectors.accountsItemInListSelector);

    // trigger displaying accounts > close
    await page.evaluate((accountsDropDownTrigger) => {
        var element = document.querySelector(accountsDropDownTrigger);
        element.dispatchEvent(new Event('mousedown'));
    }, dashboardSelectors.accountsDropDownTrigger);

    accounts.pop();
    return accounts;
}

async function getfirstBill(page, account) {

    let lastBill = await browserHelper.getElementByTextContent('Bill', dashboardSelectors.tableRowSelector);
    if (lastBill) {
        return lastBill;
    }

    const maxYearsBack = 5;
    let yearsIteration = 1

    while (yearsIteration < maxYearsBack) {

        let fromDate = await page.evaluate(() => $('#FromDate').val());
        let toDate = await page.evaluate(() => $('#ToDate').val());
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] No bills found from ${fromDate} to ${toDate} => translating dates interval...`);

        const newFromDate = fromDate.replace(/(\d{2})\/(\d{2})\/(\d{2})/, "$1/$2/" + (parseInt(fromDate.slice(-2)) - 1))
        const newToDate = toDate.replace(/(\d{2})\/(\d{2})\/(\d{2})/, "$1/$2/" + (parseInt(toDate.slice(-2)) - 1))
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] New dates interval: ${newFromDate} to ${newToDate}...`);

        await page.evaluate(function (newFromDate, newToDate) {
            // updating fromDate model
            $('#FromDate').val(newFromDate);
            document.querySelector('#FromDate').dispatchEvent(new Event('change'))
            // updating ToDate model
            $('#ToDate').val(newToDate);
            document.querySelector('#ToDate').dispatchEvent(new Event('change'))
        }, newFromDate, newToDate);


        const [response,] = await Promise.all([
            page.waitForResponse((response) => response.url().includes(dashboardSelectors.billsHistoryApiPath) && response.request().method() === 'GET' && response.status() === 200),
            page.click('form button[type="submit"]')
        ]);

        const json = await response.json();
        if (json.Data?.find(bill => bill.Description?.match(/Bill/i))) {
            await page.waitForSelector(dashboardSelectors.tableRowSelector);
            lastBill = await browserHelper.getElementByTextContent('Bill', dashboardSelectors.tableRowSelector);
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Found bill...`);
            break;
        }
        yearsIteration++;
        await randomSleepDuration(debug, 5, 6);
    }
    return lastBill;
}

main()
