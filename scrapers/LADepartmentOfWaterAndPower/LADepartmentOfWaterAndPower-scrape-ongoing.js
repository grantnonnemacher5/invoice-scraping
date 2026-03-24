require("dotenv").config()
const debug = require('debug')('ep-scraper:ladepartmentofwaterandpower');
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");
const path = require('path');
const fs = require('fs').promises;

const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts, waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
    filesExist
} = require("../../helpers/scraperHelpers");
const {formatDateToYYYYMMDD} = require("../../helpers/dateHelpers")

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    scraperId: 9, // TODO update this
    defaultTimeout: 60 * 1000,
    __requiresStealth: true,
    __requiresRecaptchaSolver: true,
}

const dashboardSelectors = {
    downloadBillAnchorSelector: '.af_commandImageLink',
    latestBillSelector: '.tableHorLine.af_panelGroupLayout',
    billDateSelector: '.af_commandImageLink_text',
    accountBillsUrl: 'https://myaccount.ladwp.com/ladwp/faces/BillHistory',
    accountSummarySelector: 'td .myAccountWidth.af_panelGroupLayout',
    billsNotificationsTabSelector: '[title="Bill & Notification History"]',
    accountItemSelector: '[title="Click here to view your account summary"] .af_commandImageLink_text',
    accountsListingRecaptchaSubmitSelector: '.af_commandImageLink [src*="images/ok.png"]',
    originalAccountNumberSelector: '.accountsummaryscanAccountnum',
}

let loginDetails = {
    loginUrl: 'https://myaccount.ladwp.com/ladwp/faces/AccountSummary',
    usernameSelector: 'input[name="userid"]',
    passwordSelector: 'input[name="password"]',
    loginButtonSelector: 'input[title="Click here to log in"]',
    loginSuccessSelector: ['a[title="Account Summary"]', dashboardSelectors.billsNotificationsTabSelector].join(),
    badCredentialsSelector: 'td div[style*="color: #f00"]',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const tempDirs = [];

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    browserHelper.submitFormPromise = overrideSubmitFormPromise

    const {uniqueAccounts, acctNums} = await getAccounts(452);

    for (const account of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: 9, // TODO update this
            online_access_username: account.online_access_username
        }
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, loginDetails, acctNums);
        } catch (err) {
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
            await savePuppeteerError(baseError, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        await randomSleepDuration(debug);
    }

    await browserHelper.closeBrowser();
    await finalCleanup();
    process.exit();
}

async function scrapeGlobalAccount(page, loginDetails, acctNums) {

    const rateLimited = await browserHelper.getElementByTextContent("has reached too many sessions.", 'td td td td')
    if (rateLimited) {
        await browserHelper.debugCurrentPage("rateLimited")
        const text = await page.evaluate(el => el.textContent?.trim(), rateLimited);
        debug(`[${loginDetails.online_access_username}]: rate limited!`, text);
        return;
    }

    if (await page.$(dashboardSelectors.accountsListingRecaptchaSubmitSelector)) {
        debug(`[${loginDetails.online_access_username}]: new recaptcha found! Solving...`);
        await page.solveRecaptchas();
        await page.click(dashboardSelectors.accountsListingRecaptchaSubmitSelector);
    }

    await page.waitForSelector(dashboardSelectors.accountItemSelector);

    debug(`[${loginDetails.online_access_username}]: get all available accounts numbers`);

    const accounts = await getAllAccounts(page);

    debug(`[${loginDetails.online_access_username}]: accounts`, accounts.length, JSON.stringify(accounts));

    // Track the previous account's real (original) account number across iterations so
    // that waitForFunction in openAccountBillsNotificationsPage can wait for a value
    // that is genuinely different — not just "any non-empty string".
    let lastOriginalAccountNumber = null;

    for (let i = 0; i < accounts.length; i++) {

        const account = accounts[i];

        debug(`[${loginDetails.online_access_username}]: START scraping account ${i + 1} of ${accounts.length} | ${JSON.stringify(account)}`);

        await scrapeAccount(page, account, lastOriginalAccountNumber);

        // Carry the resolved original number forward so the NEXT account's
        // waitForFunction knows what value to exclude.
        lastOriginalAccountNumber = account.originalAccountNumber || null;

        debug(`[${loginDetails.online_access_username}]: END scraping account ${i + 1} of ${accounts.length} | ${JSON.stringify(account)}`);

        await randomSleepDuration(debug, 5, 6);

    }

}

