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
    headless: false,
    // __requiresStealth: true,
    scraperId: 17, //TODO update this
}

let loginDetails = {
    loginUrl: 'https://www.consumersenergy.com/login',
    usernameSelector: 'input[name="identifier"]',
    selectPasswordAuth: '[aria-label="Select Password."]', // they have a two steps login process (users can select password or 2FA, and we choose password by default)
    passwordSelector: 'input[name="credentials.passcode"]',
    loginButtonSelector: '.button-primary[data-category="Login"],.button-primary[value="Verify"]',
    loginSuccessSelector: '[data-logout-url="/logout"]',
    badCredentialsSelector: ".okta-form-infobox-error span:not(.icon)",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    billsPage: 'https://www.consumersenergy.com/customer/account/account-history',
    accountsDropDownSelector: '.pid-single-accountnumber ul li',
    singleAccountSelector: '.wp-account-selector p',
    firstBillSelector: '.pay-now',
    billLinkSelector: '#viewPdfAccountHistory',
    downloadedFileName: 'GetBillFile.pdf',
    billsHistoryApiPath: '/GetBillingHistory?',
    accountsDropDownButton: '.dropdown-toggle',
    accountsDropDownMenu: '.dropdown-menu',
    accountsDropDownSelector: 'ul.dropdown-filter-list li.dropdown-item',
    downloadLinkSelector: '#downloadPdfAccountHistory',
    downloadedFileName: 'account_history.pdf',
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
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    try {
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Account loaded...`);

        // Wait for the download link to be available after page reload/API update
        await page.waitForSelector(dashboardSelectors.downloadLinkSelector, { visible: true });

        // Generate a deterministic filename using the current date and account number
        const currentDate = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        const billFileName = `${vendor}_${account.accountNumber}_${currentDate}.pdf`;

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Downloading account history...`, billFileName);

        // Click the download link
        await Promise.all([
            page.click(dashboardSelectors.downloadLinkSelector),
            page.waitForResponse(response => response.url().includes('/download') || response.status() === 200), // Adjust to match download trigger if needed
        ]);

        debug("Received response... downloading")

        await randomSleepDuration(debug, 15,20)

        // Dynamically find the newly downloaded PDF file matching the pattern {numbers}.pdf
        const fs = require('fs').promises;
        const path = require('path');
        const downloadDir = browserHelper.__downloadPath;
        const pdfPattern = /^\d+\.pdf$/; // Regular expression for files like 207148129229.pdf
        let downloadedFileName = null;

        // Poll the download directory until a matching file is found
        const maxWaitTime = 30000; // 30 seconds max wait
        const pollInterval = 1000; // Check every 1 second
        const startTime = Date.now();

        while (Date.now() - startTime < maxWaitTime) {
            const files = await fs.readdir(downloadDir);
            const pdfFiles = files.filter(file => pdfPattern.test(file));
            if (pdfFiles.length > 0) {
                // Sort by modification time to get the most recent file
                const fileStats = await Promise.all(
                    pdfFiles.map(async file => ({
                        file,
                        stats: await fs.stat(path.join(downloadDir, file))
                    }))
                );
                fileStats.sort((a, b) => b.stats.mtimeMs - a.stats.mtimeMs);
                downloadedFileName = fileStats[0].file;
                break;
            }
            await new Promise(resolve => setTimeout(resolve, pollInterval));
        }

        if (!downloadedFileName) {
            throw new Error(`No PDF file matching pattern ${pdfPattern} found in ${downloadDir}`);
        }

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Renaming file`, downloadedFileName, 'to', billFileName);
        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, billFileName, downloadedFileName);

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Account history downloaded...`, billFileName);
    } catch (err) {
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Error scraping account...`, err);
    }

    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
}

async function getAccountsListFromSelectDiv(page) {
    try {
        let accounts = await page.evaluate((accountsDropDownSelector) => {
            const accountsList = Array.from(document.querySelectorAll(accountsDropDownSelector));
            return accountsList.map((account) => {
                return {
                    isSelected: account.hasAttribute('selected') || account.classList.contains('selected'),
                    accountNumber: account.getAttribute('data-value'),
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

    // Check if already selected
    const selectedText = await page.evaluate(() => document.querySelector('#selectedAccount')?.textContent.trim());
    if (selectedText.includes(account.accountNumber)) {
        return debug(`[${loginDetails.online_access_username}] Account already selected: ${account.accountNumber}`);
    }

    // Define the dropdown button selector
    const dropdownButtonSelector = '#pidwrapper .dropdown-toggle';

    // Wait for the dropdown button to be visible and interactable
    await page.waitForSelector(dropdownButtonSelector, { visible: true, timeout: 10000 });

    // Forcefully scroll to the element to ensure it’s in view
    await page.evaluate((selector) => {
        const element = document.querySelector(selector);
        if (element) {
            element.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    }, dropdownButtonSelector);

    // Click the dropdown button using JavaScript to bypass potential overlay issues
    await page.evaluate((selector) => {
        const button = document.querySelector(selector);
        if (button) {
            button.click();
        }
    }, dropdownButtonSelector);

    // Wait for the dropdown menu to open (check for aria-expanded or show class)
    await page.waitForSelector('#pidwrapper .dropdown-menu.show', { visible: true, timeout: 10000 });

    // Click the specific account li element
    const accountSelector = `${dashboardSelectors.accountsDropDownSelector}[data-value="${account.accountNumber}"]`;
    await page.waitForSelector(accountSelector, { visible: true, timeout: 10000 });

    // Scroll to the account item and click using JavaScript for reliability
    await page.evaluate((selector) => {
        const element = document.querySelector(selector);
        if (element) {
            element.scrollIntoView({ behavior: 'smooth', block: 'center' });
            element.click();
        }
    }, accountSelector);

    // Wait for the API response and for the dropdown to close
    await Promise.all([
        page.waitForSelector('#pidwrapper .dropdown-menu', { hidden: true, timeout: 10000 })
    ]);

    debug("Selecting account....")
    await randomSleepDuration(debug, 20, 30)


    debug(`[${loginDetails.online_access_username}] Account selected: ${account.accountNumber}`);
}


main()
