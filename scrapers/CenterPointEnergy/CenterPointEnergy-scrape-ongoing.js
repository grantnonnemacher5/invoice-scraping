require("dotenv").config()
const debug = require('debug')('ep-scraper:centerpointenergy');
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const browserHelperClass = require("../../helpers/browserHelper");
const fs = require("fs")
const path = require("path")
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
    sleep,
} = require("../../helpers/scraperHelpers");
const { savePuppeteerError } = require("../../helpers/errorHelpers");

const company = getCompanyNameFromFile(__filename);

// ─── 2FA inbox JSON ────────────────────────────────────────────────────────────
// CenterPoint sends MFA codes to utilities@energyprint.com.
// An external poller refreshes this file ~every minute.
// Path is project root (ScraperBuilder/), 3 directories above this file.
const INBOX_JSON_PATH = path.join(__dirname, '../../../inbox-utilities_energyprint_com.json');

const customPuppeteerLaunchOptions = {
    headless: false,
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36 Edg/119.0.0.0",
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 180 * 1000, // this website takes long to load, at least when I use NordVPN
    __scrapeHiddenBills: true,
    __downloadPath: null,
    __enablePageDebugging: false, // useful to debug the page screenshot and html
    scraperId: 15,
    ignoreHTTPSErrors: true, // Ignore SSL certificate errors
    // CenterPoint's B2C login keeps persistent connections open (analytics,
    // telemetry, etc.) that prevent networkidle0 from ever resolving.
    // networkidle2 (≤2 open connections for 500ms) is the standard choice for
    // SPAs and resolves reliably after the B2C form navigates.
    __postSubmitWaitOptions: { waitUntil: 'networkidle2' },
}

let loginDetails = {
    loginUrl: "https://myaccount.centerpointenergy.com/MyAccounts/Index",
    usernameSelector: "#signInName",
    passwordSelector: "#password",
    loginButtonSelector: "button#next",
    // Login success indicators — ANY of these being visible means we're on the
    // account list / dashboard. We use a compound selector (not just #lnkSignOut)
    // because the sign-out link sometimes isn't visible immediately (it can live
    // in a header menu that renders later), which would otherwise cause
    // browserHelper.logIn to time out on sessions that DON'T require 2FA.
    // These match the dashboard selectors used later in scrapeBillsFromPage.
    loginSuccessSelector: "#lnkSignOut, #dvExpandCollapse, .row[id*='accountInfo'], #hlViewBill",
    badCredentialsSelector: "p.errorParagraph",
    invalidFormDataEntered: '.itemLevel[role="alert"]',
    // 2FA detection (verified 2026-04-15):
    //   CenterPoint's B2C flow has two possible MFA landing pages:
    //     Page 1 – Method selection:  visible styled radio "#custom_email"
    //              (NOTE: the underlying "#mfaMethod_email" is hidden with zero
    //              dimensions, so browserHelper's waitForSelector(..., { visible: true })
    //              cannot match it — always target the styled copy.)
    //     Page 2 – Email verification: "Send Code" button
    //              "#PromptEmailPage-Step-01-OtpEmailVerificationControl_but_send_code"
    //   Using a compound selector here makes detection robust regardless of which
    //   page loads first. browserHelper.logIn throws "Two factor | ..." when it
    //   sees either, and main() calls handle2FA() to complete the flow.
    twoFASelector: "#custom_email, #PromptEmailPage-Step-01-OtpEmailVerificationControl_but_send_code",
    securityQuestionSelector: null, // Not used by CenterPoint
    removeCustomAttribute: {selector: "#signInName", attribute: "pattern"}, // some chrome versions throw an error when a pattern is invalid
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    expandCollapseAccountsInfoDivs: '#dvExpandCollapse .btn-expand',
    accountInfoDiv: ".row[id*='accountInfo']",
    viewBillLink: "#hlViewBill",
    accountNum: "p > span[data-bind*='text:AccountBasicData'],.detail-box.account-box p span[data-bind='text: AccountBasicDataInfo.AccountNumberWithCheckDigit']",
    accountNumberInsideGlobalAccountRow: 'p > span',
    accountsRows: '[id*=HasAccess]',
    billHrefSelector: '[href*="/billing/ViewBillPdf?"]',
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);
const EXCLUDED_USERNAMES = ['********', 'ap@homfurniture.com', "mandy@lwestdev.com", "jjones2@isd271.org"]

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(company);
    const {uniqueAccounts, acctNums} = await getAccounts(3, {EXCLUDED_USERNAMES, dateThreshold: 32});
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${company} | ${loginDetails.online_access_username} ======================================================`);
        const baseError = {
            utility_company_scraper_id: 15,
            online_access_username: loginDetails.online_access_username,
        }
        try {
            // Login — 2FA is optional: some sessions require it, others don't.
            // browserHelper.logIn throws "Two factor | ..." when it detects the
            // MFA method selection page (#mfaMethod_email). We catch that here and
            // complete the email verification flow before continuing to scrape.
            try {
                await browserHelper.logIn(loginDetails);
            } catch (err) {
                if (err.message && err.message.includes('Two factor')) {
                    debug(`[2FA] MFA triggered for ${loginDetails.online_access_username}, handling email flow...`);
                    await handle2FA(browserHelper.page);
                } else {
                    throw err;
                }
            }
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            debug("Error scrapping account: ", err)
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${company} | ${loginDetails.online_access_username} ======================================================`);
    }

    await browserHelper.closeBrowser();
    process.exit()
}

