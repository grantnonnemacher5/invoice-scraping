require("dotenv").config()
const debug = require('debug')('ep-scraper:capturis');
const browserHelperClass = require("../../helpers/browserHelper");
const {
    getCompanyNameFromFile,
    ensureFolderExists, waitUntilFilesExist, ensureFileIsSavedWithCorrectName, deleteFileIfExists, randomSleepDuration,
    getAccounts, deleteFilesWithoutPrefix
} = require("../../helpers/scraperHelpers");
const {savePuppeteerError} = require("../../helpers/errorHelpers")
const path = require("path");
const db = require("../../data/dw-config");
const { random } = require("lodash");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    scraperId: 16,  //TODO: Update this,
    // headless: false
}

let loginDetails = {
    switchAccountSelectSelector: 'select[name="customer"]',
    submitSwitchAccountSelector: '[name="logingo"]',
    loginSuccessSelector: '[href*="javascript:CSVDownload"]',
    badCredentialsSelector: 'cih.htm?error=invalid',
    switchAccountPopupUrlSelector: 'goswitchboard()',
    switchAccountFormSelector: 'form[action="cihv.htm"]',
    capturisBaseUrl: 'https://portal.capturis.com/web//cihtm',
    capturisInvoiceBaseUrl: 'https://portal.capturis.com/web/',
    invoiceFileNameFromServer: 'civinv.pdf',
    // copied from capturis hive's card
}

const dashboardSelectors = {
    fromDateSelector: 'select[name="periodf"]',
    goButtonSelector: 'input.gobutton',
    invoiceTableRowSelector: 'tr.cellanybgcolor,tr.cellaltbgcolor',
    accountNumberInputSelector: 'input[name="acctno"]',
    billDetailsSelector: 'a[data-id="Bill_Detail"]',
    maxYearsBack: 5
}

function extractAccountNumber(inputString) {
    // Regex pattern: flexible for prefix variations, captures non-space/non-dot chars until optional dot
    const pattern = /Account ?#:\s*([^.\s]+)\.?/i;
    
    const match = inputString.match(pattern);
    if (match && match[1]) {
      return match[1].trim();  // Return the captured group, trimmed of any extraneous whitespace
    }
    
    return null;  // Return null if no match found
  }

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

const customerNames = [ "Medstar Health", "Valley Health",]

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    const { uniqueAccounts, acctNums } = await getAccounts({
        online_access_url: "https://portal.capturis.com/web//cihtm/cih.htm"
    }, { dateThreshold: 31 });

    for (let account of uniqueAccounts.filter(acc => /capturis/.test(acc.online_access_url))) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;

        // Fetch all relevant accounts from DB
        const accounts = await db("utility_accounts")
            .where({ online_access_url: "https://portal.capturis.com/web//cihtm/cih.htm" })
            .whereIn("acct_num", acctNums);

        // Build mapping: locating instruction number → real acct_num
        const liToRealAcctNumMap = {};
        accounts.forEach(acc => {
            if (acc.locating_instructions) {
                const liNumber = extractAccountNumber(acc.locating_instructions);
                if (liNumber) {
                    liToRealAcctNumMap[liNumber] = acc.acct_num;
                }
            }
            // Also map the real acct_num to itself (fallback)
            liToRealAcctNumMap[acc.acct_num] = acc.acct_num;
        });

        // Extract all unique search numbers (from locating instructions + real acct_nums)
        const locatingInstructionNumbers = new Set(
            accounts
                .filter(acc => acc.locating_instructions)
                .map(acc => extractAccountNumber(acc.locating_instructions))
                .filter(Boolean)
        );

        loginDetails.accountsNumbers = [...new Set([...locatingInstructionNumbers, ...acctNums])];
        loginDetails.liToRealAcctNumMap = liToRealAcctNumMap; // Attach map for use in scraping

        for (let customerName of customerNames) {
            loginDetails.capturisAccountSelectName = customerName;

            // Filter locating instructions containing the customer name
            const relevantLIs = accounts
                .filter(acc => 
                    acc.locating_instructions && 
                    acc.locating_instructions.toLowerCase().includes(customerName.toLowerCase())
                );

            const liNumbersFromCustomer = new Set(
                relevantLIs
                    .map(acc => extractAccountNumber(acc.locating_instructions))
                    .filter(Boolean)
            );

            const finalSearchNumbers = [...new Set([...liNumbersFromCustomer, ...acctNums])];
            loginDetails.accountsNumbers = finalSearchNumbers;

            debug(`\n\n\n\n\n\n START: ===================================== ${vendor} | ${customerName} | ${loginDetails.online_access_username} ======================================================`);

            const baseError = {
                utility_company_scraper_id: 16,
                online_access_username: loginDetails.online_access_username,
            };

            try {
                await login(loginDetails);
                await scrapeGlobalAccount(account);
            } catch (err) {
                debug(err);
                await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
                debug("Error scraping account: (", loginDetails.online_access_username, ")", err);
            }

            await browserHelper.closeCurrentContext();
            debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        }
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(account) {
    const page = await browserHelper.getPage();

    debug(`[${loginDetails.online_access_username}] - opening bill details page...`);
    await page.evaluate((selector) => {
        document.querySelector(selector).click();
    }, dashboardSelectors.billDetailsSelector);
    debug(`[${loginDetails.online_access_username}] - opened bill details page`);

    for (let searchNumber of loginDetails.accountsNumbers) {
        await deleteFileIfExists(path.join(browserHelper.__downloadPath, loginDetails.invoiceFileNameFromServer));
        await scrapeAccount(page, searchNumber);
        await deleteFileIfExists(path.join(browserHelper.__downloadPath, loginDetails.invoiceFileNameFromServer));
    }
}

