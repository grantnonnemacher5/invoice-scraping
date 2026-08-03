require("dotenv").config()
const debug = require('debug')('ep-scraper:dominionvirginiaPower');
const path = require('path');
const browserHelperClass = require("../../helpers/browserHelper");
const fs = require("fs")
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
    filesExist
} = require("../../helpers/scraperHelpers");
const {savePuppeteerError} = require("../../helpers/errorHelpers");

const vendor = getCompanyNameFromFile(__filename);

// ─── 2FA (Gigya SAP CDC) configuration ──────────────────────────────────────
// When a new device/IP is detected, Dominion's Gigya-hosted login prompts for
// an email OTP via the #gigya-tfa-verification-screen widget. The code is
// delivered to the same mailbox as the login; for the shared
// `utilities@energyprint.com` account the message lands in
// inbox-utilities_energyprint_com.json (the same poller file AlliantEnergy /
// SaskEnergy / Ameren already use).
const INBOX_JSON_PATH = path.join(__dirname, '../../../inbox-utilities_energyprint_com.json');
const OTP_POLL_INTERVAL_MS = 8_000;
const OTP_MAX_WAIT_MS      = 180_000;     // 3 min — inbox poller refreshes ~60s
const OTP_FRESHNESS_MS     = 10 * 60_000; // accept codes no older than 10 min

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __requiresStealth: true,
    __useDefaultUserAgent: true,
    defaultNavigationTimeout: 120 * 1000,
    defaultTimeout: 120 * 1000,
    scraperId: 4,
    // headless: "new",
    headless: false,
    // defaultViewport: null,
    // userDataDir: `${process.cwd()}\\chrome-data-dir`,
    // args: ['--profile=Default --user-agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36"']
}

