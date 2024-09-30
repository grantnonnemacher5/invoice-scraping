require("dotenv").config()
const debug = require('debug')('ep-scraper:dominionvirginiaPower');
const browserHelperClass = require("../../helpers/browserHelper");
const fs = require("fs")
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
    getAccounts,
    deleteFilesWithoutPrefix,
    getFileNameMatchingRegex,
    filesExist
} = require("../../helpers/scraperHelpers");
const {savePuppeteerError} = require("../../helpers/errorHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __requiresStealth: true,
    defaultNavigationTimeout: 120 * 1000,
    defaultTimeout: 120 * 1000,
    scraperId: 4,
    // headless: false,
    // defaultViewport: null,
    // userDataDir: `${process.cwd()}\\chrome-data-dir`,
    // args: ['--profile=Default --user-agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36"']
}

let loginDetails = {
    loginUrl: 'https://login.dominionenergy.com/CommonLogin?SelectedAppName=Electric',
    usernameSelector: "input[id*='loginID']",
    passwordSelector: "input[id*='password']",
    loginButtonSelector: '[value="Submit"]',
    loginSuccessSelector: '.hamburger-menu-res .notificationLink, .NotificationUnreadCountWEB',
    badCredentialsSelector: "[class*='gigya-error-code'].gigya-form-error-msg",
    invalidFormDataEntered: "[class*='gigya-error-code'].gigya-form-error-msg",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    selectedAccountNumberSelector: '.selected_account_bg',
    selectPortfoliosSelector: '[validatemessage="Please select Portfolio"]',
    selectPortfolioSelector: '.OptionList__item',
    selectAccountsItemSelector: '#billPaymentAccountDropdown [role="menuitem"]',
    areYouSureToSwitchAccountYesSelector: '.MuiDialog-paper .MuiButton-containedPrimary',
    switchAccountLoadingSpinner: '.DashboardPage .loading-bg',
    viewCurrentBillDetailsSelector: '.blue-background-link[href="#/ViewBill"]',
    portfolioViewBillsSelector: 'a[href="#/ViewBill"]',
    currentBillDetailsApiPath: '/api/1/bill/current',
    billDetailsApiPath: '/api/1/bill/GetBillandInvoiceHistory?',
    portfolioAccountsBillsApiPath: '/api/1/Account/GetAccountBalance',
    downloadPDFSelector: '.billsummaryfooter a',
    rowsPerPageSelector: 'select[aria-label="rows per page"]',
    accountsLoadingSelector: '.container .loading-bg',
    invoiceAccountNumberSelector: '[data-label="account Number"] span',
    maxBillsToDisplay: "5000", // // set pagination to display all records in a single page by using a high number (100% frontend pagination)
    // maxPortfoliosToScrape: 5,  // only used locally for development
    // maxPortfolioInvoicesToDownload: 5,  // only used locally for development
    downloadedFileRegex: new RegExp(/^[0-9a-z]{8}-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{12}\.pdf$/) // They create a blob from the response and then use create a URL from the blob, hence it's a random UUID filename every time
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);
const EXCLUDED_USERNAMES = ['********']

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts, acctNums} = await getAccounts(163, {EXCLUDED_USERNAMES, dateThreshold: 29});

    const savedFiles = fs.readdirSync(`./pdfs/${vendor}`)
    const savedAccounts = savedFiles.map(f => f.split("_")[1])
    debug(    
        "Missed accounts", 
        acctNums.filter(
            num => !savedAccounts.includes(num.replace(/ /ig, ""))
        )
    )
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        const baseError = {
            utility_company_scraper_id: 4, // TODO upadte this with correct ID
            online_access_username: loginDetails.online_access_username,
        }
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, acctNums);
        } catch (err) {
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        await randomSleepDuration(debug);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(page, acctNums) {

    const accountsNumbers = await getAccountsFromDiv(page);
    if (!accountsNumbers) {
        return await scrapePortfoliosAccounts(page, acctNums);
    }
    debug(`[${loginDetails.online_access_username}]: (Hidden portfolio) found ${accountsNumbers.length} accounts... `, JSON.stringify(accountsNumbers));
    const accountNumbersToScrape = accountsNumbers.filter(an => acctNums.includes(an))
    debug(`about to scrape accounts: ${accountNumbersToScrape}`)
    for (let accountNumber of accountNumbersToScrape) {
        await scrapeAccount(page, accountNumber);
    }
}

async function getAccountsFromDiv(page) {
    // accounts with a single portfolio have their portfolio hidden, and there's only accounts numbers
    if (!(await page.$(dashboardSelectors.selectPortfoliosSelector))) {
        return await page.$$eval(dashboardSelectors.selectAccountsItemSelector, els => els.map(el => el.getAttribute('value')));
    }
    return false;
}

async function scrapeAccount(page, accountNumber) {

    debug(`[${loginDetails.online_access_username}]: START ACCOUNT ${accountNumber}...`);

    // select account if not already selected
    const selectedAccountNumber = await page.$eval(dashboardSelectors.selectedAccountNumberSelector, el => el.getAttribute('value'));
    if (selectedAccountNumber !== accountNumber) {
        await selectHiddenPortfolioAccount(page, accountNumber);
        debug(`[${loginDetails.online_access_username}][Account Number: ${accountNumber}]: Account selected...`);
    } else {
        debug(`[${loginDetails.online_access_username}][Account Number: ${accountNumber}]: Account already selected...`);
    }

    await page.waitForSelector(dashboardSelectors.viewCurrentBillDetailsSelector);
    const [, response,] = await Promise.all([
        page.click(dashboardSelectors.viewCurrentBillDetailsSelector),
        page.waitForResponse(response => response.url().includes(dashboardSelectors.billDetailsApiPath) && response.request().method() === 'GET'),
        page.waitForSelector(dashboardSelectors.downloadPDFSelector, {visible: true})
    ])

    await downloadPDF(page, response, accountNumber, dashboardSelectors.downloadPDFSelector);
    debug(`[${loginDetails.online_access_username}][Account Number: ${accountNumber}] -- END`);

}

async function scrapePortfoliosAccounts(page, acctNums) {

    debug(`[${loginDetails.online_access_username}]: looking for portfolios...`);
    await page.waitForSelector(dashboardSelectors.accountsLoadingSelector, {hidden: true});
    await page.waitForSelector(dashboardSelectors.portfolioViewBillsSelector, {visible: true});
    debug(`[${loginDetails.online_access_username}]: Clicking on View Bills...`);
    await browserHelper.elementClickUsingEvaluate(dashboardSelectors.portfolioViewBillsSelector);
    await page.waitForSelector('.MuiTableHead-root');

    // get portfolios by clicking on the select portfolios dropdown
    debug(`[${loginDetails.online_access_username}]: Clicking on select portfolios...`);
    await randomSleepDuration(debug);
    while (!(await browserHelper.isElementIsVisible(await page.$(dashboardSelectors.selectPortfolioSelector)))) {
        await browserHelper.clickAndBypassProtocolTimeoutErrorIfNeeded(dashboardSelectors.selectPortfoliosSelector);
        await randomSleepDuration(debug)
    }
    debug(`[${loginDetails.online_access_username}]: Clicked on select portfolios...`);

    const portfolios = await page.$$eval(dashboardSelectors.selectPortfolioSelector, els => els.map(el => el.textContent?.replace('Portfolio:', '').trim()));
    debug(`[${loginDetails.online_access_username}]: found ${portfolios.length} portfolios...`, JSON.stringify(portfolios));
    await browserHelper.clickAndBypassProtocolTimeoutErrorIfNeeded(dashboardSelectors.selectPortfoliosSelector); // close dropdown

    await randomSleepDuration(debug);

    await setPaginationToDisplayAllRecords(page, dashboardSelectors.maxBillsToDisplay);
    const alreadySelectedPortfolio = await page.$eval(dashboardSelectors.selectPortfoliosSelector, el => el.textContent?.replace(/Portfolio:|✕/g, '').trim());
    debug(`[${loginDetails.online_access_username}][${alreadySelectedPortfolio}]: portfolio selected`);

    for (let i = 0; i < portfolios.length; i++) {
        let portfolio = portfolios[i];

        if (dashboardSelectors.maxPortfoliosToScrape && i >= dashboardSelectors.maxPortfoliosToScrape) { // useful for testing
            debug(`[${loginDetails.online_access_username}]: reached max portfolios to scrape...`);
            break;
        }

        portfolio = portfolio.split('Default')[0].trim();

        debug(`[${loginDetails.online_access_username}][Portfolio: ${portfolio}]: scraping portfolio accounts...`);
        const noNeedToClick = portfolio === alreadySelectedPortfolio && i === 0;
        if (noNeedToClick) {
            debug(`[${loginDetails.online_access_username}][Portfolio: ${portfolio}]: already selected portfolio...`);
        } else {
            debug(`[${loginDetails.online_access_username}][Portfolio: ${portfolio}]: Clicking on portfolio...`);
            await randomSleepDuration(debug, 15, 20)
            debug("About to click portfolio select")
            await page.click(dashboardSelectors.selectPortfoliosSelector);
            debug("clicked selector")
            // await page.waitForSelector(dashboardSelectors.selectPortfolioSelector, {visible: true});
            await randomSleepDuration(debug, 20,30)
            if (!(await browserHelper.isElementIsVisible(await page.$(dashboardSelectors.selectPortfolioSelector)))) {
                await page.click(dashboardSelectors.selectPortfoliosSelector);
                await randomSleepDuration(debug, 20,30)
            
            }
            const portfolioItem = await browserHelper.getElementByTextContent(portfolio, dashboardSelectors.selectPortfolioSelector);
            const [response] = await Promise.all([
                page.waitForResponse(response => response.url().includes(dashboardSelectors.portfolioAccountsBillsApiPath) && response.request().method() === 'POST' && response.status() === 200),
                portfolioItem.click(),
                page.waitForSelector(dashboardSelectors.accountsLoadingSelector, {visible: true})
            ]);
            await waitForBillsToDisplay(page, portfolio, response);
        }

        debug(`[${loginDetails.online_access_username}][Portfolio: ${portfolio}]: Portfolio selected...`);

        await scrapePortfolioAccounts(page, portfolio, acctNums);
    }
}

async function setPaginationToDisplayAllRecords(page, rowsToDisplay) {
    debug(`[${loginDetails.online_access_username}]: setting displayed rows to ${rowsToDisplay}...`);
    await page.evaluate((rowsToDisplay) => document.querySelector(`option:nth-child(2)`).setAttribute('value', rowsToDisplay), rowsToDisplay);
    debug(`[${loginDetails.online_access_username}]: setting rows per page OK, clicking on it..`);
    await page.select(dashboardSelectors.rowsPerPageSelector, rowsToDisplay);
    let maxWait = 10 * 1000;
    while (!(await page.$('[title="Next page"].Mui-disabled')) && maxWait) {
        debug('waiting for next page button to be disabled...');
        await randomSleepDuration(debug, 1, 1);
        maxWait -= 1000;
    }
}

async function waitForBillsToDisplay(page, portfolio, response) {

    page.waitForSelector(dashboardSelectors.accountsLoadingSelector, {hidden: true})

    const responseJson = await response.json();
    const totalPortfolioBills = responseJson?.data?.length;
    let maxWait = 10 * 1000

    while (maxWait) {
        try {
            if (!totalPortfolioBills) {
                debug(`[${loginDetails.online_access_username}][Portfolio: ${portfolio}]: No bills from API...`);
                return;
            }
            // all new accounts from API are displayed, we verify this by checking existence of an account number, we choose the first one as a reference
            const _1stAccountNumber = responseJson?.data?.[0]?.accountNumber;
            debug(`[${loginDetails.online_access_username}][Portfolio: ${portfolio}]: Looking for account number [${_1stAccountNumber}] in UI...`)
            if (!(await browserHelper.getElementByTextContent(_1stAccountNumber, dashboardSelectors.invoiceAccountNumberSelector))) {
                throw new Error(`Looking for account number [${_1stAccountNumber}] in UI... not found yet...`);
            }
            debug(`[${loginDetails.online_access_username}][Portfolio: ${portfolio}]: Looking for account number [${_1stAccountNumber}] in UI... Found OK`);
            return;
        } catch (e) {
            debug(`[${loginDetails.online_access_username}][Portfolio: ${portfolio}]: ${e.message}`);
            maxWait -= 1000
            await randomSleepDuration(debug, 1, 1);
        }
    }
}

async function scrapePortfolioAccounts(page, portfolio, acctNums) {

    debug(`[${loginDetails.online_access_username}][Portfolio: ${portfolio}]: parsing accounts bills...`);
    const invoicesRows = await page.$$('tbody > div');
    let found;
    for (let i = 0; i < invoicesRows.length; i++) {
        if (i && found) {
            debug(`[${loginDetails.online_access_username}][Portfolio: ${portfolio}]: closing previous row...`);
            await invoicesRows[i - 1].click(); // click on the previous one to close it (without this, the next row will not be clickable)
            await page.waitForSelector(`tbody > div:nth-child(${i - 1}) .MuiListItem-gutters`, {hidden: true});
            await randomSleepDuration(debug,1,2);
        }
        if (dashboardSelectors.maxPortfolioInvoicesToDownload && i >= dashboardSelectors.maxPortfolioInvoicesToDownload) {
            debug(`[${loginDetails.online_access_username}][Portfolio: ${portfolio}]: reached max bills to download...`);
            break;
        }
        const accountNumber = await page.$eval(`tbody > div:nth-child(${i + 1}) ${dashboardSelectors.invoiceAccountNumberSelector}`, el => el.textContent?.trim());
        if (acctNums.includes(accountNumber)) {
            debug(`[${loginDetails.online_access_username}][Portfolio: ${portfolio}]: Clicking on account ${accountNumber}...`);
            await randomSleepDuration(debug,1,2);
            const [, response] = await Promise.all([
                invoicesRows[i].click(),
                page.waitForResponse(response => response.url().includes(dashboardSelectors.billDetailsApiPath) && response.request().method() === 'GET' && response.status() === 200),
            ]);
            await randomSleepDuration(debug,1,2);
            await downloadPDF(page, response, accountNumber, `tbody > div:nth-child(${i + 1}) ${dashboardSelectors.downloadPDFSelector}`);
            found = true
        } else {
            found = false;
        }
    }
    await randomSleepDuration(debug,1,2);
    debug(`[${loginDetails.online_access_username}][Portfolio: ${portfolio}]: finished parsing portfolio accounts bills...`);

}

async function downloadPDF(page, response, accountNumber, downloadPDFSelector) {

    let invoiceJson;
    const responseJson = await response.json();
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    if (response.status() !== 200 || responseJson.data?.zBillInvHeadtoItemNav?.results[0]?.returnMessage?.includes("Invoice Number Does Not Exisits")) {
        debug(`[${loginDetails.online_access_username}][Account Number: ${accountNumber}]: Error getting bill details for account ${accountNumber}...`);
        return;
    }

    debug(`[${loginDetails.online_access_username}][Account Number: ${accountNumber}]: Clicking on download PDF...`);
    await page.waitForSelector(downloadPDFSelector, {visible: true})

    invoiceJson = responseJson.data.zBillInvHeadtoItemNav.results[0];
    const invoiceDate = invoiceJson.invoiceDate?.replace(/(\d{2})\/(\d{2})\/(\d{4})/, "$3$1$2")?.split(' ')?.shift();
    const invoiceNumber = invoiceJson.invoiceId;
    const targetFileName = `${vendor}_${accountNumber}_${invoiceDate}_${invoiceNumber}.pdf`;

    if (!invoiceDate || !invoiceNumber) {
        debug(`[${loginDetails.online_access_username}][Account Number: ${accountNumber}]: Unable to get invoice date or number.`);
        return;
    }

    debug(`[${loginDetails.online_access_username}][Account Number: ${accountNumber}]: targetFileName: [${targetFileName}]`);

    try {
        await filesExist(browserHelper.__downloadPath, [targetFileName]);
        debug(`[${loginDetails.online_access_username}][Account Number: ${accountNumber}]: invoice [${targetFileName}] exists. Skipping it`);
        return;
    } catch (e) {
        debug(`[${loginDetails.online_access_username}][Account Number: ${accountNumber}]: invoice [${targetFileName}] does not exist. Downloading it...`);
    }

    await randomSleepDuration(debug);

    // locate the download button & click it
    await browserHelper.elementClickUsingEvaluate(downloadPDFSelector);

    // wait for the file to be downloaded
    await waitUntilFilesExist(browserHelper.__downloadPath, [dashboardSelectors.downloadedFileRegex]);

    // get the file matching above regex
    const downloadedFileName = await getFileNameMatchingRegex(browserHelper.__downloadPath, dashboardSelectors.downloadedFileRegex);

    // rename the file
    await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetFileName, downloadedFileName);

    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
}

async function selectHiddenPortfolioAccount(page, accountNumber) {
    debug(`[${loginDetails.online_access_username}][Account Number: ${accountNumber}] selecting it from the drop-down...`);
    await browserHelper.elementClickUsingEvaluate(`${dashboardSelectors.selectAccountsItemSelector}[value="${accountNumber}"]`);
    await page.waitForSelector(dashboardSelectors.areYouSureToSwitchAccountYesSelector, {visible: true});
    await browserHelper.elementClickUsingEvaluate(dashboardSelectors.areYouSureToSwitchAccountYesSelector);
    await page.waitForResponse(response => response.url().includes(dashboardSelectors.currentBillDetailsApiPath) && response.request().method() === 'POST' && response.status() === 200);
    await page.waitForSelector(dashboardSelectors.switchAccountLoadingSpinner, {hidden: true});
}

main()
