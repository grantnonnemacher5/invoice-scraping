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
    accountsNumbers: ["5502 0723 494", "110085851274", "110085855382", "69385", "1025160-030", "69313", "69445", "2040369-001", "320003664929", "320004932499", "320004116853", "110089226382", "69383", "1025160-011", "1025160-012", "1025160-013", "1025160-024", "1025160-015", "320004116663", "0259681000", "0541911000", "1012780000", "1838611000", "3396241000", "6866090000", "8436571000", "8739890000", "0760040000", "1104010000", "1861641000", "4167031000", "8700607785", "0227290000", "1152102000", "3004821000", "3066802000", "3695330000", "4260412000", "4886570000", "6992331000", "1094381", "684109", "302717", "684110", "684112", "684111", "10-7507897", "5000 6821 727", "5502 2926 376", "5502 3727 443", "5501 4257 947", "5502 1143 056", "5502 2162 543", "5502 2267 730", "5502 0393 892", "112315", "220002700510", "220000088017", "220004400424", "220004400960", "120001343637", "120001644760", "120001343041", "120001343322", "120001632922", "8566341000", "5293970000", "77502-3", "77003-2", "233142-9", "233148-6", "233145-2", "3854", "3361", "2127", "4176", "4853", "103503", "104371", "103502", "71660-01", "71155001", "003-0352250-1", "004-0402305-1", "004-0402300-1", "004-0402500-1", "004-0402400-1", "320004118586", "320004117653", "320004118370", "320004117414", "320004117018", "320005600285", "320004116127", "110 142 541 470", "3540370-01", "3007468", "7655252932", "5225595296", "08-338013-00", "08-338012-00", "08-338014-00", "3007556", "2017678-0"]
}

const dashboardSelectors = {
    fromDateSelector: 'select[name="periodf"]',
    goButtonSelector: 'input.gobutton',
    invoiceTableRowSelector: 'tr.cellanybgcolor,tr.cellaltbgcolor',
    accountNumberInputSelector: 'input[name="acctno"]',
    billDetailsSelector: 'a[data-id="Bill_Detail"]',
    maxYearsBack: 5
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

const customerNames = ["Medstar Health", "Valley Health", ]

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    const {uniqueAccounts, acctNums} = await getAccounts({online_access_url: "https://portal.capturis.com/web//cihtm/cih.htm"}, {dateThreshold: 32}); // TODO: update the id!
/*
    const uniqueAccounts = [{
        online_access_username: "utilities@energyprint.com",
        online_access_password: "****",
        capturisAccountSelectName: 
    }];
*/
    for (let account of uniqueAccounts.filter(acc => /capturis/.test(acc.online_access_url) )) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        loginDetails.accountsNumbers = acctNums;
        console.log(acctNums)
        for (let customerName of customerNames) {

            loginDetails.capturisAccountSelectName = customerName;
            debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
            const baseError = {
                utility_company_scraper_id: 16, //TODO: Update this
                online_access_username: loginDetails.online_access_username,
            }
            
            try {
                await login(loginDetails);
                await scrapeGlobalAccount(account);
            } catch (err) {
                debug(err)
                await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
                debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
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

    for (let accountNumber of loginDetails.accountsNumbers) {
        await deleteFileIfExists(path.join(browserHelper.__downloadPath, loginDetails.invoiceFileNameFromServer));
        await scrapeAccount(page, accountNumber);
        await deleteFileIfExists(path.join(browserHelper.__downloadPath, loginDetails.invoiceFileNameFromServer));
    }
}

async function scrapeAccount(page, accountNumber) {

    let monthsBack = 1;

    accountNumber = accountNumber.replace(/\s|-/g, '');
    debug(`[${loginDetails.online_access_username}][${accountNumber}] - starting scraping account...`);

    await page.waitForSelector(dashboardSelectors.fromDateSelector);
    await page.waitForSelector(dashboardSelectors.goButtonSelector);
    await page.waitForSelector(dashboardSelectors.accountNumberInputSelector);

    await goBackXMonth(page, monthsBack); // initialize fromDate to last year

    debug(`[${loginDetails.online_access_username}][${accountNumber}] - typing account number...`);
    await page.evaluate(function (selector, value) {
        document.querySelector(selector).value = value;
    }, dashboardSelectors.accountNumberInputSelector, accountNumber);

    debug(`[${loginDetails.online_access_username}][${accountNumber}] - clicking go button...`);
    await Promise.all([
        page.click(dashboardSelectors.goButtonSelector),
        page.waitForNavigation()
    ]);

    await randomSleepDuration(debug);

    debug(`[${loginDetails.online_access_username}][${accountNumber}] - searching for invoices...`);
    while (await page.$(dashboardSelectors.invoiceTableRowSelector) === null && monthsBack < dashboardSelectors.maxYearsBack) {
        monthsBack++;
        await goBackXMonth(page, monthsBack);
    }

    const mostRecentInvoices = await page.$$(dashboardSelectors.invoiceTableRowSelector);
    if (!mostRecentInvoices.length) {
        debug(`[${loginDetails.online_access_username}][${accountNumber}] - No invoices found within the last ${dashboardSelectors.maxYearsBack} years.`);
        return;
    }

    for (const mostRecentInvoice of mostRecentInvoices) {
        const invoiceDate = await mostRecentInvoice.$eval('td:nth-child(7)', node => node.innerText.replace(/(\d{2})\/(\d{2})\/(\d{4})/, "$3$1$2"));
        const invoiceNumber = (await mostRecentInvoice.$eval('td:nth-child(6)', node => node.innerText)) || (await mostRecentInvoice.$eval('td:nth-child(5)', node => node.innerText)); // using either the vendor invoice # (if available) or capturis invoice #
        const invoicePdf = await mostRecentInvoice.$('td:nth-child(10) a');
        debug(`[${loginDetails.online_access_username}][${accountNumber}] - Found invoice: ${invoiceNumber} | ${invoiceDate}`);

        const targetBillFileName = `${vendor}_${accountNumber}_${invoiceDate}_${invoiceNumber}.pdf`;
        debug(`[${loginDetails.online_access_username}][${accountNumber}] - Downloading invoice...`);
        await deleteFilesWithoutPrefix(this.browserHelper.__downloadPath, vendor)
        await invoicePdf.click();
        debug(`[${loginDetails.online_access_username}][${accountNumber}] - invoice ${targetBillFileName} download started. Waiting for file to save...`);
        await waitUntilFilesExist(browserHelper.__downloadPath, [targetBillFileName, loginDetails.invoiceFileNameFromServer]);
        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetBillFileName, loginDetails.invoiceFileNameFromServer);
        await deleteFileIfExists(path.join(browserHelper.__downloadPath, loginDetails.invoiceFileNameFromServer));
        debug(`[${loginDetails.online_access_username}][${accountNumber}] - invoice ${targetBillFileName} download finished.`);

        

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