let loginDetails = {
    loginUrl: 'https://login.dominionenergy.com/CommonLogin?SelectedAppName=Electric',
    usernameSelector: "input[id*='loginID']",
    passwordSelector: "input[id*='password']",
    loginButtonSelector: '[value="Submit"]',
    // Post-login dashboard markers. Listed as OR alternatives because the
    // dashboard renders three layouts (see getAccountsFromDiv for the full
    // taxonomy) and not every marker is visible on every layout:
    //   - .hamburger-menu-res .notificationLink : mobile/responsive chrome.
    //     Present in the DOM on most layouts, but CSS-hidden (0×0) at desktop
    //     widths, so {visible:true} rejects it on wide viewports.
    //   - .NotificationUnreadCountWEB : desktop notification badge. Visible
    //     on the multi-portfolio layout we've historically tested against.
    //   - #billPaymentAccountDropdown : the account selector widget at the
    //     top of the dashboard. Visible on the hidden-portfolio layouts
    //     (single- and multi-account, e.g. utilities@energyprint.com) where
    //     the two markers above don't render visibly. Verified in Chrome
    //     2026-05-27 — element is 350×48 on a 3440-wide viewport.
    loginSuccessSelector: '.hamburger-menu-res .notificationLink, .NotificationUnreadCountWEB, #billPaymentAccountDropdown',
    badCredentialsSelector: "[class*='gigya-error-code'].gigya-form-error-msg",
    invalidFormDataEntered: "[class*='gigya-error-code'].gigya-form-error-msg",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    selectedAccountNumberSelector: '.selected_account_bg',
    selectPortfoliosSelector: '[validatemessage="Please select Portfolio"]',
    // The portfolio "MultiSelect" widget's clickable trigger is the inner `.Header`
    // child of the wrapper above. Clicking the wrapper itself is unreliable: when
    // the dropdown is open, the wrapper grows to contain the OptionList and the
    // click lands on an option instead of toggling the dropdown closed. Always
    // click the Header to open/close.
    selectPortfoliosHeaderSelector: '[validatemessage="Please select Portfolio"] .Header',
    selectPortfolioSelector: '.OptionList__item',
    selectAccountsItemSelector: '#billPaymentAccountDropdown [role="menuitem"]',
    areYouSureToSwitchAccountYesSelector: '.MuiDialog-paper .MuiButton-containedPrimary',
    switchAccountLoadingSpinner: '.DashboardPage .loading-bg',
    viewCurrentBillDetailsSelector: '.blue-background-link[href="#/ViewBill"]',
    portfolioViewBillsSelector: 'a[href="#/ViewBill"]',
    currentBillDetailsApiPath: '/api/1/bill/current',
    billDetailsApiPath: '/api/1/bill/GetBillandInvoiceHistory?',
    portfolioAccountsBillsApiPath: '/api/1/Account/GetAccountBalance',
    // Each .billsummaryfooter has TWO anchors: "View Your Detailed Bill PDF"
    // (first, no class) and "Download Your Detailed Bill PDF" (.btn-download-pdf).
    // querySelector(.billsummaryfooter a) silently picks the View anchor — which
    // opens the PDF in Chrome's built-in viewer under native Chrome instead of
    // triggering a download. Always target the explicit download anchor.
    downloadPDFSelector: '.billsummaryfooter a.btn-download-pdf',
    rowsPerPageSelector: 'select[aria-label="rows per page"]',
    accountsLoadingSelector: '.container .loading-bg',
    invoiceAccountNumberSelector: '[data-label="account Number"] span',
    maxBillsToDisplay: "5000", // // set pagination to display all records in a single page by using a high number (100% frontend pagination)
    // maxPortfoliosToScrape: 5,  // only used locally for development
    // maxPortfolioInvoicesToDownload: 5,  // only used locally for development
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
            await logInWithOptional2FA(loginDetails);
            await randomSleepDuration(debug, 25,30)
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

// Discover the account-number list on the post-login dashboard. Handles the
// three layouts we've observed in the wild:
//
//   (A) Multi-portfolio: the "Please select Portfolio" chrome is visible.
//       Return `false` so the caller routes to scrapePortfoliosAccounts.
//
//   (B) Hidden-portfolio, multi-account: no portfolio chrome, but the
//       #billPaymentAccountDropdown bootstrap-select renders ≥1
//       [role="menuitem"] rows (one per site/account). Return their `value`
//       attributes.
//
//   (C) Hidden-portfolio, single-account (utilities@energyprint.com pattern,
//       confirmed via Chrome 2026-04-16): no portfolio chrome, dropdown
//       either absent or empty, but the dashboard header still shows the
//       loaded account via .selected_account_bg[value="..."]. Return a
//       one-element list so the caller scrapes that account directly —
//       scrapeAccount's selectHiddenPortfolioAccount step is skipped when the
//       requested account is already the selected one.
//
// The dropdown in layout (B) populates its menuitem rows asynchronously after
// the dashboard mounts — the pre-fix $$eval frequently landed before any
// items existed and returned []. We wait up to 15s for either kind of account
// chrome before committing to (C).
async function getAccountsFromDiv(page) {
    // Case A: portfolio flow.
    if (await page.$(dashboardSelectors.selectPortfoliosSelector)) {
        return false;
    }

    // Wait for EITHER the dropdown items OR the selected-account marker so
    // we don't eat the full 15s timeout on single-account layouts.
    await page.waitForFunction(
        (itemSel, selSel) => {
            return document.querySelectorAll(itemSel).length > 0 ||
                   !!document.querySelector(selSel);
        },
        { timeout: 15_000, polling: 500 },
        dashboardSelectors.selectAccountsItemSelector,
        dashboardSelectors.selectedAccountNumberSelector,
    ).catch(() => null);

    // Case B: dropdown items present.
    const fromDropdown = await page.$$eval(
        dashboardSelectors.selectAccountsItemSelector,
        els => els.map(el => el.getAttribute('value')).filter(Boolean),
    );
    if (fromDropdown.length > 0) return fromDropdown;

    // Case C: single-account fallback via .selected_account_bg.
    const fallback = await page.$eval(
        dashboardSelectors.selectedAccountNumberSelector,
        el => el.getAttribute('value'),
    ).catch(() => null);
    if (fallback) {
        debug(`[${loginDetails.online_access_username}]: no dropdown items — falling back to single-account layout (${fallback})`);
        return [fallback];
    }

    return [];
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

    // get portfolios by opening the select portfolios dropdown
    debug(`[${loginDetails.online_access_username}]: Clicking on select portfolios...`);
    await randomSleepDuration(debug);
    await openPortfolioDropdown(page);
    debug(`[${loginDetails.online_access_username}]: Clicked on select portfolios...`);

    const portfolios = await page.$$eval(dashboardSelectors.selectPortfolioSelector, els => els.map(el => el.textContent?.replace('Portfolio:', '').trim()));
    debug(`[${loginDetails.online_access_username}]: found ${portfolios.length} portfolios...`, JSON.stringify(portfolios));
    await closePortfolioDropdown(page);

    await randomSleepDuration(debug);

    await setPaginationToDisplayAllRecords(page, dashboardSelectors.maxBillsToDisplay);
    // Read this AFTER the dropdown is closed — when open, the wrapper textContent
    // includes every option label (e.g. "Damuth1 Damuth1Default Damuth2 Damuth3")
    // and the equality check below silently fails for the default portfolio.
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
            await randomSleepDuration(debug, 2, 4);
            await openPortfolioDropdown(page);
            const [response] = await Promise.all([
                page.waitForResponse(response => response.url().includes(dashboardSelectors.portfolioAccountsBillsApiPath) && response.request().method() === 'POST' && response.status() === 200),
                selectPortfolioOption(page, portfolio),
                page.waitForSelector(dashboardSelectors.accountsLoadingSelector, {visible: true})
            ]);
            await waitForBillsToDisplay(page, portfolio, response);
        }

        debug(`[${loginDetails.online_access_username}][Portfolio: ${portfolio}]: Portfolio selected...`);

        await scrapePortfolioAccounts(page, portfolio, acctNums);
    }
}

