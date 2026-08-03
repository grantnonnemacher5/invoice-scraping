require("dotenv").config()
const debug = require('debug')('ep-scraper:eversource');
const fsPromise = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const {
    getCompanyNameFromFile,
    ensureFolderExists,
    ensureFileIsSavedWithCorrectName,
    deleteFilesWithoutPrefix,
    randomSleepDuration,
    getAccounts,
} = require("../../helpers/scraperHelpers");
const {savePuppeteerError} = require("../../helpers/errorHelpers")

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    args: [ '--start-maximized'],
    scraperId: 17, //TODO update this
    // headless: false
}

const askForMfaLaterSelector = '#dt-mfa-askmeagainlater';
const signOutSelector = '[aria-label="sign out"]';

let loginDetails = {
    loginUrl: 'https://www.eversource.com/security/account/login?ReturnUrl=/cg/customer/accountoverview',
    usernameSelector: 'input[aria-label*="Email or Username"]',
    passwordSelector: "#password",
    loginButtonSelector: 'button#signIn',
    loginSuccessSelector: [askForMfaLaterSelector, signOutSelector].join(),
    signOutSelector,
    askForMfaLaterSelector,
    badCredentialsSelector: ".c-form-error-message p",
    invalidFormDataEntered: ".bx--form-requirement",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    billsPageUrlInitial: 'https://www.eversource.com/content/residential/account-billing/past-bills-payments',
    billsPageUrlFinal: 'https://secure8.i-doxs.net/Eversource/Secure/AccountHistory.aspx',
    downloadedFileName: 'document-0.pdf',
    downloadLastBillSelector: '#main_lvAccountHistory_LinkButton1_0',
    billDUeDateSelector: '#main_lvAccountHistory_lblDate_0',
    accountsDropDownSelector: '#main_divAccount .dropdown-menu.open',
    accountItemPlaceholder: '#main_divAccount .dropdown-menu.open [data-original-index="__ACCOUNT_INDEX__"] a',
    billFilterSelector: '[aria-labelledby="SelectButton2"] li:nth-child(2) a',
    applyFiltersButtonSelector: '#main_lnkApply',
    startDateSelector: '#main_txtStartDate',
    endDateSelector: '#main_txtEndDate',
    maxYearsBack: 3,
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

const EXCLUDED_WEBSITES = ["https://login.resourceadvisor.schneider-electric.com/app/login"]

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts} = await getAccounts(155, {EXCLUDED_WEBSITES});
    for (let account of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: 45, // TODO update this ID
            online_access_username: account.online_access_username,
        }

        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            await handlePotential2FAPopUp(browserHelper.page);
            // Force Chrome to treat application/pdf responses as downloads instead
            // of rendering them in the built-in viewer. Without this, the i-doxs
            // PDF response was being rendered in-tab and Chrome never fired a
            // download event, so the file never landed in __downloadPath.
            await browserHelper.forceDownloadResponses();
            debug(`[${loginDetails.online_access_username}] forceDownloadResponses armed on main page`);
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function handlePotential2FAPopUp(page) {
    if (await page.$(loginDetails.askForMfaLaterSelector)) {
        await page.click(loginDetails.askForMfaLaterSelector);
    }
    await page.waitForSelector(loginDetails.signOutSelector);
}

async function getAllAccounts(page) {
    try {
        return await page.evaluate((accountsDropDownSelector) => {
            const accountsList = Array.from(document.querySelector(accountsDropDownSelector).querySelectorAll('li'));
            return accountsList.map((account, index) => {
                return {
                    accountNumber: account.textContent.trim(),
                    originalIndex: account.getAttribute('data-original-index')
                }
            }).filter(account => !account.accountNumber.match(/all/i));
        }, dashboardSelectors.accountsDropDownSelector);
    } catch (e) {
        debug(`[${loginDetails.online_access_username}]: Error getting accounts!`, e);
        return []
    }
}

async function scrapeGlobalAccount(page, account) {

    await page.goto(dashboardSelectors.billsPageUrlInitial);
    await page.waitForSelector(dashboardSelectors.accountsDropDownSelector);
    console.log
    let accounts = await getAllAccounts(page)
    console.log("Before filter:", accounts.length)
    console.log("Accounts from web site:", accounts)
    console.log("Accounts from db:", account.acct_nums)

    const cleanedDbAccountNumbers = account.acct_nums.map(an => an.replace(/\s/g, ""));
    accounts = accounts.filter(acc => cleanedDbAccountNumbers.includes(acc.accountNumber.split(' ')[0]));
    console.log("AFter filter:", accounts.length)
    debug(`[${loginDetails.online_access_username}]: Found ${accounts.length} accounts`, JSON.stringify(accounts));

    for (let i = 0; i < accounts.length; i++) {
        await selectAccount(page, accounts[i]);
        await scrapeAccount(page, accounts[i]);
        await randomSleepDuration(debug)
    }
}

