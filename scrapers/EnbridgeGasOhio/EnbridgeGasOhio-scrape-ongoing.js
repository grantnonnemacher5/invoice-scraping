require("dotenv").config()
const debug = require('debug')('ep-scraper:enbridgegasohio');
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
    loginUrl: 'https://ocidm.enbridgegas.com/Home/SignIn',
    usernameSelector: '#okta-signin-username',
    passwordSelector: '#okta-signin-password',
    loginButtonSelector: '#okta-signin-submit',
    loginSuccessSelector: 'a[href="/Home/SignOut"]',
    securityQuestionSelector: "#securityQuestion",
    securityQuestionAnswerSelector: "#answer",
    securityQuestionSubmitSelector: "#okta-signin-submit",
    badSecurityQuestionSelector: "#errorDiv p:nth-child(2), div.row.errorMessage p",
    badCredentialsSelector: "#errorDiv p:nth-child(2), div.row.errorMessage p, .okta-form-infobox-error",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
    online_access_security_question_answer: "Olive",
};

const dashboardSelectors = {
    gasAccountSelector: 'a[href="/Manage/MyAccounts"]',
    accountItemSelector: 'tr.account-item .frame-6',
    accountsListSelector: '#ddlAccountDropdownList',
    viewBillSelector: 'a[href*="/Ebill/ViewBill"]',
    eBillNoThanksSelector: '#eBillNoThanksbtn',
    eBillModalSelector: '#eBillModal',
    signOutSelector: 'a[href="/Home/SignOut"]',
    myAccountsSelector: 'a[href="/Manage/MyAccounts"]',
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

async function dismissEbillPopupIfNeeded(page) {
    try {
        const eBillModal = await page.$('#eBillModal');
        if (!eBillModal) return;

        const isVisible = await page.evaluate(() => {
            const modal = document.querySelector('#eBillModal');
            if (!modal) return false;
            const style = window.getComputedStyle(modal);
            return style.display !== 'none' && modal.classList.contains('in');
        });

        if (isVisible) {
            debug("Dismissing eBill popup");
            await page.evaluate(() => document.querySelector('#eBillNoThanksbtn')?.click());
            await randomSleepDuration(debug, 2, 4);
        }
    } catch (e) {
        debug("Error dismissing eBill popup (non-fatal):", e.message);
    }
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);
const EXCLUDED_USERNAMES = ['********']

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    browserHelper.__screenshotDir = await ensureFolderExists(vendor, "logs")
    await ensureFolderExists(vendor)
    const {uniqueAccounts, acctNums} = await getAccounts(38, {EXCLUDED_USERNAMES, dateThreshold: 28});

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
            await clickGasAccount(browserHelper.page);
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
            browserHelper.screenshotLog = []
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

/**
 * After login, we land on the Manage Applications page (ocidm.enbridgegas.com/Manage/ManageApplications).
 * We need to click the "Gas Account" tile to navigate to the My Accounts page,
 * then click the first account to enter the MYA dashboard (mya.enbridgegas.com).
 */
async function clickGasAccount(page) {
    // Wait for the Manage Applications page to load
    await page.waitForSelector(dashboardSelectors.gasAccountSelector, { visible: true, timeout: 30000 });
    debug("Found 'Gas Account' link on Manage Applications page");
    await randomSleepDuration(debug, 2, 5);

    // Click "Gas Account" tile -> navigates to /Manage/MyAccounts
    // Set up navigation promise BEFORE clicking to avoid race condition
    const navToMyAccounts = page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 60000 });
    await browserHelper.elementClickUsingEvaluate(dashboardSelectors.gasAccountSelector);
    await navToMyAccounts;
    debug("Navigated to My Accounts page");
    await randomSleepDuration(debug, 2, 5);

    // Wait for the account items list to load
    await page.waitForSelector(dashboardSelectors.accountItemSelector, { visible: true, timeout: 30000 });
    debug("Account items loaded on My Accounts page");

    // Click the first account item to enter the MYA dashboard (cross-domain: ocidm -> mya)
    // Set up navigation promise BEFORE clicking to catch the cross-domain redirect
    const navToMYA = page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 60000 });
    await page.evaluate((sel) => document.querySelector(sel)?.click(), dashboardSelectors.accountItemSelector);
    await navToMYA;
    debug("Clicked first account, navigated to MYA dashboard at: " + page.url());
    await randomSleepDuration(debug, 2, 5);

    // Dismiss eBill popup if it appears
    await dismissEbillPopupIfNeeded(page);
}

