require("dotenv").config()
const debug = require('debug')('ep-scraper:nicorgas');
const { arrayUniq } = require("../../helpers/arrayHelpers");
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    defaultTimeout: 60 * 1000,
    __clickUsingEvaluate: true,
    filterAccounts: false,
    scraperId: 7, //TODO: Update this
    __requiresStealth: true,
    headless: false
}

let loginDetails = {
    loginUrl: 'https://customerportal.southerncompany.com/User/Login?LDC=7',
    usernameSelector: 'input[id*="username"]',
    passwordSelector: 'input[id*="inputPassword"]',
    loginButtonSelector: 'input[id*="loginbtn"]',
    loginSuccessSelector: 'a[href="/User/Logout"]',
    badCredentialsSelector: "#errorMessage",
    invalidFormDataEntered: "#errorMessage",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    viewBillSelector: 'a[href*="/Billing/ViewBill?"]',
    accountsListLink: 'https://customerportal.southerncompany.com/Account/AccountList',
    goBackToAccountsSummarySelector: '[name="Action::NavigateToAccountSummary"]',
    accountListItemSelector: 'td a[href*="NavigateToAccountSummary?accntId"]',
    accountSummary: 'li a[href="/Account/AccountList"]',
    billDetailsApiPath: '/Billing/ViewBill?',
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts, acctNums} = await getAccounts(73, {dateThreshold: 28});
    debug("acctNums", JSON.stringify(acctNums));

    for (let account of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: 7, //TODO: Update this
            online_access_username: account.online_access_username
        }
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, loginDetails, acctNums);
        } catch (err) {
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
            await savePuppeteerError(baseError, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        await randomSleepDuration(debug);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(page, loginDetails, acctNums) {

    let accounts = await getAccountsToScrape(page, acctNums);
  

    debug(`accounts before filter:`, accounts)
    debug(`acctNums`, acctNums)
    accounts = accounts.filter(acc => 
      acctNums.map(num => num.replace(/[^\d]/g, "").trim()).includes(acc.accountNumber) || acctNums.map(num => num.replace(/[^\d]/g, "").trim().slice(0,-1)).includes(acc.accountNumber)
    )
    debug(`accounts:`, accounts)

    for (let account of accounts) {
        try {
            await scrapeAccount(page, account);
        } catch (err) {
            debug(`[${account.accountNumber}]: Error scraping account`, err);
        }
    }
}

async function getAccountsToScrape(page, acctNums) {

    debug(`[${loginDetails.online_access_username}]: opening accounts list page`);
    await randomSleepDuration(debug, 2, 3)

    await page.goto(dashboardSelectors.accountsListLink);
    await page.waitForSelector(dashboardSelectors.goBackToAccountsSummarySelector);
    
    debug(`[${loginDetails.online_access_username}] accounts list page loaded`);
    let accountRows = []
    
    async function fetchAccountRows(page, accountRowSelector, accountsListLink, startPage = 1, endPage = 5) {
        let accountRows = [];
        for (let i = startPage; i <= endPage; i++) {
            if (i > 1) {
                await page.goto(`${accountsListLink}?page=${i}`);
                await page.waitForSelector(dashboardSelectors.goBackToAccountsSummarySelector);
            }
            const pageAccountRows = await page.evaluate((selector) => {
                return Array.from(document.querySelectorAll(selector)).map(row => ({
                    accountHref: row.href,
                    accountNumber: row.innerText.trim()
                }));
            }, accountRowSelector);
            accountRows.push(...pageAccountRows);
        }
        return accountRows;
    }

    let accounts = await fetchAccountRows(page, dashboardSelectors.accountListItemSelector, dashboardSelectors.accountsListLink);

    accounts = arrayUniq(accounts, ["accountHref"])


    debug(`[${loginDetails.online_access_username}]: ${accounts.length} accounts`, JSON.stringify(accounts));

    // eventually filter by accountsNumbers
    if (customPuppeteerLaunchOptions.filterAccounts) {
        accounts = accounts.filter(account => acctNums.includes(account.accountNumber));
        debug(`[${loginDetails.online_access_username}]: filtered accounts`, JSON.stringify(accounts));
    }

    return accounts;
}
const closeModalIfVisible = async (page) => {
    const selector = '.close-modal';
  
    try {
      const clickedCount = await page.evaluate((sel) => {
        const buttons = document.querySelectorAll(sel);
        if (buttons.length === 0) {
          console.log('No .close-modal elements found on the page.');
          return 0;
        }
  
        let clicked = 0;
  
        buttons.forEach((el) => {
          // Skip if element is not in the DOM anymore (stale reference safety)
          if (!document.body.contains(el)) return;
  
          const style = window.getComputedStyle(el);
          const rect = el.getBoundingClientRect();
  
          const isTrulyVisible =
            style.display !== 'none' &&
            style.visibility !== 'hidden' &&
            style.opacity !== '0' &&
            rect.width > 0 &&
            rect.height > 0 &&
            rect.top < window.innerHeight &&
            rect.bottom > 0;
  
          if (isTrulyVisible) {
            el.click();
            clicked += 1;
            console.log(`Clicked visible .close-modal (index ${Array.from(buttons).indexOf(el)})`);
          }
        });
  
        return clicked;
      }, selector);
  
      if (clickedCount > 0) {
        console.log(`Successfully clicked ${clickedCount} visible .close-modal button(s).`);
  
        // Optional: wait a short time for modals to animate/close
        // Adjust timeout as needed for your application
        await page.waitForTimeout(500);
  
        // Additional robust wait: ensure no visible .close-modal remains (optional)
        const stillVisible = await page.evaluate((sel) => {
          return Array.from(document.querySelectorAll(sel)).some((el) => {
            if (!document.body.contains(el)) return false;
            const style = window.getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            return (
              style.display !== 'none' &&
              style.visibility !== 'hidden' &&
              style.opacity !== '0' &&
              rect.width > 0 &&
              rect.height > 0
            );
          });
        }, selector);
  
        if (stillVisible) {
          console.log('Warning: Some .close-modal buttons are still visible after clicking.');
        }
      } else {
        console.log('No visible .close-modal buttons were found and clicked.');
      }
  
      return clickedCount;
    } catch (error) {
      console.error('Error while attempting to close modals:', error);
      return 0;
    }
  };

async function scrapeAccount(page, account) {

    debug(`[${account.accountNumber}]: start Scrape account`);
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
    await randomSleepDuration(debug, 2, 3)

    // opening the account page
    debug(`[${account.accountNumber}]: opening account page`);
    await page.goto(account.accountHref);
    await page.waitForSelector(dashboardSelectors.accountSummary);
    const billLink = await page.evaluate((billLinkSelector) => {
        return document.querySelector(billLinkSelector)?.href;
    }, dashboardSelectors.viewBillSelector);

    if (!billLink) {
        debug(`[${account.accountNumber}]: no bill found`);
        return;
    }

    debug("billLink", billLink);
    const billDetails = extractBillDetailsFromLink(billLink, account.accountNumber);

    // bill information
    const billDate = billDetails.BillDate?.replace(/(\d{2})\/(\d{2})\/(\d{4})/, "$3$1$2");
    const billId = billDetails.BillId;
    const accountNumber = account.accountNumber;
    const targetFileName = `${vendor}_${accountNumber}_${billDate || 'InvoiceDateNotFound'}${billId ? '_' + billId : ''}.pdf`;
    debug(`[${account.accountNumber}]: billDate: ${billDate}, billId: ${billId}, accountNumber: ${accountNumber}, targetFileName: ${targetFileName}`);
    await randomSleepDuration(debug, 10, 15)
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
    debug(`[${account.accountNumber}]: downloading the bill`);
    
    await closeModalIfVisible(page);

    // Native Chrome opens application/pdf responses in its built-in viewer
    // instead of triggering a download — page.click(viewBillSelector) used
    // to drop the file in the download dir under bundled chromium-for-
    // testing, but no longer does. The View Bill anchor's href is already
    // the fully-qualified PDF URL (we extracted it as `billLink` above to
    // parse bill metadata) and is authenticated by the session cookies on
    // this page, so stream the bytes straight to disk via Node and skip
    // Chrome's PDF viewer + popup tab entirely. downloadUrlToFile forwards
    // cookies for the URL's origin and writes directly to targetFileName,
    // so the post-download rename step (ensureFileIsSavedWithCorrectName)
    // is no longer needed.
    const userAgent = await page.evaluate(() => navigator.userAgent);
    debug(`[${account.accountNumber}]: streaming PDF directly to disk`);
    debug(`[${account.accountNumber}]: source URL: ${billLink}`);
    debug(`[${account.accountNumber}]: target file: ${targetFileName}`);
    debug(`[${account.accountNumber}]: user-agent: ${userAgent}`);
    const writtenPath = await browserHelper.downloadUrlToFile(billLink, targetFileName, { userAgent });
    debug(`[${account.accountNumber}]: PDF saved to ${writtenPath}`);

    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
    debug(`[${account.accountNumber}]: end Scrape account`);
}

extractBillDetailsFromLink = (billLink, accountNumber) => {
    debug(`[${accountNumber}]: extractBillDetailsFromLink`, billLink);
    let billDetails = billLink.replace("/ViewBill?", "&").split('&').reduce((acc, param) => {
        const [key, value] = param.split('=');
        acc[key] = value;
        return acc;
    }, {});
    debug(`[${accountNumber}]: billDetails`, JSON.stringify(billDetails));
    return billDetails;
}

main()