async function scrapeAccount(page, account) {
    debug(`[${loginDetails.online_access_username}][${account.accountNumber}] scraping account...`);
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
    let dateTranslationAttempts = 0;
    try {
        // try to find the last bill one year at a time
        while (true) {
            if ((await page.$(dashboardSelectors.downloadLastBillSelector)) || dateTranslationAttempts < dashboardSelectors.maxYearsBack) {
                break;
            }
            await translateDateRangeOneYearBack(page);
        }

        if (!(await page.$(dashboardSelectors.downloadLastBillSelector))) {
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}] No bills found for this account!`);
            return;
        }
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] parsing bill date...`);
        const billDate = await page.evaluate((billDUeDateSelector) => {
            return document.querySelector(billDUeDateSelector).textContent.trim().replace(/(\d{2})\/(\d{2})\/(\d{4})/, '$3$1$2');
        }, dashboardSelectors.billDUeDateSelector);
        const billFileName = `${vendor}_${account.accountNumber.split(' ')[0]}_${billDate}.pdf`;

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] starting download ...`, billFileName);

        // Observability: log any popup/new-tab Chrome opens during the click.
        // If the PDF actually lands in a new tab (rather than the same tab),
        // forceDownloadResponses won't apply to it and we'll see the popup
        // here — that tells us to switch to captureNextPopupUrl + downloadUrlToFile.
        const browser = await browserHelper.getBrowserInstance();
        const popupLog = [];
        const onTargetCreated = (t) => {
            if (t.type() !== 'page') return;
            const url = t.url() || '(empty)';
            popupLog.push({url, time: Date.now()});
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}] popup target created: ${url}`);
        };
        browser.on('targetcreated', onTargetCreated);

        const filesBefore = await fsPromise.readdir(browserHelper.__downloadPath);
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] downloadPath=${browserHelper.__downloadPath} contents before click: ${filesBefore.join(', ') || '(empty)'}`);

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] arming expectDownload (120s)...`);
        const downloadPromise = browserHelper.expectDownload(120000).catch(e => {
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}] expectDownload settled with error: ${e.message}`);
            return null;
        });

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] clicking download button (${dashboardSelectors.downloadLastBillSelector})...`);
        await page.click(dashboardSelectors.downloadLastBillSelector);
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] click dispatched, waiting for native download event...`);

        const suggestedFilename = await downloadPromise;
        browser.off('targetcreated', onTargetCreated);

        const filesAfter = await fsPromise.readdir(browserHelper.__downloadPath);
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] downloadPath contents after wait: ${filesAfter.join(', ') || '(empty)'}`);
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] popups observed during download: ${JSON.stringify(popupLog)}`);

        if (!suggestedFilename) {
            throw new Error(
                `Download never completed for account ${account.accountNumber}. ` +
                `dirContents=[${filesAfter.join(',') || '(empty)'}] popups=${JSON.stringify(popupLog)}`
            );
        }
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] download finished, suggestedFilename=${suggestedFilename}`);

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] renaming ${suggestedFilename} -> ${billFileName}`);
        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, billFileName, suggestedFilename);
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Bill downloaded...`, billFileName);

    } catch (e) {
        debug(`[${loginDetails.online_access_username}]][${account.accountNumber}] Error scraping account`, e);
    }

    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
}

async function makeSureWeAreOnAccountsHistoryPage(page) {
    // if we're not on the account history page, go to it
    if (!(await page.$(dashboardSelectors.accountsDropDownSelector))) {
        await page.goto(dashboardSelectors.billsPageUrlFinal);
        await page.waitForSelector(dashboardSelectors.accountsDropDownSelector);
    }
}

async function filterOnBillsOnly(page) {
    await page.evaluate((billFilterSelector) => {
        document.querySelector(billFilterSelector).click()
    }, dashboardSelectors.billFilterSelector);
}

async function clickAccountNumber(page, account) {
    const accountSelector = dashboardSelectors.accountItemPlaceholder.replace('__ACCOUNT_INDEX__', account.originalIndex);
    await page.evaluate((accountSelector) => {
        document.querySelector(accountSelector).click()
    }, accountSelector);
}

async function selectAccount(page, account) {

    debug(`[${loginDetails.online_access_username}]: Selecting account: ${account.accountNumber}`);

    await makeSureWeAreOnAccountsHistoryPage(page);

    // select bills only
    await filterOnBillsOnly(page);

    // use one year interval
    await setDateIntervalToOneYear(page);

    // click on account by its number
    await clickAccountNumber(page, account);

    // applying above filters
    await applyFilters(page);
    debug(`[${loginDetails.online_access_username}]: Account selected: ${account.accountNumber}`);

}

async function translateDateRangeOneYearBack(page) {
    const endDate = await page.evaluate((startDateSelector) => {
        return document.querySelector(startDateSelector).value;
    }, dashboardSelectors.startDateSelector);
    debug(`[${loginDetails.online_access_username}]: Going back one year: new start date: ${endDate}`);
    await setDateIntervalToOneYear(page, endDate);
    await applyFilters(page);
}

async function applyFilters(page) {
    debug(`[${loginDetails.online_access_username}]: applying filters`);
    await Promise.all(
        [
            page.click(dashboardSelectors.applyFiltersButtonSelector),
            page.waitForNavigation()
        ]
    );
    await randomSleepDuration(debug)
    await page.waitForSelector(loginDetails.signOutSelector);
    debug(`[${loginDetails.online_access_username}]: filters applied`);
}

async function setDateIntervalToOneYear(page, endDate) {
    debug(`[${loginDetails.online_access_username}]: Setting dates interval to one year`);
    await page.evaluate((startDateSelector, endDateSelector, endDate) => {
        if (endDate) {
            document.querySelector(endDateSelector).value = endDate;
        }
        endDate = document.querySelector(endDateSelector).value;
        const dateParts = endDate.split("/");
        const newYear = parseInt(dateParts[2], 10) - 1;
        document.querySelector(startDateSelector).value = `${dateParts[0]}/${dateParts[1]}/${newYear}`;
    }, dashboardSelectors.startDateSelector, dashboardSelectors.endDateSelector, endDate);
    debug(`[${loginDetails.online_access_username}]: Dates interval set to one year`);
}

main()