// Open the portfolio MultiSelect by clicking its inner .Header (toggling the
// outer wrapper is unreliable — see selector comment above). Retries up to 3
// times if the dropdown doesn't actually expand, and fails loudly so callers
// don't proceed against a closed dropdown.
async function openPortfolioDropdown(page) {
    for (let attempt = 1; attempt <= 3; attempt++) {
        const expanded = await page.$eval(
            dashboardSelectors.selectPortfoliosHeaderSelector,
            el => el.getAttribute('aria-expanded') === 'true',
        ).catch(() => false);
        if (expanded) {
            await page.waitForSelector(dashboardSelectors.selectPortfolioSelector, {visible: true, timeout: 5000})
                .catch(() => null);
            return;
        }
        await browserHelper.elementClickUsingEvaluate(dashboardSelectors.selectPortfoliosHeaderSelector);
        try {
            await page.waitForSelector(dashboardSelectors.selectPortfolioSelector, {visible: true, timeout: 5000});
            return;
        } catch (_) {
            debug(`openPortfolioDropdown: attempt ${attempt} did not open the dropdown — retrying`);
        }
    }
    throw new Error('Could not open portfolio dropdown after 3 attempts');
}

async function closePortfolioDropdown(page) {
    const expanded = await page.$eval(
        dashboardSelectors.selectPortfoliosHeaderSelector,
        el => el.getAttribute('aria-expanded') === 'true',
    ).catch(() => false);
    if (!expanded) return;
    await browserHelper.elementClickUsingEvaluate(dashboardSelectors.selectPortfoliosHeaderSelector);
    await page.waitForFunction(
        sel => document.querySelector(sel)?.getAttribute('aria-expanded') !== 'true',
        {timeout: 5000},
        dashboardSelectors.selectPortfoliosHeaderSelector,
    ).catch(() => null);
}

