require("dotenv").config()
const debug = require('debug')('ep-scraper:dukeenergy');
const browserHelperClass = require("../../helpers/browserHelper");
const path = require('path');
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
    deleteFileIfExists,
    deleteFilesWithoutPrefix,
    getAccounts
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    scraperId: 20,
    headless: false,
    __requiresStealth: true,
    __requiresRecaptchaSolver: true,
}

const loginDetails = {
    loginUrl: 'https://www.duke-energy.com/my-account/sign-in',
    usernameSelector: "input[name*='username'], input[id*='username'], input[type='email']",
    passwordSelector: "input[name*='password'], input[id*='password'], input[type='password']",
    loginButtonSelector: '#button-container button[type="submit"]',
    loginSuccessSelector: 'li div.relative.ease-in-out, .UserNameMain1, .UserNameMain, [class*="AccountSummary"], [class*="accountSummary"]',
    badCredentialsSelector: ".text-red span, [class*='errorMessage'], [class*='error-message']",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    billsHistoryPage: 'https://businessportal2.duke-energy.com/billinghistory',
    billsHistoryApiPath: '/api/autopayment/getinvoicehistory',
    viewBillSelector: 'a.tabledownloadlink',
    viewBillApiPath: '/pdf/getpdf',
    invoiceFileNameFromServer: 'Billing.pdf',
    businessPartnerDropdown: '#ddlCustomerListDefault',
    portfolioDropdown: '#ddlPortfolio',
    rowsPerPageButton: '.paginationDrop',
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    // Gather accounts for both Duke Energy (116) and Duke Energy Progress (284)
    const [result116, result284] = await Promise.all([
        getAccounts(116, { dateThreshold: 28 }),
        getAccounts(284, { dateThreshold: 28 }),
    ]);

    // Merge both sets, combining acct_nums for logins that span both 116 and 284
    // (e.g. utilities@energyprint.com has accounts under both Duke Energy & Duke Energy Progress)
    const accountMap = new Map();
    for (const acc of [...result116.uniqueAccounts, ...result284.uniqueAccounts]) {
        const key = `${acc.online_access_username}||${acc.online_access_password}`;
        if (accountMap.has(key)) {
            const existing = accountMap.get(key);
            const merged = new Set([...(existing.acct_nums || []), ...(acc.acct_nums || [])]);
            existing.acct_nums = Array.from(merged);
        } else {
            accountMap.set(key, { ...acc, acct_nums: [...(acc.acct_nums || [])] });
        }
    }
    const uniqueAccounts = Array.from(accountMap.values());

    debug(`Found ${uniqueAccounts.length} unique logins`);

    for (const account of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: 20,
            online_access_username: account.online_access_username,
        };

        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;

        // Account numbers that need bills for this login (spaces stripped)
        const loginAcctNums = (account.acct_nums || []).map(n => n.replace(/\s/g, ""));

        debug(`\n\nSTART ═══ ${vendor} | ${loginDetails.online_access_username} (${loginAcctNums.length} accounts) ═══`);

        if (!loginAcctNums.length) {
            debug('No accounts needing bills for this login, skipping');
            continue;
        }

        try {
            await browserHelper.logIn(loginDetails);

            // Handle "Continue without Passkey" prompt (Auth0 passkey screen)
            await clickContinueWithoutPasskeyIfPresent(browserHelper.page);

            // Handle Home / Business disambiguation (seen on Young Life account)
            await clickBusinessIfDisambiguationPresent(browserHelper.page);

            // Scrape all business partners visible for this login
            await scrapeAllBusinessPartners(browserHelper.page, loginAcctNums);

        } catch (err) {
            debug("Error scraping account:", loginDetails.online_access_username, err);
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END ═══ ${vendor} | ${loginDetails.online_access_username} ═══\n`);
        await randomSleepDuration(debug);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Login helpers ────────────────────────────────────────────────────────────

/**
 * After Auth0 login, Duke Energy may prompt users to set up a Passkey.
 * We dismiss it by clicking the "Continue without Passkey" button.
 */
async function clickContinueWithoutPasskeyIfPresent(page) {
    await randomSleepDuration(debug, 2, 4);
    const clicked = await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll('button, a'));
        const btn = buttons.find(b =>
            /continue without passkey/i.test(b.textContent) ||
            /skip/i.test(b.textContent) && /passkey/i.test(document.body.textContent)
        );
        if (btn) { btn.click(); return true; }
        return false;
    });
    if (clicked) {
        debug('Clicked "Continue without Passkey"');
        await randomSleepDuration(debug, 3, 5);
    }
}

/**
 * After login, Duke Energy may show a Home / Business disambiguation page.
 * We always want "Business". Selector matches the cards on the picker page.
 */
async function clickBusinessIfDisambiguationPresent(page) {
    await randomSleepDuration(debug, 2, 5);
    const elements = await page.$$('li div.relative.ease-in-out');
    if (!elements.length) return;

    debug(`Disambiguation page detected (${elements.length} options)`);
    const clicked = await page.evaluate(() => {
        const cards = Array.from(document.querySelectorAll('li div.relative.ease-in-out'));
        // Prefer the card whose text mentions "business"
        const bizCard = cards.find(el => /business/i.test(el.textContent));
        const target = bizCard || cards[1] || cards[0];
        if (target) { target.click(); return true; }
        return false;
    });

    if (clicked) {
        debug('Clicked Business disambiguation option');
        await randomSleepDuration(debug, 10, 15);
    }
}

// ─── Business Portal scraping ─────────────────────────────────────────────────

async function scrapeAllBusinessPartners(page, acctNums) {
    if (!acctNums.length) {
        debug('No account numbers to process, skipping');
        return;
    }

    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    // Navigate to billing history and wait for the initial API response
    debug('Navigating to billing history page…');
    const [, initialApiResponse] = await Promise.all([
        page.goto(dashboardSelectors.billsHistoryPage),
        page.waitForResponse(
            r => r.url().includes(dashboardSelectors.billsHistoryApiPath) && r.request().method() === 'POST',
            { timeout: 60_000 }
        ).catch(() => null),
    ]);

    await randomSleepDuration(debug, 3, 5);

    // Set rows per page to 25 so more recent bills are visible in a single view
    await setRowsPerPage(page, 25);
    await randomSleepDuration(debug, 2, 3);

    // Read Business Partner dropdown options
    const businessPartners = await getDropdownOptions(page, dashboardSelectors.businessPartnerDropdown);
    debug(`Business Partners available: ${businessPartners.length}`);

    if (businessPartners.length === 0) {
        // Single-partner login – use the initial API response directly
        debug('No BP dropdown found, processing default view');
        const invoices = initialApiResponse ? await parseInvoiceResponse(initialApiResponse) : [];
        await downloadMatchingInvoices(page, invoices, acctNums);
        return;
    }

    for (let bpIdx = 0; bpIdx < businessPartners.length; bpIdx++) {
        const bpName = businessPartners[bpIdx];
        debug(`[BP ${bpIdx + 1}/${businessPartners.length}] Selecting: ${bpName}`);

        // Select Business Partner and capture the API response it triggers
        const bpApiResponse = await selectDropdownOptionAndWaitForApi(
            page,
            dashboardSelectors.businessPartnerDropdown,
            bpIdx,
            dashboardSelectors.billsHistoryApiPath
        );

        await randomSleepDuration(debug, 3, 5);

        const invoices = bpApiResponse ? await parseInvoiceResponse(bpApiResponse) : [];
        const matching = getMostRecentInvoicesForAccounts(invoices, acctNums);

        if (!matching.length) {
            debug(`  └─ No matching accounts in ${bpName}, skipping`);
            continue;
        }

        debug(`  └─ Found ${matching.length} matching invoice(s) in ${bpName}`);

        // Check if this BP has multiple portfolios; if so, iterate them
        const portfolios = await getDropdownOptions(page, dashboardSelectors.portfolioDropdown);
        debug(`  Portfolios available: ${portfolios.length}`);

        if (portfolios.length > 1) {
            // Iterate every portfolio and download matches
            for (let pIdx = 0; pIdx < portfolios.length; pIdx++) {
                debug(`  [Portfolio ${pIdx + 1}/${portfolios.length}] ${portfolios[pIdx]}`);
                const portfolioApiResponse = await selectDropdownOptionAndWaitForApi(
                    page,
                    dashboardSelectors.portfolioDropdown,
                    pIdx,
                    dashboardSelectors.billsHistoryApiPath
                );
                await randomSleepDuration(debug, 2, 3);

                const portfolioInvoices = portfolioApiResponse ? await parseInvoiceResponse(portfolioApiResponse) : [];
                const portfolioMatching = getMostRecentInvoicesForAccounts(portfolioInvoices, acctNums);

                if (portfolioMatching.length) {
                    debug(`    └─ ${portfolioMatching.length} match(es) in portfolio ${portfolios[pIdx]}`);
                    await downloadMatchingInvoices(page, portfolioMatching, acctNums);
                }
            }
        } else {
            await downloadMatchingInvoices(page, matching, acctNums);
        }
    }
}

// ─── Invoice filtering ────────────────────────────────────────────────────────

async function parseInvoiceResponse(response) {
    try {
        const json = await response.json();
        return json?.Result?.[0]?.invoiceRecords || [];
    } catch {
        return [];
    }
}

/**
 * From a raw invoiceRecords array, keep only the single most-recent downloadable
 * invoice per account, filtered to accounts in acctNums.
 */
function getMostRecentInvoicesForAccounts(invoiceRecords, acctNums) {
    const best = {};
    for (const inv of invoiceRecords) {
        const acct = inv.contractAccountNumber;
        if (!acctNums.includes(acct)) continue;
        if (!inv.documentNumber) continue; // no PDF available yet

        // Normalise to YYYYMMDD for comparison
        const dateStr = (inv.billEndDate || '').replace(/(\d{2})\/(\d{2})\/(\d{4})/, '$3$1$2');
        if (!best[acct] || dateStr > best[acct].billEndDate) {
            best[acct] = { ...inv, billEndDate: dateStr };
        }
    }
    return Object.values(best);
}

// ─── Download ─────────────────────────────────────────────────────────────────

async function downloadMatchingInvoices(page, invoices) {
    for (const invoice of invoices) {
        const { contractAccountNumber, invoiceNumber, billEndDate } = invoice;
        const targetFileName = `${vendor}_${contractAccountNumber}_${billEndDate}_${invoiceNumber}.pdf`;
        const serverFileName = dashboardSelectors.invoiceFileNameFromServer;

        debug(`  Downloading: ${targetFileName}`);
        await deleteFileIfExists(path.join(browserHelper.__downloadPath, serverFileName));

        // Find the table row whose account-number cell matches and click its View Bill link.
        // Using evaluate() per project conventions (human-click approach).
        const [, pdfResponse] = await Promise.all([
            page.evaluate((acctNum) => {
                const rows = Array.from(document.querySelectorAll('tr'));
                const targetRow = rows.find(row => {
                    const cells = row.querySelectorAll('td');
                    // Account number is in the 4th cell (index 3)
                    return cells[3]?.textContent?.trim() === acctNum
                        && row.querySelector('a.tabledownloadlink');
                });
                if (targetRow) {
                    targetRow.querySelector('a.tabledownloadlink').click();
                    return true;
                }
                return false;
            }, contractAccountNumber),
            page.waitForResponse(
                r => r.url().includes(dashboardSelectors.viewBillApiPath) && r.request().method() === 'POST',
                { timeout: 30_000 }
            ).catch(() => null),
        ]);

        if (!pdfResponse || pdfResponse.status() !== 200) {
            debug(`  ✗ No PDF response for ${contractAccountNumber} – the row may not be visible on this page`);
            // Fallback: try using the Account dropdown filter so the row becomes visible
            const recovered = await tryDownloadViaAccountFilter(page, invoice, targetFileName, serverFileName);
            if (!recovered) debug(`  ✗ Could not download ${targetFileName}`);
            continue;
        }

        await waitUntilFilesExist(browserHelper.__downloadPath, [serverFileName]);
        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetFileName, serverFileName);
        debug(`  ✓ Saved: ${targetFileName}`);
        await randomSleepDuration(debug, 2, 4);
    }
}

/**
 * Fallback: use the Account dropdown (#ddlAccount) to filter the table to just
 * the target account, then click the first (most-recent) View Bill link.
 */
async function tryDownloadViaAccountFilter(page, invoice, targetFileName, serverFileName) {
    const { contractAccountNumber } = invoice;
    debug(`  Fallback: filtering table by account ${contractAccountNumber}`);

    try {
        // Open the Account dropdown and select this account
        const accountFilterApiResponse = await selectDropdownOptionByTextAndWaitForApi(
            page,
            '#ddlAccount',
            contractAccountNumber,
            dashboardSelectors.billsHistoryApiPath
        );
        await randomSleepDuration(debug, 2, 3);

        await deleteFileIfExists(path.join(browserHelper.__downloadPath, serverFileName));

        const [, pdfResponse] = await Promise.all([
            page.evaluate(() => {
                document.querySelector('a.tabledownloadlink')?.click();
            }),
            page.waitForResponse(
                r => r.url().includes('/pdf/getpdf') && r.request().method() === 'POST',
                { timeout: 30_000 }
            ).catch(() => null),
        ]);

        if (!pdfResponse || pdfResponse.status() !== 200) return false;

        await waitUntilFilesExist(browserHelper.__downloadPath, [serverFileName]);
        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetFileName, serverFileName);
        debug(`  ✓ Saved via fallback: ${targetFileName}`);
        await randomSleepDuration(debug, 2, 4);

        // Reset Account dropdown back to "All"
        await resetAccountDropdown(page);
        return true;
    } catch (err) {
        debug(`  Fallback failed:`, err.message);
        await resetAccountDropdown(page).catch(() => {});
        return false;
    }
}

async function resetAccountDropdown(page) {
    // Select the first option (typically "Selected Accounts(All)")
    await selectDropdownOptionAndWaitForApi(
        page, '#ddlAccount', 0, dashboardSelectors.billsHistoryApiPath
    ).catch(() => {});
    await randomSleepDuration(debug, 1, 2);
}

// ─── Dropdown helpers ─────────────────────────────────────────────────────────

/**
 * Get text of all options in a custom MultiSelect dropdown.
 * Returns [] if the dropdown doesn't exist or has only one option.
 */
async function getDropdownOptions(page, selector) {
    const el = await page.$(selector);
    if (!el) return [];

    // Expand
    await el.evaluate(node => node.querySelector('.Header')?.click());
    await randomSleepDuration(debug, 1, 2);

    const options = await page.evaluate((sel) => {
        const dd = document.querySelector(sel);
        return Array.from(dd?.querySelectorAll('.DropDown ul li') || [])
            .map(li => li.textContent?.trim());
    }, selector);

    // Collapse
    await el.evaluate(node => node.querySelector('.Header')?.click());
    await randomSleepDuration(debug, 0.5, 1);

    return options.filter(Boolean);
}

/**
 * Select an option by index in a MultiSelect dropdown, then wait for
 * the billing-history API to respond with refreshed data.
 */
async function selectDropdownOptionAndWaitForApi(page, selector, optionIndex, apiPath) {
    const el = await page.$(selector);
    if (!el) return null;

    const [, apiResponse] = await Promise.all([
        (async () => {
            // Open dropdown
            await el.evaluate(node => node.querySelector('.Header')?.click());
            await randomSleepDuration(debug, 1, 2);
            // Click the target option
            await page.evaluate((sel, idx) => {
                const dd = document.querySelector(sel);
                const opts = Array.from(dd?.querySelectorAll('.DropDown ul li') || []);
                opts[idx]?.click();
            }, selector, optionIndex);
        })(),
        page.waitForResponse(
            r => r.url().includes(apiPath) && r.request().method() === 'POST',
            { timeout: 60_000 }
        ).catch(() => null),
    ]);

    return apiResponse;
}

/**
 * Select an option by matching text content, then wait for the API response.
 */
async function selectDropdownOptionByTextAndWaitForApi(page, selector, text, apiPath) {
    const el = await page.$(selector);
    if (!el) return null;

    const [, apiResponse] = await Promise.all([
        (async () => {
            await el.evaluate(node => node.querySelector('.Header')?.click());
            await randomSleepDuration(debug, 1, 2);
            await page.evaluate((sel, searchText) => {
                const dd = document.querySelector(sel);
                const opts = Array.from(dd?.querySelectorAll('.DropDown ul li') || []);
                const target = opts.find(li => li.textContent?.trim().includes(searchText));
                target?.click();
            }, selector, text);
        })(),
        page.waitForResponse(
            r => r.url().includes(apiPath) && r.request().method() === 'POST',
            { timeout: 60_000 }
        ).catch(() => null),
    ]);

    return apiResponse;
}

// ─── Rows-per-page ────────────────────────────────────────────────────────────

/**
 * Set the "Rows per page" dropdown to the desired count (e.g. 25).
 * The control is a custom React component – we click the trigger div then
 * find the list item whose text matches the target number.
 */
async function setRowsPerPage(page, count) {
    const trigger = await page.$(dashboardSelectors.rowsPerPageButton);
    if (!trigger) {
        debug('Rows-per-page control not found, skipping');
        return;
    }

    // Check current value first to avoid unnecessary clicks
    const current = await page.evaluate((sel) => {
        return document.querySelector(sel)?.textContent?.trim();
    }, dashboardSelectors.rowsPerPageButton);

    if (current === String(count)) {
        debug(`Rows per page already set to ${count}`);
        return;
    }

    // Open
    await trigger.evaluate(el => el.click());
    await randomSleepDuration(debug, 1, 2);

    // Select target count
    const selected = await page.evaluate((targetCount) => {
        // The dropdown options appear as sibling/child list items near the trigger
        const allLis = Array.from(document.querySelectorAll('li'));
        const target = allLis.find(li =>
            li.textContent?.trim() === String(targetCount) &&
            li.closest('[class*="jss"]') !== null
        );
        if (target) { target.click(); return true; }
        return false;
    }, count);

    if (selected) {
        debug(`Set rows per page to ${count}`);
        await randomSleepDuration(debug, 2, 3);
    } else {
        debug(`Could not find "${count}" in rows-per-page dropdown`);
        // Close if it's still open
        await trigger.evaluate(el => el.click()).catch(() => {});
    }
}

// ─── Entry point ──────────────────────────────────────────────────────────────

main();
