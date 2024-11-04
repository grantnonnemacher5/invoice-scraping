require("dotenv").config()
const debug = require('debug')('ep-scraper:consumersenergy');
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    getAccounts, ensureFileIsSavedWithCorrectName, deleteFilesWithoutPrefix
} = require("../../helpers/scraperHelpers");
const {formatDateToYYYYMMDD} = require("../../helpers/dateHelpers")

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    args: ['--start-maximized'],
    scraperId: 17, //TODO update this
}

let loginDetails = {
    loginUrl: 'https://www.consumersenergy.com/login',
    usernameSelector: 'input[name="identifier"]',
    selectPasswordAuth: '[aria-label="Select Password."]', // they have a two steps login process (users can select password or 2FA, and we choose password by default)
    passwordSelector: 'input[name="credentials.passcode"]',
    loginButtonSelector: '.button-primary[data-category="Login"]',
    loginSuccessSelector: '[data-logout-url="/logout"]',
    badCredentialsSelector: ".okta-form-infobox-error span:not(.icon)",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    billsPage: 'https://www.consumersenergy.com/customer/account/account-history',
    accountsDropDownSelector: '#selectedAccount option',
    singleAccountSelector: '.wp-account-selector p',
    firstBillSelector: 'tr.ctrl-history-bill-row',
    billLinkSelector: '#viewPdfAccountHistory',
    downloadedFileName: 'GetBillFile.pdf',
    billsHistoryApiPath: '/GetBillingHistory?',
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts} = await getAccounts(51, {dateThreshold: 29});
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        const baseError = {
            utility_company_scraper_id: 17, //TODO update this
            online_access_username: loginDetails.online_access_username,
        }
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        try {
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

    await openBillsPage(page);
    let accounts = await getAccountsListFromSelectDiv(page, account);
    accounts = accounts.filter(acct => account.acct_nums.some(num => acct.accountNumber.includes(num.replace(/\s/g, ""))))

    debug(`[${loginDetails.online_access_username}] Found ${accounts.length} accounts:`, JSON.stringify(accounts));

    for (let i = 0; i < accounts.length; i++) {
        try {
            await selectAccount(page, accounts[i]);
            await scrapeAccount(page, accounts[i]);
            await randomSleepDuration(debug)
        } catch (e) {
            debug(`[${loginDetails.online_access_username}][${accounts[i].accountNumber}] Error scraping account:`, e);
        }
    }
}

async function scrapeAccount(page, account) {
    debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Scraping account...`);
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)

    try {
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Account loaded...`);

        if (!(await page.$(dashboardSelectors.firstBillSelector))) {
            return debug(`[${loginDetails.online_access_username}][${account.accountNumber}] No bills found...`);
        }

        const firstBill = await page.$(dashboardSelectors.firstBillSelector);
        const billDateRaw = await firstBill.$eval('td:nth-child(1)', element => element?.textContent.trim());
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] first bill date raw`, billDateRaw);
        const billDate = formatDateToYYYYMMDD(billDateRaw);

        const anchor = await firstBill.$(dashboardSelectors.billLinkSelector);
        const documentNumber = await anchor.evaluate(el => el.getAttribute('data-doc-number'));
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] first bill information`, "billDate", billDate, "documentNumber", documentNumber);
        const billFileName = `${vendor}_${account.accountNumber}_${billDate}_${documentNumber}.pdf`;
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Downloading bill...`, billFileName);

        await anchor.click();
        await waitUntilFilesExist(browserHelper.__downloadPath, [dashboardSelectors.downloadedFileName]);
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] renaming file`, dashboardSelectors.downloadedFileName, 'to', billFileName);
        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, billFileName, dashboardSelectors.downloadedFileName);
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Bill downloaded...`, billFileName);
    } catch (err) {
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Error scraping account...`, err);
    }
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)

}

async function getAccountsListFromSelectDiv(page) {
    try {
        let accounts = await page.evaluate((accountsDropDownSelector) => {
            const accountsList = Array.from(document.querySelectorAll(accountsDropDownSelector));
            return accountsList.map((account) => {
                return {
                    isSelected: account.hasAttribute('selected'),
                    accountNumber: account.getAttribute('value'),
                }
            });
        }, dashboardSelectors.accountsDropDownSelector);

        if (accounts.length) {
            debug(`[${loginDetails.online_access_username}] found multi accounts...`);
        }

        // if there's only a single account, the UI is different so we need to handle it differently (example credentials: "CHCMICELE" // "mic*****")
        if (!accounts.length && await page.$('.wp-account-selector p')) {
            debug(`[${loginDetails.online_access_username}] Found single account...`);
            accounts = await page.evaluate((singleAccountAvailable) => {
                return [{
                    isSelected: true,
                    accountNumber: document.querySelector(singleAccountAvailable).textContent.trim().split('#').pop().trim(),
                }]
            }, dashboardSelectors.singleAccountSelector)
        }

        return accounts;
    } catch (e) {
        debug(`[${loginDetails.online_access_username}]: Error getting accounts!`, e);
        return []
    }
}

async function openBillsPage(page) {
    try {
        debug(`[${loginDetails.online_access_username}] Going to bills page..`);
        await Promise.all([
            page.goto(dashboardSelectors.billsPage, {waitUntil: 'domcontentloaded'}),
            page.waitForResponse(response => response.url().includes(dashboardSelectors.billsHistoryApiPath))
        ])
    } catch (err) {
        debug(`[${loginDetails.online_access_username}] ignoring load errors`);
    }
    debug(`[${loginDetails.online_access_username}] bills page loaded..`);
}

async function selectAccount(page, account) {

    debug(`[${loginDetails.online_access_username}] Selecting account: ${account.accountNumber}`);

    // check if already selected
    if (account.isSelected) {
        return debug(`[${loginDetails.online_access_username}] Account already selected: ${account.accountNumber}`);
    }

    // remove selected attribute from all options, set new account as selected and trigger a form change
    await Promise.all([
        page.evaluate((accountsDropDownSelector, accountNumber) => {
            const accountsList = Array.from(document.querySelectorAll(accountsDropDownSelector));
            accountsList.forEach((account) => {
                account.removeAttribute('selected');
            });
            document.querySelector(`${accountsDropDownSelector}[value="${accountNumber}"]`).setAttribute('selected', 'selected');
            document.querySelector('#selectedAccount').dispatchEvent(new Event('change'));
        }, dashboardSelectors.accountsDropDownSelector, account.accountNumber),
        page.waitForResponse(response => response.url().includes(dashboardSelectors.billsHistoryApiPath))
    ])

    debug(`[${loginDetails.online_access_username}] Account selected: ${account.accountNumber}`);
}


main()