// Select a portfolio in the open dropdown. The .OptionList__item label.Option
// uses React-16 synthetic events: `.click()` is a no-op because the only
// selection handler attached is `onMouseDown`. We dispatch that handler
// directly with a synthetic event, the same approach DukeEnergy uses for the
// same widget family.
async function selectPortfolioOption(page, portfolioName) {
    const result = await page.evaluate((itemSel, name) => {
        const items = Array.from(document.querySelectorAll(itemSel));
        const target = items.find(li => (li.textContent || '').includes(name));
        if (!target) return {ok: false, reason: 'item_not_found', count: items.length};

        const label = target.querySelector('label.Option') || target;
        const handlerKey = Object.keys(label).find(k => k.startsWith('__reactEventHandlers'));
        const handlers = handlerKey ? label[handlerKey] : null;
        if (!handlers || typeof handlers.onMouseDown !== 'function') {
            return {ok: false, reason: 'no_onMouseDown_handler'};
        }

        const rect = label.getBoundingClientRect();
        try {
            handlers.onMouseDown({
                type: 'mousedown',
                target: label,
                currentTarget: label,
                bubbles: true,
                cancelable: true,
                button: 0,
                buttons: 1,
                clientX: rect.left + 5,
                clientY: rect.top + 5,
                preventDefault() {},
                stopPropagation() {},
                persist() {},
                nativeEvent: {button: 0},
            });
            return {ok: true};
        } catch (e) {
            return {ok: false, reason: 'onMouseDown_threw', message: e.message};
        }
    }, dashboardSelectors.selectPortfolioSelector, portfolioName);

    if (!result.ok) {
        throw new Error(`Failed to select portfolio "${portfolioName}": ${result.reason}${result.message ? ' — ' + result.message : ''}`);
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

    // Capture the PDF blob and write it directly. With native Chrome, the page's
    // Blob → URL.createObjectURL → <a download> sequence routes the PDF through
    // the built-in viewer instead of the download path, so the prior
    // "click + watch the download dir for a UUID file" approach never sees a
    // file. Patching createObjectURL inside the page captures the blob URL
    // synchronously the moment it's minted; we then fetch it and ferry the bytes
    // back via base64.
    const pdfBuffer = await captureBlobPdfOnClick(page, downloadPDFSelector);
    if (!pdfBuffer || pdfBuffer.length < 500) {
        throw new Error(`[${accountNumber}] PDF capture returned ${pdfBuffer ? pdfBuffer.length + ' bytes' : 'no data'}`);
    }

    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    fs.writeFileSync(targetFilePath, pdfBuffer);
    debug(`[${loginDetails.online_access_username}][Account Number: ${accountNumber}]: saved [${targetFileName}] (${pdfBuffer.length} bytes)`);
}

// Click `clickSelector` and return the resulting application/pdf blob as a
// Node Buffer. Steps:
//   1. Monkey-patch URL.createObjectURL to record any application/pdf blob
//      url that gets minted, and suppress any blob-targeted window.open the
//      page might fire to keep the active tab focused.
//   2. Click the download anchor through page.evaluate so React's onClick
//      runs in the page context (matches project convention).
//   3. Poll for a captured blob url (up to 30s) — the page assembles it
//      synchronously after fetch resolves, so this is usually instant.
//   4. fetch() the blob inside the page, read it as a base64 data URL with
//      FileReader, and return base64 to Node.
//   5. Always restore the original createObjectURL / window.open so the
//      patches don't leak across rows.
async function captureBlobPdfOnClick(page, clickSelector) {
    await page.evaluate(() => {
        if (window.__dvpBlobOriginal) return; // idempotent
        window.__dvpBlobUrl = null;
        window.__dvpBlobOriginal = URL.createObjectURL.bind(URL);
        URL.createObjectURL = function(obj) {
            const url = window.__dvpBlobOriginal(obj);
            if (obj && obj.type === 'application/pdf' && !window.__dvpBlobUrl) {
                window.__dvpBlobUrl = url;
            }
            return url;
        };
        window.__dvpOpenOriginal = window.open;
        window.open = function(url) {
            if (typeof url === 'string' && url.startsWith('blob:')) return null;
            return window.__dvpOpenOriginal.apply(this, arguments);
        };
    });

    try {
        await browserHelper.elementClickUsingEvaluate(clickSelector);

        await page.waitForFunction(() => !!window.__dvpBlobUrl, {timeout: 30_000, polling: 250});

        const result = await page.evaluate(async () => {
            const url = window.__dvpBlobUrl;
            const resp = await fetch(url);
            const blob = await resp.blob();
            const base64 = await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result).split(',')[1]);
                reader.onerror = () => reject(new Error('FileReader error: ' + reader.error));
                reader.readAsDataURL(blob);
            });
            return {base64, size: blob.size, type: blob.type};
        });

        if (!result?.base64) throw new Error('blob fetch returned no base64 payload');
        return Buffer.from(result.base64, 'base64');
    } finally {
        await page.evaluate(() => {
            if (window.__dvpBlobOriginal) {
                URL.createObjectURL = window.__dvpBlobOriginal;
                delete window.__dvpBlobOriginal;
            }
            if (window.__dvpOpenOriginal) {
                window.open = window.__dvpOpenOriginal;
                delete window.__dvpOpenOriginal;
            }
            window.__dvpBlobUrl = null;
        }).catch(() => {});
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Login with optional Gigya email-OTP 2FA.
//
// Replaces browserHelper.logIn for this scraper because Dominion's Gigya
// widget renders an in-page #gigya-tfa-verification-screen when a new device/
// IP needs to be verified, and the default logIn() can't handle that — it only
// has slots for badCreds / success / securityQuestion / twoFA (the last of
// which just throws). When 2FA is not triggered we still fall through to the
// dashboard just like before.
//
// Flow (verified via Chrome on login.dominionenergy.com, 2026-04-16):
//   1. Fill username + password in the .gigya-login-form, click Submit.
//   2. Wait for EITHER:
//        - myaccount.dominionenergy.com in location.href → no 2FA (success)
//        - loginSuccessSelector visible                  → no 2FA (success)
//        - #gigya-tfa-verification-screen visible         → 2FA required
//        - badCredentialsSelector visible                 → bail
//   3. If 2FA (Gigya auto-emails the OTP when this screen renders — there is
//      NO separate "Send Code" step):
//        a) Poll inbox-utilities_energyprint_com.json for a fresh Dominion
//           verification email (matched on sender + subject + recency
//           relative to credential submit time).
//        b) Type the 6-digit code into
//           #gigya-tfa-verification-screen input[name="emailCode_0"].
//        c) Click Submit (input.gigya-input-submit[value="Submit"]).
//        d) On failure, click .gigya-tfa-resend-code to request a new code
//           and retry (up to MAX_ATTEMPTS).
//   4. Success = cross-host navigation to myaccount.dominionenergy.com
//      followed by loginSuccessSelector appearing on the dashboard.
// ─────────────────────────────────────────────────────────────────────────────
async function logInWithOptional2FA(ld) {
    const page = await browserHelper.getPage();
    // Match the desktop viewport our other scrapers (e.g. CornBeltEnergy) use.
    // Puppeteer's default viewport is 800×600, which trips Dominion's
    // responsive breakpoints: at small widths #billPaymentAccountDropdown and
    // similar dashboard chrome collapse to 0×0, so waitForSelector({visible:true})
    // never resolves on the hidden-portfolio layout.
    await page.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 2 });
    const username = ld.online_access_username;

    debug(`[${username}] Navigating to login page…`);
    await page.goto(ld.loginUrl, { waitUntil: 'networkidle2', timeout: 90_000 });

    await page.waitForSelector(ld.usernameSelector, { visible: true, timeout: 60_000 });
    await randomSleepDuration(debug, 1, 3);

    // Fill username + password via the native setter so Gigya's React-ish
    // form picks up the change event.
    await page.evaluate((uSel, pSel, u, p) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        const userEl = document.querySelector(uSel);
        const passEl = document.querySelector(pSel);
        if (userEl) {
            setter.call(userEl, u);
            userEl.dispatchEvent(new Event('input', { bubbles: true }));
            userEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
        if (passEl) {
            setter.call(passEl, p);
            passEl.dispatchEvent(new Event('input', { bubbles: true }));
            passEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }, ld.usernameSelector, ld.passwordSelector, ld.online_access_username, ld.online_access_password);

    await randomSleepDuration(debug, 1, 2);

    // Remember when we submitted so the OTP poller can reject stale emails.
    const loginSubmitTime = Date.now();

    // Click Submit via .evaluate (project convention + Gigya triggers its own
    // submit handler).
    await page.evaluate((sel) => {
        const btn = document.querySelector(sel);
        if (btn) btn.click();
    }, ld.loginButtonSelector);
    debug(`[${username}] Credentials submitted`);

    // Wait for the next page state: dashboard, bad-creds message, or the
    // Gigya 2FA verification screen.
    //
    // The visible 2FA screen (verified in Chrome 2026-04-16) is
    //   #gigya-tfa-verification-screen
    // containing:
    //   - .gigya-tfa-verification-method.tfa-email-method  (device card)
    //   - input[name="emailCode_0"].gigya-code-input       (code entry)
    //   - button.gigya-tfa-resend-code                      ("Resend …")
    //   - input.gigya-input-submit[value="Submit"]          (Verify)
    //
    // There is no separate "Send Code" step — Gigya emails the code
    // automatically when this screen becomes visible.
    //
    // On successful login (with or without 2FA) Gigya redirects to
    //   https://myaccount.dominionenergy.com/portal/#/dashboard
    // so success also needs to check the URL host, not only
    // loginSuccessSelector which lives on the dashboard DOM.
    const TFA_SCREEN_SEL = '#gigya-tfa-verification-screen';
    const resultState = await page.waitForFunction(
        (tfaSel, successSel, badSel) => {
            function vis(el) {
                return !!el && (el.offsetWidth > 0 || el.offsetHeight > 0);
            }
            if (/myaccount\.dominionenergy\.com/.test(location.href)) return 'success';
            if (vis(document.querySelector(successSel))) return 'success';
            if (vis(document.querySelector(tfaSel))) return 'tfa';
            const bad = document.querySelector(badSel);
            if (vis(bad) && (bad.textContent || '').trim()) return 'bad';
            return false;
        },
        { timeout: 120_000, polling: 750 },
        TFA_SCREEN_SEL,
        ld.loginSuccessSelector,
        ld.badCredentialsSelector,
    ).then(h => h.jsonValue()).catch(err => {
        // A cross-host navigation to myaccount.dominionenergy.com tears
        // down the waitForFunction context. Treat that as success — the
        // final page.waitForSelector below is the real arbiter.
        if (/Execution context was destroyed|Target closed|frame got detached/i.test(err.message || '')) return 'success';
        throw err;
    });

    if (resultState === 'bad') {
        const msg = await page.$eval(ld.badCredentialsSelector, el => (el.textContent || '').trim()).catch(() => 'unknown');
        throw new Error(`Bad credentials | ${msg}`);
    }

    if (resultState === 'success') {
        debug(`[${username}] Logged in (no 2FA prompt)`);
        return;
    }

    debug(`[${username}] 2FA challenge detected — running Gigya email OTP flow`);
    await handleGigyaEmailOTP(page, username, loginSubmitTime);

    // Final check: at least one dashboard widget should be visible. We use
    // waitForFunction rather than waitForSelector({visible:true}) because
    // page.waitForSelector('A, B, C', {visible:true}) only checks visibility
    // on the first DOM-order match — if that one is 0×0 (e.g. the empty
    // .notificationLink badge on accounts with no unread notifications),
    // Puppeteer waits forever instead of trying the next alternative. We
    // iterate every match in loginSuccessSelector and accept any that has a
    // non-zero bounding box.
    await page.waitForFunction(
        (sel) => {
            for (const el of document.querySelectorAll(sel)) {
                const r = el.getBoundingClientRect();
                if (r.width > 0 || r.height > 0) return true;
            }
            return false;
        },
        { timeout: 90_000, polling: 500 },
        ld.loginSuccessSelector,
    );
    debug(`[${username}] Successfully logged in after 2FA`);
}