/**
 * Detects where the page ended up and recovers back to the MYA dashboard with the account dropdown.
 * Handles these scenarios:
 *   1. Already on the MYA dashboard — no action needed
 *   2. On the /Ebill/ViewBill PDF page — goBack() to return to dashboard
 *   3. On the "Validate Account" page — click Cancel → lands on MyAccounts list → click an account to re-enter MYA
 *   4. Redirected to sign-in page — re-login and navigate back through the flow
 *   5. On the MyAccounts list (ocidm) — click an account to re-enter MYA
 */
async function ensureOnDashboard(page) {
    const currentUrl = page.url();

    // Scenario 1: Already on the MYA dashboard with the dropdown present
    if (currentUrl.includes('mya.enbridgegas.com') && !currentUrl.includes('/Ebill/') && !currentUrl.includes('/ValidateAccount')) {
        const hasDropdown = await page.$('#ddlAccountDropdownList');
        if (hasDropdown) return;
        debug("On MYA URL but dropdown missing, refreshing...");
        await page.goto('https://mya.enbridgegas.com/', { waitUntil: 'networkidle0', timeout: 60000 });
        await randomSleepDuration(debug, 2, 4);
        const hasDropdownNow = await page.$('#ddlAccountDropdownList');
        if (hasDropdownNow) return;
    }

    // Scenario 2: On the /Ebill/ViewBill PDF response page
    if (currentUrl.includes('/Ebill/')) {
        debug("On Ebill page, going back to dashboard...");
        await page.goBack({ waitUntil: 'networkidle0', timeout: 30000 }).catch(() => {
            debug("goBack() from Ebill timed out");
        });
        await randomSleepDuration(debug, 2, 4);
        const hasDropdown = await page.$('#ddlAccountDropdownList');
        if (hasDropdown) {
            debug("goBack() from Ebill restored dashboard successfully");
            return;
        }
        // goBack didn't work, fall through to full recovery
    }

    // Scenario 3: On "Validate Account" page — click Cancel to get back to MyAccounts list
    if (page.url().includes('/ValidateAccount') || page.url().includes('ValidateAccount')) {
        debug("Detected 'Validate Account' page, clicking Cancel...");
        await handleValidateAccountPage(page);
        // After Cancel, we're on the MyAccounts list — fall through to Scenario 5
    }

    // Scenario 4: Redirected to sign-in page — re-login
    if (page.url().includes('SignIn') || page.url().includes('/Home/SignIn')) {
        debug("Session expired — redirected to sign-in page. Re-logging in...");
        await browserHelper.logIn(loginDetails);
        // After re-login we land on ManageApplications, fall through to navigate from there
    }

    // Scenario 5: On the ManageApplications page — click Gas Account
    if (page.url().includes('/Manage/ManageApplications')) {
        debug("On ManageApplications page, clicking Gas Account...");
        await clickGasAccountTile(page);
        // Now on MyAccounts list, fall through
    }

    // Scenario 5: On the MyAccounts list (ocidm) — click first account to enter MYA
    if (page.url().includes('/Manage/MyAccounts')) {
        debug("On MyAccounts list, clicking first account to enter MYA dashboard...");
        await clickFirstAccountOnList(page);
        const hasDropdown = await page.$('#ddlAccountDropdownList');
        if (hasDropdown) {
            debug("Successfully recovered to MYA dashboard");
            return;
        }
    }

    // Final fallback: navigate directly to MYA
    debug("Final fallback: navigating to mya.enbridgegas.com...");
    await page.goto('https://mya.enbridgegas.com/', { waitUntil: 'networkidle0', timeout: 60000 });
    await randomSleepDuration(debug, 2, 4);
    const finalCheck = await page.$('#ddlAccountDropdownList');
    if (!finalCheck) {
        throw new Error("FATAL: Could not recover to MYA dashboard. Current URL: " + page.url());
    }
}

/**
 * Handle the "Validate Account" page by clicking Cancel.
 * Cancel is an <a class="btn btn-secondary"> linking to ocidm.enbridgegas.com/Manage/MyAccounts.
 */