async function scrapeAccount(page, searchNumber) {
    let monthsBack = 1;
    const normalizedSearchNumber = searchNumber.replace(/\s|-/g, '');

    // Resolve the real acct_num for filename using the map (fallback to searchNumber if not found)
    const realAcctNum = loginDetails.liToRealAcctNumMap[normalizedSearchNumber] || searchNumber;

    debug(`[${loginDetails.online_access_username}][${normalizedSearchNumber}] - starting scraping account... (real acct_num: ${realAcctNum})`);

    await page.waitForSelector(dashboardSelectors.fromDateSelector);
    await page.waitForSelector(dashboardSelectors.goButtonSelector);
    await page.waitForSelector(dashboardSelectors.accountNumberInputSelector);

    await goBackXMonth(page, monthsBack);

    debug(`[${loginDetails.online_access_username}][${normalizedSearchNumber}] - typing account number...`);
    await page.evaluate(
        (selector, value) => { document.querySelector(selector).value = value; },
        dashboardSelectors.accountNumberInputSelector,
        normalizedSearchNumber
    );

    debug(`[${loginDetails.online_access_username}][${normalizedSearchNumber}] - clicking go button...`);
    await Promise.all([
        page.click(dashboardSelectors.goButtonSelector),
        page.waitForNavigation()
    ]);

    await randomSleepDuration(debug);

    debug(`[${loginDetails.online_access_username}][${normalizedSearchNumber}] - searching for invoices...`);
    while (await page.$(dashboardSelectors.invoiceTableRowSelector) === null && monthsBack < dashboardSelectors.maxYearsBack) {
        monthsBack++;
        await goBackXMonth(page, monthsBack);
    }

    const mostRecentInvoices = await page.$$(dashboardSelectors.invoiceTableRowSelector);
    if (!mostRecentInvoices.length) {
        debug(`[${loginDetails.online_access_username}][${normalizedSearchNumber}] - No invoices found within the last ${dashboardSelectors.maxYearsBack} years.`);
        return;
    }

    for (const invoiceRow of mostRecentInvoices) {
        const invoiceDate = await invoiceRow.$eval('td:nth-child(7)', node =>
            node.innerText.replace(/(\d{2})\/(\d{2})\/(\d{4})/, "$3$1$2")
        );
        const invoiceNumber = (await invoiceRow.$eval('td:nth-child(6)', node => node.innerText).catch(() => null)) ||
                              (await invoiceRow.$eval('td:nth-child(5)', node => node.innerText));

        debug(`[${loginDetails.online_access_username}][${normalizedSearchNumber}] - Found invoice: ${invoiceNumber} | ${invoiceDate}`);

        // Use the REAL acct_num in the filename
        const targetBillFileName = `${vendor}_${realAcctNum}_${invoiceDate}_${invoiceNumber}.pdf`;

        debug(`[${loginDetails.online_access_username}][${normalizedSearchNumber}] - Downloading invoice as ${targetBillFileName}...`);
        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

        const invoicePdfLink = await invoiceRow.$('td:nth-child(10) a');
        if (invoicePdfLink) {
            try {
                await invoicePdfLink.click();
                await waitUntilFilesExist(browserHelper.__downloadPath, [targetBillFileName, loginDetails.invoiceFileNameFromServer]);
                await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetBillFileName, loginDetails.invoiceFileNameFromServer);
            } catch (e) {
                console.log("Error downloading file", e);
            }
        }

        await deleteFileIfExists(path.join(browserHelper.__downloadPath, loginDetails.invoiceFileNameFromServer));
        debug(`[${loginDetails.online_access_username}][${normalizedSearchNumber}] - invoice ${targetBillFileName} download finished.`);

        await randomSleepDuration(debug);
    }

    await closeUnFocusedPopup(page);
}

/** helpers **/

async function closeUnFocusedPopup(page) {
    // use evaluate to get newwindow object and close it
    await page.evaluate(() => {
        newwindow?.close()
    });
}

async function goBackXYear(page, yearsBack = 1) {
    const year = new Date().getFullYear()
    const month = (new Date().getMonth() + 1).toString().padStart(2, '0');
    const fromDate = (year - yearsBack).toString() + month;

    debug(`yearsBack ${yearsBack} | fromDate: ${fromDate}`);
    await page.select(dashboardSelectors.fromDateSelector, fromDate);
    await Promise.all([
        page.click(dashboardSelectors.goButtonSelector),
        page.waitForNavigation()
    ]);
    await randomSleepDuration(debug);
}