// Drive Gigya's email-OTP verification screen on login.dominionenergy.com.
//
// Verified in Chrome, 2026-04-16:
//   Screen container:  #gigya-tfa-verification-screen
//   Email method card: .gigya-tfa-verification-method.tfa-email-method
//   Code input:        #gigya-tfa-verification-screen input[name="emailCode_0"]
//                      (also .gigya-code-input)
//   Resend button:     #gigya-tfa-verification-screen button.gigya-tfa-resend-code
//   Verify button:     #gigya-tfa-verification-screen input.gigya-input-submit[value="Submit"]
//
// Gigya sends the code email automatically when this screen becomes visible,
// so there is NO separate "Send Code" click. On success, the page navigates
// cross-host to https://myaccount.dominionenergy.com/portal/#/dashboard, which
// tears down the login page's JS context — we detect that via URL check and
// swallow "Execution context was destroyed" errors from waitForFunction.
async function handleGigyaEmailOTP(page, username, loginSubmitTime) {
    const TFA_CODE_SEL   = '#gigya-tfa-verification-screen input[name="emailCode_0"], #gigya-tfa-verification-screen input.gigya-code-input';
    const TFA_SUBMIT_SEL = '#gigya-tfa-verification-screen input.gigya-input-submit[value="Submit"]';
    const TFA_RESEND_SEL = '#gigya-tfa-verification-screen button.gigya-tfa-resend-code';

    // ── 1. Wait for the code-entry input to be visible. ─────────────────────
    // The TFA screen was already detected by the caller; we just need the
    // input to finish rendering before we try to type into it.
    await page.waitForFunction((sel) => {
        const el = document.querySelector(sel);
        return !!el && (el.offsetWidth > 0 || el.offsetHeight > 0);
    }, { timeout: 60_000, polling: 500 }, TFA_CODE_SEL);

    // Gigya already emailed the code when the TFA screen rendered — that
    // moment is effectively our "send time" for freshness filtering. Use the
    // provided loginSubmitTime as a safe floor in case we raced ahead.
    let otpRequestTime = loginSubmitTime;
    debug(`[${username}] TFA screen visible — Gigya dispatched email OTP automatically`);

    // ── 2. Poll inbox, type code, submit. Retry on rejection with a fresh code.
    const MAX_ATTEMPTS = 3;
    let submitted = false;
    let lastUsedCode = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS && !submitted; attempt++) {
        const code = await waitForFreshDominionOtpCode(username, otpRequestTime);
        if (!code) throw new Error(`[${username}] Dominion OTP code not received within ${OTP_MAX_WAIT_MS / 1000}s`);
        if (code === lastUsedCode) {
            debug(`[${username}] Only stale code available — requesting a new one via Resend`);
            await page.evaluate((sel) => { const b = document.querySelector(sel); if (b) b.click(); }, TFA_RESEND_SEL);
            otpRequestTime = Date.now();
            await new Promise(r => setTimeout(r, 3000));
            attempt--; // don't burn an attempt on an immediate no-op
            continue;
        }
        lastUsedCode = code;
        debug(`[${username}] Entering OTP code (attempt ${attempt})`);

        await page.evaluate((sel, c) => {
            const input = document.querySelector(sel);
            if (!input) return false;
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(input, c);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
            return true;
        }, TFA_CODE_SEL, code);

        await new Promise(r => setTimeout(r, 500));

        // Click Verify. Race the click against the cross-host navigation so
        // we don't miss a fast redirect to myaccount.dominionenergy.com.
        const navPromise = page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 30_000 }).catch(() => null);
        const clicked = await page.evaluate((sel) => {
            const btn = document.querySelector(sel);
            if (!btn) return false;
            btn.click();
            return true;
        }, TFA_SUBMIT_SEL);
        if (!clicked) {
            debug(`[${username}] Submit button not found on TFA screen; retrying`);
            await navPromise;
            continue;
        }

        // Wait for either (a) cross-host redirect to dashboard,
        // (b) a Gigya error surfacing on the TFA screen, or (c) nav complete.
        const outcome = await Promise.race([
            navPromise.then(() => 'ok'),
            page.waitForFunction(() => {
                if (/myaccount\.dominionenergy\.com/.test(location.href)) return 'ok';
                const err = Array.from(document.querySelectorAll('#gigya-tfa-verification-screen .gigya-error-msg, #gigya-tfa-verification-screen .gigya-form-error-msg, #gigya-tfa-verification-screen [class*="gigya-error-code"]'))
                    .map(e => (e.textContent || '').trim())
                    .find(t => t);
                if (err) return err;
                return false;
            }, { timeout: 25_000, polling: 500 }).then(h => h.jsonValue()).catch(() => false),
        ]);

        // Final URL truth-check — handles races between navPromise resolving
        // "ok" and the page content not yet matching the success selector.
        if (outcome === 'ok' || /myaccount\.dominionenergy\.com/.test(page.url())) {
            submitted = true;
            debug(`[${username}] OTP accepted (redirected to dashboard)`);
            break;
        }
        debug(`[${username}] OTP attempt ${attempt} not accepted (${outcome || 'no response'}); requesting a new code via Resend`);
        await page.evaluate((sel) => { const b = document.querySelector(sel); if (b) b.click(); }, TFA_RESEND_SEL);
        otpRequestTime = Date.now();
        await new Promise(r => setTimeout(r, 3000));
    }

    if (!submitted) throw new Error(`[${username}] Failed to complete Dominion 2FA after ${MAX_ATTEMPTS} attempts`);
}