// ─── 2FA: Complete CenterPoint's email MFA flow ───────────────────────────────
//
// CenterPoint uses a two-page Microsoft B2C MFA flow (verified 2026-04-15):
//
//   Page 1 – Method selection  (URL: .../CombinedSigninAndSignup/confirmed):
//     #mfaMethod_email   – Email radio button (also #custom_email for the styled copy)
//     #continue          – Continue button
//
//   Page 2 – Email verification (URL: .../SelfAsserted/confirmed):
//     #maskedEmail       – Shows the masked recipient address (e.g. u*****6@energyprint.com)
//     #PromptEmailPage-Step-01-OtpEmailVerificationControl_but_send_code  – "Send Code" button
//     #verificationCode  – 6-digit code input
//     #PromptEmailPage-Step-01-OtpEmailVerificationControl_but_verify_code – "Verify Code" button
//     #continue          – Continue to dashboard (enabled after successful verify)
//
// The 6-digit code is emailed to utilities@energyprint.com. We read it from
// INBOX_JSON_PATH, which is refreshed by an external poller ~every minute.
//
async function handle2FA(page) {

    // ── Step 1: Select "Email" on the method selection page and proceed ────────
    // Detect the method-selection page by the VISIBLE styled radio (#custom_email).
    // The underlying native radio (#mfaMethod_email) is present but hidden, so a
    // visibility check on it would always return false.
    const onMethodPage = await page.evaluate(() => {
        const el = document.querySelector('#custom_email');
        if (!el) return false;
        return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    });
    if (onMethodPage) {
        debug('[2FA] Method selection page detected — selecting Email option...');
        await page.evaluate(() => {
            // Click the styled copy (visible) — it drives the underlying radio.
            // Also click the native radio as a belt-and-suspenders measure in
            // case the styled binding is late to initialise.
            const styled = document.querySelector('#custom_email');
            if (styled) styled.click();
            const native = document.querySelector('#mfaMethod_email');
            if (native) native.click();
        });
        await sleep(400);
        debug('[2FA] Clicking Continue...');
        await page.evaluate(() => document.querySelector('#continue').click());
        // Wait for the Email Verification page to render
        await page.waitForSelector(
            '#PromptEmailPage-Step-01-OtpEmailVerificationControl_but_send_code',
            { visible: true, timeout: 30000 }
        );
        debug('[2FA] Email Verification page ready');
    } else {
        // If method was pre-selected (e.g. only email available), we may land
        // directly on the verification page — nothing to do here.
        debug('[2FA] Already on Email Verification page (method pre-selected)');
    }

    // ── Step 2: Click "Send Code" to dispatch the email ───────────────────────
    const sendCodeAt = new Date();
    debug('[2FA] Clicking "Send Code"...');
    await page.evaluate(() => {
        document.querySelector(
            '#PromptEmailPage-Step-01-OtpEmailVerificationControl_but_send_code'
        ).click();
    });

    // Wait for the code input to become visible (it's rendered/shown only
    // after "Send Code" is clicked). Using a real wait here is much more
    // reliable than a bare sleep.
    try {
        await page.waitForSelector('#verificationCode', { visible: true, timeout: 30000 });
    } catch (e) {
        debug('[2FA] WARNING: #verificationCode did not become visible within 30s after Send Code');
    }

    // ── Step 3: Poll inbox JSON for a fresh CenterPoint MFA email ─────────────
    const code = await pollInboxForCode(sendCodeAt, {
        timeoutMs: 180000,       // 3 minutes total
        initialWaitMs: 10000,    // give mailer a head start before first read
        pollIntervalMs: 5000,    // re-read every 5 seconds thereafter
        clockSkewToleranceMs: 60000, // accept emails up to 60 s before our click
    });
    debug(`[2FA] Retrieved code from inbox`);

    // ── Step 4: Fill the 6-digit code into the input ──────────────────────────
    await page.evaluate((c) => {
        const input = document.querySelector('#verificationCode');
        if (!input) throw new Error('[2FA] #verificationCode input not found on page');
        input.focus();
        input.value = c;
        input.dispatchEvent(new Event('input',  { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
    }, code);

    // ── Step 5: Click "Verify Code" ───────────────────────────────────────────
    await sleep(400);
    debug('[2FA] Clicking "Verify Code"...');
    await page.evaluate(() => {
        document.querySelector(
            '#PromptEmailPage-Step-01-OtpEmailVerificationControl_but_verify_code'
        ).click();
    });

    // ── Step 6: Wait for either the dashboard (auto-navigation) or the ─────────
    //           Continue button to become enabled.
    //
    // Observed behaviour (2026-04-15): clicking "Verify Code" sometimes
    // auto-submits the form and navigates straight to the dashboard, which
    // destroys the execution context mid-script. Other times it simply
    // enables the separate "Continue" button that must be clicked next.
    // We race both outcomes and handle either.
    debug('[2FA] Waiting for dashboard or Continue button...');
    let postVerify = null;
    try {
        postVerify = await Promise.race([
            page.waitForSelector(loginDetails.loginSuccessSelector, { visible: true, timeout: 60000 })
                .then(() => 'dashboard'),
            page.waitForFunction(() => {
                const btn = document.querySelector('#continue');
                if (!btn) return false;
                if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
                return !!(btn.offsetWidth || btn.offsetHeight || btn.getClientRects().length);
            }, { timeout: 60000 }).then(() => 'continue'),
        ]);
    } catch (e) {
        // If the context was destroyed while racing, navigation is already
        // underway — fall through and let the final dashboard wait confirm it.
        if (!/execution context was destroyed|detached|Target closed/i.test(e.message || '')) {
            throw e;
        }
        debug('[2FA] Context destroyed during post-verify wait (likely navigation in progress)');
    }

    // ── Step 7: If we saw the Continue button, click it ───────────────────────
    if (postVerify === 'continue') {
        debug('[2FA] Clicking Continue to proceed to dashboard...');
        try {
            await Promise.all([
                // Clicking Continue navigates; race a navigation wait with the
                // click so we don't deadlock if the context is destroyed first.
                page.waitForNavigation({ waitUntil: 'load', timeout: 60000 }).catch(() => {}),
                page.evaluate(() => {
                    const btn = document.querySelector('#continue');
                    if (btn) btn.click();
                }),
            ]);
        } catch (e) {
            // The evaluate may throw if navigation destroys the context before
            // the promise resolves — that's fine, the dashboard wait below
            // will confirm success.
            if (!/execution context was destroyed|detached|Target closed/i.test(e.message || '')) {
                throw e;
            }
            debug('[2FA] Context destroyed during Continue click (expected on navigation)');
        }
    } else if (postVerify === 'dashboard') {
        debug('[2FA] Verify Code auto-navigated to dashboard (no Continue click needed)');
    }

    // ── Step 8: Final wait for the main dashboard ─────────────────────────────
    await page.waitForSelector(loginDetails.loginSuccessSelector, {
        visible: true,
        timeout: 60000,
    });
    debug('[2FA] 2FA complete — on dashboard');
}

// ─── Poll inbox JSON for a fresh CenterPoint MFA code ────────────────────────
//
// Reads INBOX_JSON_PATH (a JSON array of email objects, newest-first).
// Each object has at minimum:
//   from            e.g. "CenterPoint Energy <noreply@centerpointenergy.com>"
//   subject         e.g. "Your CenterPoint Energy verification code"
//   bodyText        plain-text body containing the 6-digit code
//   receivedDateTime ISO-8601 UTC timestamp
//
// Returns the 6-digit code string once found, or throws on timeout.
//
async function pollInboxForCode(sentAt, {
    timeoutMs = 180000,
    initialWaitMs = 10000,
    pollIntervalMs = 5000,
    clockSkewToleranceMs = 60000,
} = {}) {
    const deadline = Date.now() + timeoutMs;
    // Tolerate emails timestamped slightly before the "Send Code" click
    const minAcceptable = new Date(sentAt.getTime() - clockSkewToleranceMs);

    debug(`[2FA] Waiting ${initialWaitMs / 1000}s before first inbox read...`);
    await sleep(initialWaitMs);

    let attempt = 0;
    while (Date.now() < deadline) {
        attempt++;
        try {
            const raw = fs.readFileSync(INBOX_JSON_PATH, 'utf8');
            const emails = JSON.parse(raw);

            if (Array.isArray(emails)) {
                // Emails are newest-first; find the first that matches CenterPoint MFA.
                //
                // NOTE on sender matching: CenterPoint's MFA mail actually comes
                // from Microsoft B2C ("Microsoft on behalf of CenterPoint Energy
                // <msonlineservicesteam@microsoftonline.com>"), with the subject
                // "CenterPoint Energy account email verification code". We look
                // for "CenterPoint Energy" (allowing a space and any case) in
                // the from/subject/body — this reliably distinguishes the MFA
                // email from unrelated traffic in the shared inbox.
                const isCenterPointMfa = (text) =>
                    /center\s*point\s*energy/i.test(text);

                const match = emails.find(e => {
                    const from     = (e.from     || '').toString();
                    const subject  = (e.subject  || '').toString();
                    const body     = (e.bodyText || '').toString();
                    const received = e.receivedDateTime ? new Date(e.receivedDateTime) : null;

                    // Must originate from CenterPoint Energy (checking body too
                    // since Microsoft's B2C envelope hides the brand from `from`
                    // in some renderings).
                    if (!isCenterPointMfa(from + ' ' + subject + ' ' + body)) return false;
                    // Must contain a 6-digit code somewhere in the body
                    if (!/\b\d{6}\b/.test(body)) return false;
                    // Must be a fresh email — not a leftover code from a prior run
                    if (!received || isNaN(received.getTime())) return false;
                    if (received < minAcceptable) return false;
                    return true;
                });

                if (match) {
                    // Prefer extracting the code adjacent to a keyword for precision.
                    // Known phrasings observed in CenterPoint MFA mails:
                    //   "Your code is: 936477"
                    //   "verification code: 123456"
                    // Fall back to the first stand-alone 6-digit group.
                    const codeMatch =
                        match.bodyText.match(/(?:your\s+code\s+is|code\s+is|verification\s+code|security\s+code|passcode|one[-\s.]?time(?:\s+pass)?code)[^\d]*(\d{6})/i) ||
                        match.bodyText.match(/\b(\d{6})\b/);

                    if (codeMatch) {
                        debug(`[2FA] Matched CenterPoint MFA email (received ${match.receivedDateTime}, attempt ${attempt})`);
                        return codeMatch[1];
                    }
                }
            }
        } catch (e) {
            debug(`[2FA] Inbox read error (attempt ${attempt}): ${e.message}`);
        }

        if (attempt % 6 === 1) {
            debug(`[2FA] Still waiting for CenterPoint MFA email (attempt ${attempt})...`);
        }
        await sleep(pollIntervalMs);
    }

    throw new Error(
        `[2FA] Timed out after ${timeoutMs / 1000}s waiting for CenterPoint MFA email in ${INBOX_JSON_PATH}`
    );
}

async function scrapeGlobalAccount(page, account) {
    // get totalPagesNumber
    const totalPagesNumber = await page.evaluate(function () {
        return window.accountNumber?.length || 0;
    })
    debug(`Total accounts number: ${totalPagesNumber}`);
    const pages = Math.floor(totalPagesNumber / 10) + 1;
    debug(`Total page to scrape: ${pages}`);
    for (let i = 1; i <= pages; i++) {
        debug("START: Scraping page", i);
        await scrapeBillsFromPage(page, i, account.acct_nums);
        debug("END : Scraping page", i);
    }

}

// account is passed but unused, we can use it to filter bills for specific accounts
async function scrapeBillsFromPage(page, index, acctNums) {

    try {
        await randomSleepDuration(debug);
        if (index - 1) { // if we're already on the page 1 no need for .goto()
            await page.goto(`https://myaccount.centerpointenergy.com/MyAccounts/Index?pageIndex=${index - 1}`);
        }
        await page.waitForSelector(`${dashboardSelectors.accountInfoDiv},${dashboardSelectors.viewBillLink}`);
        const viewBillLink = await page.$(dashboardSelectors.viewBillLink)
        if (viewBillLink) {
            // Start Generation Here
            const acctNum = await page.$eval(dashboardSelectors.accountNum, el => el.textContent.replace(/\s/g, ""));
            const billPdfHref = await page.$eval(dashboardSelectors.viewBillLink, element => element?.getAttribute('href'));
            await browserHelper.elementClickUsingEvaluate(dashboardSelectors.viewBillLink);
            const {dd, documentNumber: billNumber, mm, yyyy, billPath} = decodeBillInfoFromUrl(billPdfHref);
            const billDate = yyyy + '' + mm + '' + dd;
            debug("Scraping bill for account", acctNum, "Bill", billNumber, "Date", billDate, "PDF url", billPath);
            // a trick is to create a specific a element with an Id and download property and then click it
            // we might have clicked on visible <a> elements but to fetch invisible bills in the same way as visible ones, I decided to use below approach
            debug("Scraping bill for account", acctNum, "Bill", billNumber, "Date", billDate, "Downloading start");
            const targetBillFileName = `${company}_${acctNum}_${billDate}_${billNumber}.pdf`
            const downloadedFileName = `CNP-${acctNum.split('-')[0]}-Bill.pdf`;
            try {

                await browserHelper.downloadAccountPDFBill(billPath, downloadedFileName, targetBillFileName);
                if (!isDownloadedFileAValidPdf(browserHelper.__downloadPath, targetBillFileName)) {
                    debug("Scraping bill for account", acctNum, "Bill", billNumber, "Date", billDate, "Downloaded file is HTML (bill unavailable) — deleted, skipping");
                    return;
                }
                await buildAccountFilesFromMasterAccount(targetBillFileName)


            } catch (e) {
                debug("Scraping bill for account", acctNum, "Bill", billNumber, "Date", billDate, "Download Failed");
                debug(e);
            }
            return
        }
        await browserHelper.elementClickUsingEvaluate(dashboardSelectors.expandCollapseAccountsInfoDivs);
        await randomSleepDuration(debug);
        await browserHelper.debugCurrentPage("Scraping bill from page", index);
        const accountsWithAccess = await page.$$(dashboardSelectors.accountsRows);

        for (let j = 0; j < accountsWithAccess.length; j++) {
            const accountNumber = await accountsWithAccess[j].$eval(dashboardSelectors.accountNumberInsideGlobalAccountRow, element => element?.textContent?.replace(/\s/g, ''))
            console.log(`considering ${accountNumber}`)
            if (!accountNumber || !acctNums.some(acctNum => accountNumber.includes(acctNum))) {
                debug("Could not parse account number or account not due for scraping!");
                continue;
            }
            if (!(await browserHelper.isElementIsVisible(accountsWithAccess[j]))) {
                debug("Scraping bill for account", accountNumber, "WARNING", "access section which typically contains the downloadable bill is invisible");
                if (!customPuppeteerLaunchOptions.__scrapeHiddenBills) {
                    continue;
                }
            } else {
                debug("Scraping bill for account", accountNumber);
            }
            let billPdfHref;
            try {
                billPdfHref = await accountsWithAccess[j].$eval(dashboardSelectors.billHrefSelector, element => element?.getAttribute('href'));
            } catch (e) {
                debug("No downloadable bill found for account", accountNumber);
                continue;
            }
            debug("Scraping bill for account", accountNumber, "Bill", billPdfHref);
            const {dd, documentNumber: billNumber, mm, yyyy, billPath} = decodeBillInfoFromUrl(billPdfHref);
            const billDate = yyyy + '' + mm + '' + dd;
            debug("Scraping bill for account", accountNumber, "Bill", billNumber, "Date", billDate, "PDF url", billPath);
            // a trick is to create a specific a element with an Id and download property and then click it
            // we might have clicked on visible <a> elements but to fetch invisible bills in the same way as visible ones, I decided to use below approach
            debug("Scraping bill for account", accountNumber, "Bill", billNumber, "Date", billDate, "Downloading start");
            const targetBillFileName = `${company}_${accountNumber}_${billDate}_${billNumber}.pdf`
            const downloadedFileName = `CNP-${accountNumber.split('-')[0]}-Bill.pdf`;
            try {

                await browserHelper.downloadAccountPDFBill(billPath, downloadedFileName, targetBillFileName);
                if (!isDownloadedFileAValidPdf(browserHelper.__downloadPath, targetBillFileName)) {
                    debug("Scraping bill for account", accountNumber, "Bill", billNumber, "Date", billDate, "Downloaded file is HTML (bill unavailable) — deleted, skipping");
                    continue;
                }
                await buildAccountFilesFromMasterAccount(targetBillFileName)


            } catch (e) {
                debug("Scraping bill for account", accountNumber, "Bill", billNumber, "Date", billDate, "Download Failed");
                debug(e);
                continue;
            }
            debug("Scraping bill for account", accountNumber, "Bill", billNumber, "Date", billDate, "Download finished", billPath);
            await randomSleepDuration(debug);
        }
    } catch (e) {
        debug("Failed to scrape page index", index);
        debug(e)
    }
}

// CenterPoint sometimes serves a small HTML form (~2 KB, starts with `<meta>`
// and embeds a "/billing/ViewBillPdf?..." POST form) instead of the actual PDF
// when the bill is unavailable. Real PDFs start with "%PDF-". This reads the
// first 5 bytes of the just-downloaded file; if it's not a PDF we delete it
// and return false so the caller can skip the master→account copy step.
function isDownloadedFileAValidPdf(downloadPath, fileName) {
    const fullPath = path.join(downloadPath, fileName);
    const fd = fs.openSync(fullPath, 'r');
    const head = Buffer.alloc(5);
    try {
        fs.readSync(fd, head, 0, 5, 0);
    } finally {
        fs.closeSync(fd);
    }
    if (head.toString('ascii') === '%PDF-') return true;
    fs.unlinkSync(fullPath);
    return false;
}

async function buildAccountFilesFromMasterAccount(fileName) {
    const downloadPath = await ensureFolderExists(company);
    const acctNum = fileName.split("_")[1]
    if (!acctNum) return
    console.log("Searching for account:", acctNum)
    const accounts = await db("utility_accounts as ua").where("locating_instructions", "LIKE", `%${acctNum}%`)
    if (!accounts.length) {
        const newFileName = fileName.replace(acctNum, acctNum.replace(/^0+/g, ""))
        console.log("Saving after removing 0's...", `${downloadPath}/${newFileName}`)
        fs.copyFileSync(`${downloadPath}/${fileName}`, `${downloadPath}/${newFileName}`)
    }
    for (account of accounts) {
        const newFileName = fileName.replace(acctNum, account.acct_num)
        console.log("Saving from locating instructinos...", `${downloadPath}/${newFileName}`)
        fs.copyFileSync(`${downloadPath}/${fileName}`, `${downloadPath}/${newFileName}`)
    }
}


function decodeBillInfoFromUrl(viewBillHref) {
    let billsInfoEncoded = viewBillHref.match(/\('(.*?)'\)/)[1]; // extract the bill info from the href attribute
    const billPath = billsInfoEncoded.split("','")[0];
    const billDetails = billPath.split('&').reduce((acc, param) => {
        const [key, value] = param.split('=');
        acc[key] = value;
        return acc;
    }, {});

    billDetails.billPath = `${billPath}`;
    return billDetails;
}

main()
