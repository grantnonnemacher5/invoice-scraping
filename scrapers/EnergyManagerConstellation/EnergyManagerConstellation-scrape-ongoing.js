require("dotenv").config()
const debug = require('debug')('ep-scraper:emc');
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists
} = require("../../helpers/scraperHelpers");
const {DateTime} = require("luxon");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    __clickUsingEvaluate: true,
    __downloadPath: null,
    __enablePageDebugging: false,
    __scrapeOnlyTheMostRecentBillForAccount: true,
    __dontScrapeElectricCompanies: false,
    __dontScrapeGasCompanies: false,
    defaultNavigationTimeout: 180 * 1000, // this website take long to load, at least when I use NordVPN
    defaultTimeout: 180 * 1000,
    scraperId: 6
}

let loginDetails = {
    loginUrl: "https://energymanager.constellation.com/",
    usernameSelector: "#UserId",
    passwordSelector: "#password",
    loginButtonSelector: ["button.btn-login", "button#next"],
    loginSuccessSelector: "#dashboard-greeting-title",
    badCredentialsSelector: ".register-account-container .card-title",
    invalidFormDataEntered: ".register-account-container .card-title",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    companiesListSelectSelector: 'select#CustomerNumber',
    selectedCompanySelector: '#select2-CustomerNumber-container[title="SELECTED_COMPANY_NAME_PLACEHOLDER"]',
    paginationSelectorSize: 'select.pager-results-per-page',
    erroReloadThePageSelector: 'input#btn-reload',
    totalRowsSelector: 'span.pager-total-rows',
    maxRowsSelector: '.pagination .pager-max-row ',
    invoiceRowSelector: '.invoice-history-table tbody tr',
    viewPdfSelector: 'a.view-pdf.btn-primary'
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    const {uniqueAccounts, acctNums} = await getAccounts();

    /* const uniqueAccounts = [
        {
            online_access_username: '________',
            online_access_password: '_________'
        },
    ]*/
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        const baseError = {
            utility_company_scraper_id: 6,
            online_access_username: loginDetails.online_access_password
        }
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        try {
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            await savePuppeteerError(baseError, err)
            debug("Error scrapping account: ", loginDetails.online_access_username, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

const EXCLUDED_USERNAMES = ['********']
// TODO refactor this and move it to scraperHelpers and pass it utility_company_id (147 in this case) but kept here only as we start
async function getAccounts() {
    const accounts = await db("utility_accounts")
        .where("delivery_method", "LIKE", "%online%")
        .whereIn("status", ["Active", "Onboarding"])
        .andWhere({utility_company_id: 147})
        .select("online_access_username", "online_access_password", "acct_num")
    const acctNums = accounts.map(a => a.acct_num)
    const uniqueAccounts = arrayUniq(accounts, ["online_access_username", "online_access_password"]).filter(a => a.online_access_username && !EXCLUDED_USERNAMES.includes(a.online_access_username))
    debug(uniqueAccounts);
    return {uniqueAccounts, acctNums};
}

async function scrapeGlobalAccount(page, account) {
    if (!(await loadInvoicesHistoryPage(page))) {
        debug("Failed to open Invoices page!");
        return;
    }
    debug("Loaded invoice pages successfully...");
    await browserHelper.debugCurrentPage("loading finished");
    let companies = await getCompaniesListFromSelectDiv(page);
    debug("Found total of", companies.length, "companies to scrape", JSON.stringify(companies));

    if (customPuppeteerLaunchOptions.__dontScrapeElectricCompanies) {
        debug("Excluding (Electric) companies");
        companies = companies.filter((company) => !company.name?.endsWith('(Electric)'))
    }
    if (customPuppeteerLaunchOptions.__dontScrapeGasCompanies) {
        debug("Excluding (Gas) companies");
        companies = companies.filter((company) => !company.name?.endsWith('(Gas)'))
    }

    debug('Proceeding with', companies.length, "companies to scrape", JSON.stringify(companies));
    for (let i = 0; i < companies.length; i++) {
        debug("[", companies[i].name, "] ----------- START  -----------");
        await scrapeCompanyBills(page, companies[i], account);
        debug("[", companies[i].name, "] -----------  END   -----------");
    }
}

async function loadInvoicesHistoryPage(page) {

    // sometimes (using my VPN) the scrapers face some ERR_CONNECTION_RESET, so I implemented function loadInvoicesHistoryPage (to retry) to use instead of the below
    // code. If you don't face errors as much as I do, please uncomment the Promise.all block
    /* await Promise.all([
        !(page.url().includes('/Electric/Invoice/History')) ? page.goto('https://energymanager.constellation.com/Electric/Invoice/History') : page.reload(),
        waitForInvoicesResponse(page)
    ]);
    return true;
    */
    let retryCount = 0;
    while (retryCount < 3) {
        try {
            await Promise.all([
                !(page.url().includes('/Electric/Invoice/History')) ? page.goto('https://energymanager.constellation.com/Electric/Invoice/History') : page.reload(),
                waitForInvoicesResponse(page)
            ]);
            return true;
        } catch (e) {
            debug('Error while going to invoices homepage....');
            retryCount++;
            await randomSleepDuration(debug, 1, 5);
            await browserHelper.debugCurrentPage('Failed going to homepage ' + (retryCount < 3) ? 'Retrying...' : 'Aborting...');
        }
    }
    return false;
}

async function getCompaniesListFromSelectDiv(page) {
    return await page.evaluate((selectSelector) => {
        const select = document.querySelector(selectSelector);
        if (!select) {
            return [];
        }
        const options = Array.from(select.options);
        return options.map(option => ({
            unitHierarchyId: option.getAttribute('data-unithierarchyid'), // unused but might be useful in the future
            value: option.value,
            name: option.textContent.trim()
        }));
    }, dashboardSelectors.companiesListSelectSelector);
}

async function scrapeCompanyBills(page, company, account) {

    if (!(await areWeInTheDesiredCompanyPage(page, company))) {
        await selectCompany(page, company);
    }

    // get total rows
    const totalRows = await page.$eval(dashboardSelectors.totalRowsSelector, element => element?.textContent?.trim());

    if (!(Number(totalRows))) {
        debug('[', company.name, '] : No bills found');
        await browserHelper.debugCurrentPage('[', company.name, '] : no bills found');
        return;
    }

    debug('[', company.name, '] : ', 'Found', totalRows, 'bills');

    if (totalRows > 10) { // 10 is the default page size
        debug('[', company.name, '] : Choosing to display all available invoices..');
        await Promise.all(
            [
                page.select(dashboardSelectors.paginationSelectorSize, totalRows),
                waitForInvoicesResponse(page)
            ]);

        debug('[', company.name, '] : Choosing to display all available invoices. OK.');
    }

    await randomSleepDuration(debug);

    // make sure that we got all rows before proceeding
    if (!(await didWeGetAllCompaniesInvoices(page, totalRows))) {
        await browserHelper.debugCurrentPage('[', company.name, '] : didWeGetAllCompaniesInvoices');
        debug('[', company.name, '] : Unknown problem prevented fetching all invoices!')
        return;
    }

    // here, all company's accounts bills should be fetched and rendered so we simply parse them & download pdfs :) (fetch all account's bills is optional)

    const invoices = await page.$$(dashboardSelectors.invoiceRowSelector);
    debug('[', company.name, '] : Found total of', invoices.length, 'invoices');
    const accountsWithAnAlreadyScrappedBill = [];

    for (let i = 0; i < invoices.length; i++) {
        const invoice = await invoices[i];
        const invoiceJson = {
            invoiceNumber: await invoice.$eval('td:nth-child(2)', element => element?.textContent?.trim()),
            accountNumber: await invoice.$eval('td:nth-child(3)', element => element?.textContent?.trim()),
            date: DateTime.fromFormat(await invoice.$eval('td:nth-child(4)', element => element?.textContent?.trim()), 'MMMM d, yyyy').toFormat('yyyyMMdd')
        }
        if (customPuppeteerLaunchOptions.__scrapeOnlyTheMostRecentBillForAccount && accountsWithAnAlreadyScrappedBill.includes(invoiceJson.accountNumber)) {
            debug('[', company.name, '] : Found another bill [', invoiceJson.invoiceNumber, '] for account [', invoiceJson.accountNumber, ']. To enable scraping such bills please disable __dontScrapeMoreThanASingleBillForAccount flag.');
            continue;
        }
        try {
            const targetBillFileName = `${vendor}_${invoiceJson.accountNumber}_${invoiceJson.date}_${invoiceJson.invoiceNumber}.pdf`;
            if ((await invoice.$(dashboardSelectors.viewPdfSelector)) === null) {
                debug('[', company.name, '] : A bill [', invoiceJson.accountNumber, '] was found for account [', invoiceJson.accountNumber, '] but there\'s no PDF link');
                continue;
            }
            const billPath = await invoice.$eval(dashboardSelectors.viewPdfSelector, element => element?.getAttribute('href'));
            debug('[', company.name, '] : Scraping bill [', invoiceJson.invoiceNumber, '] for account [', invoiceJson.accountNumber, '] Date', invoiceJson.date, 'Download started', billPath);
            await browserHelper.downloadAccountPDFBill(billPath, targetBillFileName, targetBillFileName);
            debug('[', company.name, '] : Scraping bill [', invoiceJson.invoiceNumber, '] for account [', invoiceJson.accountNumber, '] Date', invoiceJson.date, 'Download finished', billPath);
            accountsWithAnAlreadyScrappedBill.push(invoiceJson.accountNumber);
            await randomSleepDuration(debug);
        } catch (e) {
            debug('[', company.name, '] : Scraping bill for account [', invoiceJson.accountNumber, '] Bill [', invoiceJson.invoiceNumber, '] Date', invoiceJson.date, 'Download Failed');
            debug(e);
        }
    }

}

async function didWeGetAllCompaniesInvoices(page, totalRows) {
    try {
        const totalDisplayed = await page.$eval(dashboardSelectors.maxRowsSelector, element => element?.textContent?.trim());
        if (totalDisplayed === totalRows) {
            return true;
        }
    } catch (e) {
        return false
    }
}

async function waitForInvoicesResponse(page) {
    return await page.waitForResponse((response) => response.url().includes('/GetInvoiceHistoryGrid?') && response.status() === 200);
}

async function selectCompany(page, company) {

    /*
    this should have been the code to run, but because of ERR_CONNECTION_RESET errors sometimes I'm facing, I went with a while loop that does the same but retry in case of failure.
    // If such errors don't not occur on your end, please uncomment the below -if- block
    if (!(await areWeInTheDesiredCompanyPage(page, company))) {
     await Promise.all([
            page.select(dashboardSelectors.companiesListSelectSelector, company.value),
            waitForInvoicesResponse(page)
        ]);
    }
    return true;
     */

    let retryCount = 0;
    while (retryCount < 3) {
        try {
            if ((await areWeInTheDesiredCompanyPage(page, company))) {
                if ((await page.$(dashboardSelectors.erroReloadThePageSelector)) !== null) {
                    throw new Error("We're sorry, an unexpected error has occurred.")
                }
                return true;
            }
            await Promise.all([
                page.select(dashboardSelectors.companiesListSelectSelector, company.value),
                waitForInvoicesResponse(page)
            ]);
            return true;
        } catch (e) {
            debug("Error while selecting company. Retrying...");
            await page.reload({waitUntil: ["networkidle0"]});
            retryCount++;
            await randomSleepDuration(debug, 5, 10)
            await browserHelper.debugCurrentPage(`Failed selecting company [${company.name}] retry n=${retryCount}`);
        }
    }
    return false;
}

async function areWeInTheDesiredCompanyPage(page, company) {
    return await page.$eval(dashboardSelectors.selectedCompanySelector.split('[')[0], (element, expectedValue) => {
        return element?.getAttribute("title") === expectedValue;
    }, company.name);
}

main()