async function handleValidateAccountPage(page) {
    try {
        const cancelSelector = 'a.btn.btn-secondary';
        await page.waitForSelector(cancelSelector, { visible: true, timeout: 10000 });
        const navPromise = page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 30000 });
        await page.evaluate((sel) => document.querySelector(sel)?.click(), cancelSelector);
        await navPromise;
        debug("Clicked Cancel on Validate Account, now at: " + page.url());
        await randomSleepDuration(debug, 2, 4);
    } catch (e) {
        debug("Failed to click Cancel on Validate Account page:", e.message);
        // Fallback: navigate directly to MyAccounts
        await page.goto('https://ocidm.enbridgegas.com/Manage/MyAccounts', { waitUntil: 'networkidle0', timeout: 60000 });
        await randomSleepDuration(debug, 2, 4);
    }
}

/**
 * On the Manage Applications page, click the "Gas Account" tile.
 */
async function clickGasAccountTile(page) {
    await page.waitForSelector(dashboardSelectors.gasAccountSelector, { visible: true, timeout: 15000 });
    const navPromise = page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 60000 });
    await browserHelper.elementClickUsingEvaluate(dashboardSelectors.gasAccountSelector);
    await navPromise;
    debug("Navigated to My Accounts page from ManageApplications");
    await randomSleepDuration(debug, 2, 4);
}

/**
 * On the MyAccounts list (ocidm.enbridgegas.com/Manage/MyAccounts), click the first account
 * to enter the MYA dashboard.
 */
async function clickFirstAccountOnList(page) {
    await page.waitForSelector(dashboardSelectors.accountItemSelector, { visible: true, timeout: 15000 });
    const navPromise = page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 60000 });
    await page.evaluate((sel) => document.querySelector(sel)?.click(), dashboardSelectors.accountItemSelector);
    await navPromise;
    debug("Clicked first account on list, now at: " + page.url());
    await randomSleepDuration(debug, 2, 5);
    await dismissEbillPopupIfNeeded(page);
}

async function scrapeGlobalAccount(page, account) {
    // Get list of ALL accounts from the dropdown
    await randomSleepDuration(debug);
    const allDropdownAccounts = await getAccountsListFromSelectDiv(page);
    debug(`[${account.online_access_username}]: found ${allDropdownAccounts.length} total accounts in dropdown`);

    // Filter to only the accounts that are due for scraping (from account.acct_nums)
    // CSV acct_nums have spaces (e.g., "3 5000 2179 3838"), dropdown names are digits only (e.g., "3500021793838")
    const dueAcctNums = (account.acct_nums || []).map(num => num.replace(/\s/g, ''));
    const accounts = allDropdownAccounts.filter(ddAcct => dueAcctNums.includes(ddAcct.name));
    debug(`[${account.online_access_username}]: ${accounts.length} of ${allDropdownAccounts.length} accounts are due for scraping: `, JSON.stringify(accounts.map(a => a.name)));

    if (!accounts.length) {
        debug(`[${account.online_access_username}]: No matching accounts found in dropdown for acct_nums: ${JSON.stringify(dueAcctNums)}`);
        return;
    }

    // Loop through only the due accounts
    for (let i = 0; i < accounts.length; i++) {
        debug(`[${account.online_access_username}]: START scraping account [${accounts[i].name}]: ${i + 1} of ${accounts.length} `);

        try {
            // Ensure we're on the MYA dashboard before switching accounts.
            await ensureOnDashboard(page);
            await dismissEbillPopupIfNeeded(page);

            // Wait for the dropdown to be available
            await page.waitForSelector(dashboardSelectors.accountsListSelector, { visible: true, timeout: 30000 });

            // Select the account from the dropdown and trigger change
            const navPromise = page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 60000 }).catch(() => {
                debug(`[${accounts[i].name}]: Navigation after account change may have timed out, continuing...`);
            });
            await page.evaluate((sel, value) => {
                const dd = document.querySelector(sel);
                dd.value = value;
                $(dd).trigger('change');
            }, dashboardSelectors.accountsListSelector, accounts[i].value);
            await navPromise;
            await randomSleepDuration(debug, 3, 6);

            // After selecting the account, we may have landed on a Validate Account page
            // instead of the dashboard. Detect and skip this account if so.
            const postSwitchUrl = page.url();
            if (postSwitchUrl.includes('/ValidateAccount')) {
                debug(`[${accounts[i].name}]: Account requires validation (PIN) — skipping and recovering...`);
                await handleValidateAccountPage(page);
                continue;
            }
            if (postSwitchUrl.includes('/SignIn')) {
                debug(`[${accounts[i].name}]: Session lost after account switch — recovering...`);
                continue; // ensureOnDashboard at the top of the next iteration will re-login
            }

            await dismissEbillPopupIfNeeded(page);
            await scrapeAccount(page, accounts[i]);
        } catch (err) {
            debug(`[${accounts[i].name}]: Error scraping account, skipping: ${err.message}`);
        }

        await randomSleepDuration(debug);
        debug(`[${account.online_access_username}]: END scraping account [${accounts[i].name}]: ${i + 1} of ${accounts.length} `);
    }
}