async function scrapeAccount(page, account, previousOriginalAccountNumber = null) {

    try {


        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: getting latest bill`);

        await openAccountBillsNotificationsPage(page, account, previousOriginalAccountNumber);

        const latestBill = await page.$(dashboardSelectors.latestBillSelector);

        if (!latestBill) {
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: No bills found`);
            return;
        }

        const billDateRaw = await latestBill.$eval(dashboardSelectors.billDateSelector, el => el.innerText.trim());
        const billDate = formatDateToYYYYMMDD(billDateRaw);
        const accountNumberForFile = account.originalAccountNumber || account.accountNumber;
        const billFileName = `${vendor}_${accountNumberForFile}_${billDate}.pdf`;

        // Optional validation if selector is available on bill page; catch if not
        try {
            const currentAccountNumber = await page.$eval(dashboardSelectors.originalAccountNumberSelector, el => el.textContent?.trim(), { timeout: 5000 });
            if (currentAccountNumber && currentAccountNumber !== accountNumberForFile) {
                debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Account number mismatch on bill page! Expected: ${accountNumberForFile}, Found: ${currentAccountNumber}`);
                throw new Error(`Account number mismatch on bill page`);
            }
        } catch (err) {
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Could not validate account number on bill page (selector may not exist): ${err.message}`);
        }

        await downloadBill(account, latestBill, billFileName, browserHelper.page);
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Finished downloading bill: ${billFileName}`);

    } catch (err) {
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Error scraping account`, err);
    }
}

async function getAllAccounts(page) {
    return page.evaluate((selector) => {
        const accountsList = Array.from(document.querySelectorAll(selector));
        return accountsList.map((account) => {
            return {
                accountNumber: account.innerText.trim(),
            }
        });
    }, dashboardSelectors.accountItemSelector)
}

async function overrideSubmitFormPromise(loginButtonSelector) {
    if (this.__isRecaptchaSolverEnabled) {
        this.__debug("Solving recaptcha...");
        await this.page.solveRecaptchas();
        this.__debug("Solving recaptcha... OK");
    }
    await Promise.all([
        this.page.waitForNavigation({waitUntil: 'networkidle0'}),
        this.elementClickUsingEvaluate(loginButtonSelector)
    ]);
}

async function openAccountBillsNotificationsPage(page, account, previousOriginalAccountNumber = null) {

    // open accounts list and select account having accountNumber
    const selectedAccountSelector = `select[title="${account.accountNumber}"]`;
    const maxAttempts = 10;
    let attempts_ = 0;

    // Always navigate to the account list and explicitly select this account at least once.
    // We use while(true) with a safe post-body break check instead of do...while so that
    // page.$() in the continuation condition is guarded against CDP "Cannot find context"
    // errors that can occur when ADF navigates and temporarily destroys the JS context.
    while (true) {
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: opening Account Bill page`, attempts_ + 1);
        attempts_++;
        try {
            await page.goto(loginDetails.loginUrl, {waitUntil: 'load'});
            await page.waitForSelector(dashboardSelectors.accountItemSelector);
            await randomSleepDuration(debug, 2, 3)

            const element = await browserHelper.getElementByTextContent(account.accountNumber, dashboardSelectors.accountItemSelector)
            await element.click();
            await randomSleepDuration(debug, 1, 2)
            await page.waitForSelector(selectedAccountSelector);

            // Wait for ADF partial-page refresh to update the account number in the DOM.
            // We poll until the text is non-empty AND different from the PREVIOUS account's
            // originalAccountNumber (passed in from the caller). This is critical: a plain
            // "wait for any non-empty value" could resolve on a stale ADF DOM value that
            // briefly appears before the real data for this account loads.
            let originalAccountNumber;
            try {
                await page.waitForFunction(
                    (selector, previous) => {
                        const el = document.querySelector(selector);
                        const val = el?.textContent?.trim();
                        return val !== '' && val != null && val !== previous;
                    },
                    { timeout: 15000 },
                    dashboardSelectors.originalAccountNumberSelector,
                    previousOriginalAccountNumber  // the previous account's resolved real number
                );
                originalAccountNumber = await page.$eval(dashboardSelectors.originalAccountNumberSelector, el => el.textContent?.trim());
            } catch (err) {
                // Timeout (or element missing): read whatever is currently in the DOM.
                // This handles the edge case where the current account's real number
                // happens to equal the previous account's real number.
                debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: waitForFunction timed out (${err.message}); reading current value.`);
                try {
                    originalAccountNumber = await page.$eval(dashboardSelectors.originalAccountNumberSelector, el => el.textContent?.trim());
                    if (!originalAccountNumber) originalAccountNumber = account.accountNumber;
                } catch (_) {
                    originalAccountNumber = account.accountNumber;
                }
            }

            if (account.accountNumber !== originalAccountNumber) {
                debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: FYI, Account number [${originalAccountNumber}] was renamed to [${account.accountNumber}] by the user!`);
                account.originalAccountNumber = originalAccountNumber;
            } else {
                account.originalAccountNumber = originalAccountNumber; // Always set to ensure consistency
            }

            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Account Summary page loaded`);
        } catch (e) {
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Error loading Account Summary page`, e.message);
        }

        // Safely check if selection succeeded — page.$() can throw after a navigation.
        let selectedOk = false;
        try { selectedOk = !!(await page.$(selectedAccountSelector)); } catch (_) { selectedOk = false; }
        if (selectedOk || attempts_ >= maxAttempts) break;
    }
    await page.waitForSelector(selectedAccountSelector);

    // open bills notifications page (account is already selected)
    // We loop until we confirm we are on the correct account's BillHistory page.
    // A bare URL check is insufficient — error-recovery gotos can land on a different
    // account's BillHistory, so we also verify selectedAccountSelector is present.
    //
    // Important: page.$() can itself throw a CDP "Cannot find context" error when the page
    // has just navigated and the execution context is temporarily gone. All page.$() calls
    // inside this loop must be guarded with their own try/catch to prevent the error from
    // escaping to scrapeAccount's outer catch.
    let attempts = 0;
    while (attempts < maxAttempts) {
        // Safely check whether we're already on the correct BillHistory page.
        let onCorrectPage = false;
        try {
            onCorrectPage = page.url().includes(dashboardSelectors.accountBillsUrl)
                && !!(await page.$(selectedAccountSelector));
        } catch (_) {
            // CDP context temporarily lost — treat as not on correct page and retry.
            onCorrectPage = false;
        }
        if (onCorrectPage) break;

        attempts++;
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: opening Bill & Notification History page`, attempts + 1);

        try {
            // If we're on the wrong account's page, re-navigate and re-select first.
            let hasCorrectAccount = false;
            try { hasCorrectAccount = !!(await page.$(selectedAccountSelector)); } catch (_) {}

            if (!hasCorrectAccount) {
                debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: wrong account detected in bills loop — re-selecting account`);
                await page.goto(loginDetails.loginUrl, {waitUntil: 'load'});
                await page.waitForSelector(dashboardSelectors.accountItemSelector);
                await randomSleepDuration(debug, 1, 2);
                const reSelectEl = await browserHelper.getElementByTextContent(account.accountNumber, dashboardSelectors.accountItemSelector);
                await reSelectEl.click();
                await page.waitForSelector(selectedAccountSelector);
            }

            await browserHelper.clickAndBypassProtocolTimeoutErrorIfNeeded(dashboardSelectors.billsNotificationsTabSelector);
        } catch (e) {
            await randomSleepDuration(debug, 1, 2)
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: opening Bill & Notification History page button clicked`);
            if (e.message.includes('(DOM.describeNode): Cannot find context with specified id')) {
                debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Cannot find context with specified id caught!, Retrying..`, attempts + 1);
                await page.goto(dashboardSelectors.accountBillsUrl);
                await page.waitForSelector(dashboardSelectors.billsNotificationsTabSelector)
            } else {
                throw e;
            }
        }
        await randomSleepDuration(debug, 1, 2)
    }

    debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Bill & Notification History page loaded!`);
}