// Poll inbox-utilities_energyprint_com.json for a fresh Dominion OTP email.
async function waitForFreshDominionOtpCode(username, sinceMs) {
    const deadline = Date.now() + OTP_MAX_WAIT_MS;
    let lastSeenId = null;

    while (Date.now() < deadline) {
        const best = readLatestDominionOtp(sinceMs);
        if (best && best.internetMessageId !== lastSeenId) {
            lastSeenId = best.internetMessageId;
            const ageMs = Date.now() - best.receivedAtMs;
            if (ageMs < OTP_FRESHNESS_MS) return best.value;
            debug(`[${username}] Found a Dominion OTP but it's ${Math.round(ageMs/1000)}s old — waiting for a fresher one`);
        }
        await new Promise(r => setTimeout(r, OTP_POLL_INTERVAL_MS));
    }
    return null;
}

function readLatestDominionOtp(sinceMs) {
    let raw;
    try {
        raw = fs.readFileSync(INBOX_JSON_PATH, 'utf8');
    } catch (e) {
        debug(`readLatestDominionOtp: cannot read inbox: ${e.message}`);
        return null;
    }

    const emails = safeParseInboxJson(raw);
    let best = null;
    for (const e of emails) {
        const info = extractDominionOtp(e);
        if (!info) continue;
        if (!Number.isFinite(info.receivedAtMs)) continue;
        if (info.receivedAtMs < sinceMs - 30_000) continue; // ignore stale
        if (!best || info.receivedAtMs > best.receivedAtMs) best = info;
    }
    return best;
}