async function getAccountsListFromSelectDiv(page) {
    const selector = dashboardSelectors.accountsListSelector;

    try {
        await page.waitForSelector(selector, { visible: true, timeout: 15000 });
        debug(`Found <select> element: ${selector}`);

        // Wait for options to be populated
        await page.waitForFunction(
            (sel) => {
                const select = document.querySelector(sel);
                return select && select.options && select.options.length > 0;
            },
            { timeout: 15000 },
            selector
        );
        debug(`Options populated in <select>`);

        // Extract options
        const accounts = await page.evaluate((sel) => {
            const select = document.querySelector(sel);
            const options = Array.from(select.options);
            return options
                .filter(option => option.value && option.textContent.trim())
                .map(option => ({
                    value: option.value,
                    name: option.textContent.trim()
                }));
        }, selector);

        debug(`Extracted ${accounts.length} valid accounts`);
        return accounts;
    } catch (error) {
        debug(`Error retrieving accounts: ${error.message}`);
        return [];
    }
}

async function scrapeAccount(page, account) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
    let invoiceFileNameFromServer = null;

    const viewBillButton = await page.$(dashboardSelectors.viewBillSelector);
    if (!viewBillButton) {
        debug(`[${account.name}]: No invoices found for account!`);
        return;
    }

    // Remove target="_blank" so the PDF response stays in the same page context for interception
    await viewBillButton.evaluate(element => {
        element.removeAttribute('target');
    });

    debug(`[${account.name}]: Found a downloadable invoice for account!`);
    await dismissEbillPopupIfNeeded(page);
    await browserHelper.elementClickUsingEvaluate(dashboardSelectors.viewBillSelector);
    debug(`[${account.name}]: Clicked on the invoice's download button...`);

    // Extract the filename from the Content-Disposition header
    // Example: attachment; filename="bill_December 21, 2023.pdf"
    const response = await page.waitForResponse(response => response.url().includes('/Ebill/ViewBill'));
    const contentDispositionHeader = response.headers()['content-disposition'];
    if (contentDispositionHeader) {
        invoiceFileNameFromServer = contentDispositionHeader.split('filename=')[1]?.replace(/"/g, '');
        await deleteFileIfExists(`${browserHelper.__downloadPath}\\${invoiceFileNameFromServer}`);
    }

    if (!invoiceFileNameFromServer) {
        debug(`[${account.name}]: could not parse the invoice's file name!`);
        debug("contentDispositionHeader", contentDispositionHeader);
        return;
    }

    const invoiceDate = getInvoiceDateFromFileName(invoiceFileNameFromServer);
    const accountNumber = removeRepeatedHalf(account.name.replace(/[^\d]/g, ""));

    const targetBillFileName = `${vendor}_${accountNumber}_${invoiceDate}.pdf`;
    debug(`[${account.name}]: INFO | billFileName, ${targetBillFileName} | invoiceFileNameFromServer ${invoiceFileNameFromServer}`);
    debug(`[${account.name}]: ${targetBillFileName} Download started`);
    await deleteFileIfExists(`${browserHelper.__downloadPath}\\${invoiceFileNameFromServer}`);

    await waitUntilFilesExist(browserHelper.__downloadPath, [targetBillFileName, invoiceFileNameFromServer]);
    await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetBillFileName, invoiceFileNameFromServer);
    await deleteFileIfExists(`${browserHelper.__downloadPath}\\${invoiceFileNameFromServer}`);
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