async function downloadBill(account, latestBill, targetFileName, page) {
    const downloadPath = browserHelper.__downloadPath;
    const uniqueDownloadDir = path.join(downloadPath, `temp_${Date.now()}_${account.accountNumber}`);
    tempDirs.push(uniqueDownloadDir);
    const finalFilePath = path.join(downloadPath, targetFileName);

    // Create a unique temp directory for this download
    await fs.mkdir(uniqueDownloadDir, { recursive: true });

    // Get the page’s CDP session to control downloads
    const client = await page.target().createCDPSession();
    await client.send('Page.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: uniqueDownloadDir,
    });

    debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Starting download for ${targetFileName}`);
    await latestBill.$eval(dashboardSelectors.downloadBillAnchorSelector, el => el.click());

    const downloadedFile = await waitForDownload(uniqueDownloadDir, 120000);
    if (!downloadedFile) {
        throw new Error(`Download failed or timed out for ${targetFileName}`);
    }

    await fs.rename(downloadedFile, finalFilePath);
    debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Downloaded and renamed to ${targetFileName}`);

}

async function waitForDownload(dir, timeout) {
    const startTime = Date.now();
    while (Date.now() - startTime < timeout) {
        const files = await fs.readdir(dir);
        const downloaded = files.find(file => !file.startsWith('.') && file !== 'desktop.ini'); // Ignore system files
        if (downloaded) {
            return path.join(dir, downloaded);
        }
        await randomSleepDuration(debug, 1, 1);
    }
    return null;
}

async function finalCleanup() {
    const maxRetries = 5;
    const retryDelay = 2000; // 2 seconds

    for (const dir of tempDirs) {
        let attempts = 0;
        while (attempts < maxRetries) {
            try {
                // Check if directory still exists
                if (await fs.access(dir).then(() => true).catch(() => false)) {
                    await fs.rm(dir, { recursive: true, force: true });
                    debug(`Final cleanup: Successfully deleted ${dir}`);
                }
                break; // Success, move to next directory
            } catch (e) {
                attempts++;
                if (e.code === 'EPERM' && attempts < maxRetries) {
                    debug(`Final cleanup: EPERM on ${dir}, retrying (${attempts}/${maxRetries}) after delay`);
                    await new Promise(resolve => setTimeout(resolve, retryDelay));
                } else {
                    console.error(`Final cleanup: Failed to delete ${dir} after ${attempts} attempts: ${e}`);
                    break; // Give up on this directory
                }
            }
        }
    }

    // Clear the array after cleanup
    tempDirs.length = 0;
}

main()