// The inbox file is rewritten in place by an external poller; occasionally we
// read it mid-write. Peel off the first balanced JSON array.
function safeParseInboxJson(raw) {
    if (!raw || typeof raw !== 'string') return [];
    try { return JSON.parse(raw); } catch (_) { /* fall through */ }
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (inStr) {
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
        } else {
            if (ch === '"') inStr = true;
            else if (ch === '[') depth++;
            else if (ch === ']') {
                depth--;
                if (depth === 0) { end = i; break; }
            }
        }
    }
    if (end > 0) {
        try { return JSON.parse(raw.slice(0, end + 1)); } catch (_) { /* noop */ }
    }
    return [];
}

function extractDominionOtp(email) {
    const from = email.from || '';
    const subject = email.subject || '';
    const body = email.bodyText || email.bodyPreview || '';

    // Match only real Dominion verification messages.
    if (!/dominionenergy\.com/i.test(from) && !/Dominion Energy/i.test(from)) return null;
    // Subject usually contains "verification code" or "one-time" / "authentication".
    if (!/(verification|one[- ]time|authentic|security code|login)/i.test(subject)) return null;

    // Most Gigya-powered Dominion messages state the code on its own line, e.g.
    //   "Your verification code is: 123456"
    // or
    //   "...code: 123456"
    // A bare 6-digit fallback catches layout variations too.
    let m = body.match(/(?:verification code|security code|one[- ]time code|code is|code:)\D{0,20}(\d{6})/i);
    if (!m) m = body.match(/\b(\d{6})\b/);
    if (!m) return null;

    const tsRaw = email.receivedDateTime || email.sentDateTime || email.date || email.receivedAt;
    const receivedAtMs = tsRaw ? Date.parse(tsRaw) : NaN;
    return {
        value: m[1],
        receivedAtMs,
        internetMessageId: email.internetMessageId || email.id || null,
    };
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