async function goBackXMonth(page, monthsBack = 1) {
    const currentDate = new Date();
    currentDate.setMonth(currentDate.getMonth() - monthsBack);
    const year = currentDate.getFullYear();
    const month = (currentDate.getMonth() + 1).toString().padStart(2, '0');
    const fromDate = year.toString() + month;

    debug(`monthsBack ${monthsBack} | fromDate: ${fromDate}`);
    await page.select(dashboardSelectors.fromDateSelector, fromDate);
    await Promise.all([
        page.click(dashboardSelectors.goButtonSelector),
        page.waitForNavigation()
    ]);
    await randomSleepDuration(debug);
}

async function login(loginDetails) {

    if (!loginDetails.capturisAccountSelectName) {
        throw new Error("capturisAccountSelectName is not set!");
    }
    debug(`[${loginDetails.online_access_username}]: Starting login process...`);
    const submitCredentialsResult = await submitLoginInformationAndGetSwitchAccountScreenUrl();
    if (!submitCredentialsResult?.success) {
        throw new Error(submitCredentialsResult.error || "Could not login to capturis!");
    }
    debug(`[${loginDetails.online_access_username}]: submitted login information successfully`);

    const switchAccountScreenUrl = submitCredentialsResult.switchAccountScreenUrl;
    debug(`[${loginDetails.online_access_username}]: Found popup url ${switchAccountScreenUrl}`)

    const page = await browserHelper.getNewPage();

    debug(`[${loginDetails.online_access_username}]: Navigating to switch account screen...`);
    const customers = await openSwitchAccountScreen(page, switchAccountScreenUrl);

    if (!customers.length) {
        throw new Error("no customers were found!");
    }

    debug(`[${loginDetails.online_access_username}]: Found ${customers.length} customers`, JSON.stringify(customers))
    const customerToSelect = customers.find((customer) => loginDetails.capturisAccountSelectName?.includes(customer.name))
    if (!customers) {
        throw new Error(`customer ${loginDetails.capturisAccountSelectName} not found!`);
    }

    await page.select(loginDetails.switchAccountSelectSelector, customerToSelect.value)
    await page.click(loginDetails.submitSwitchAccountSelector);
    await page.waitForSelector(loginDetails.loginSuccessSelector);

    debug(`[${loginDetails.online_access_username}]: Logged in successfully!`);

}

async function submitLoginInformationAndGetSwitchAccountScreenUrl() {

    const axios = require('axios');

    const data = new URLSearchParams();
    data.append('emailid', loginDetails.online_access_username);
    data.append('passwd', loginDetails.online_access_password);
    data.append('x', '41');
    data.append('y', '20');
    data.append('pref', '');
    data.append('ssize', '');

    const config = {
        method: 'post',
        url: `${loginDetails.capturisBaseUrl}/cihv.htm`,
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Cookie': 'SERVERID=portal.capturis.com',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
            'Referer': `${loginDetails.capturisBaseUrl}/cih.htm`
        },
        data: data
    };

    try {
        const response = await axios(config);
        const htmlResponse = response.data;
        if (htmlResponse.includes(loginDetails.badCredentialsSelector)) {
            throw new Error('Invalid Username or Password');
        }
        if (htmlResponse.includes(loginDetails.switchAccountPopupUrlSelector)) {
            const regex = /popup\('([^']+)'\)/;
            const match = htmlResponse.match(regex);

            if (match && match[1]) {
                const switchAccountScreenUrl = match[1];
                return {
                    success: true,
                    switchAccountScreenUrl: `${loginDetails.capturisBaseUrl}/${switchAccountScreenUrl}`,
                }
            }
            throw new Error(`unknown error: html #1 ${htmlResponse}`);

        }
        throw new Error(`unknown error: html #2 ${htmlResponse}`);
    } catch (e) {
        return {
            success: false,
            error: e.toString(),
        }
    }
}

async function openSwitchAccountScreen(page, popUpUrl) {

    try {
        await page.goto(popUpUrl);
    }
    catch (e) {
        debug(`[${loginDetails.online_access_username}]: Error navigating to switch account screen: ${e.toString()}`);
    }
    await page.waitForSelector(loginDetails.switchAccountFormSelector);

    // find and remove the target="_blank" attribute from the form
    await page.evaluate((switchAccountFormSelector) => {
        document.querySelector(switchAccountFormSelector).removeAttribute('target');
    }, loginDetails.switchAccountFormSelector)

    // attach a listener to accept password expiry alert if it appears
    page.on('dialog', async dialog => {
        await dialog.accept();
    });

    return await page.evaluate((switchAccountSelectSelector) => {
        const options = Array.from(document.querySelectorAll(`${switchAccountSelectSelector} option`));
        return options.map(option => {
            return {
                name: option.textContent.trim(),
                value: option.value,
            }
        });
    }, loginDetails.switchAccountSelectSelector)
}

main()
