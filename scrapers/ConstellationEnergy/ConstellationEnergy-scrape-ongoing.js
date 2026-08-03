require("dotenv").config();
const debug = require('debug')('ep-scraper:constellationenergy');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
    deleteFilesWithoutPrefix,
} = require("../../helpers/scraperHelpers");
const { DateTime } = require("luxon");
const db = require("../../data/dw-config");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id = 147 (from CSV / DB)
const UTILITY_COMPANY_ID = 147;
const SCRAPER_ID = 48;

// --- Optional HISTORY mode ---------------------------------------------------
// Any CLI args (after `node script.js`) that look like a billing-group / customer
// number -- alphanumeric with optional hyphens / underscores (e.g. "BG-311226",
// "7275790-22", "7302697-11", "713836-88751") -- switch the scraper into HISTORY
// mode for those groups. In HISTORY mode the scraper:
//   * Drops the 28-day latest_invoice_date DB filter so even recently-billed
//     accounts get a full backfill.
//   * For each requested billing group, attempts the filter under EVERY login
//     until one succeeds (the filter dropdown only lists groups owned by the
//     current login, so we use it as the ownership probe). This means
//     CLI-provided groups that don't appear in the DB will still be downloaded
//     -- they just won't be saved under any acct_num.
//   * Iterates ALL invoices visible in the filtered DataGrid (not just row 0)
//     and downloads each PDF that has hasDocument=true.
//   * For groups with no matching DB account, files are saved as
//     vendor_<billingGroup>_<date>.pdf instead of vendor_<acctNum>_<date>.pdf.
//   * Logs (does NOT exit non-zero) any requested groups that no login owned.
// With no args the scraper behaves exactly as before (ongoing / latest-only).
//
// First char must be alphanumeric (rejects "-flag" style argv tokens). Subsequent
// chars match \w- (alphanumeric, underscore, hyphen) so this stays in sync with
// the patterns extractBillingGroup() recognises in locating_instructions.
const HISTORY_BILLING_GROUPS = process.argv.slice(2).filter(a => /^[A-Za-z0-9][\w-]*$/.test(a));
const HISTORY_MODE = HISTORY_BILLING_GROUPS.length > 0;
const matchedGroupSet = new Set(); // lowercased; populated as each group succeeds
if (HISTORY_MODE) {
    debug(`HISTORY mode enabled for billing groups: ${HISTORY_BILLING_GROUPS.join(', ')}`);
}

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    __clickUsingEvaluate: true,
    __requiresStealth: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

let loginDetails = {
    loginUrl: "https://account.constellation.com/",
    usernameSelector: "#signInName",
    passwordSelector: "#password",
    loginButtonSelector: ["button.btn-login", "button#next"],
    loginSuccessSelector: 'a[href*="bills-and-payments"]',
    badCredentialsSelector: ".error.itemLevel p, .error-pageLevel p",
    invalidFormDataEntered: ".error.itemLevel p",
    online_access_username: "$$____________$$",
    online_access_password: "$$____________$$",
};

const BILLING_HISTORY_URL = "https://account.constellation.com/bills-and-payments/billing-history";

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// --- Main --------------------------------------------------------------------
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID);

    for (const loginAccount of uniqueAccounts) {
        // In HISTORY mode, once every requested group has been satisfied by an
        // earlier login, there's nothing left to do -- skip remaining logins.
        if (HISTORY_MODE && matchedGroupSet.size === HISTORY_BILLING_GROUPS.length) {
            debug(`HISTORY: all requested groups already processed -- skipping remaining logins`);
            break;
        }

        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        const baseError = {
            utility_company_scraper_id: SCRAPER_ID,
            online_access_username: loginAccount.online_access_username,
        };

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            await browserHelper.logIn(loginDetails);
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);
            await scrapeAccountGroup(browserHelper.page, loginAccount);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
    }

    await browserHelper.closeBrowser();

    // HISTORY mode: warn (don't fail) about any requested groups that no login
    // owned. The user wants the scraper to attempt every group; unmatched
    // groups are reported but don't change the exit status.
    if (HISTORY_MODE) {
        const unmatched = HISTORY_BILLING_GROUPS.filter(g => !matchedGroupSet.has(g.toLowerCase()));
        if (unmatched.length) {
            debug(`HISTORY: WARNING -- ${unmatched.length} requested billing group(s) were not found under any login: ${unmatched.join(', ')}`);
            console.warn(`[${vendor}] HISTORY: unmatched billing group(s) (no login owned them): ${unmatched.join(', ')}`);
        } else {
            debug(`HISTORY: all ${HISTORY_BILLING_GROUPS.length} requested billing group(s) processed successfully`);
        }
    }

    process.exit();
}

// --- Process all accounts that share one login ------------------------------
//
// Two modes:
//   * Ongoing (no CLI args): query DB accounts, group by billing group, and
//     download the most recent invoice for each. Behaviour identical to the
//     original implementation.
//   * HISTORY (CLI args supplied): pre-fetch DB accounts under THIS login (no
//     date filter) so we can map any matched billing group to acct_nums for
//     filenames; then iterate the requested billing groups, attempting each
//     under this login. The filter dropdown is the ownership probe -- if the
//     group isn't in it, this login doesn't own it and we move on.
async function scrapeAccountGroup(page, loginAccount) {
    const username = loginAccount.online_access_username;

    if (HISTORY_MODE) {
        // HISTORY mode -------------------------------------------------------
        // Build a (lowercase) billing-group -> acct list map from the DB so any
        // group we successfully download under this login can be saved under
        // its known acct_nums. Groups not in the DB still get downloaded; they
        // just save with the billing-group string in the filename.
        const accounts = await db("utility_accounts")
            .where("utility_company_id", UTILITY_COMPANY_ID)
            .where("online_access_username", username)
            .where("status", "Active")
            .select("id", "acct_num", "locating_instructions", "latest_invoice_date");

        const accountsByGroup = {};
        for (const acct of accounts) {
            const bg = extractBillingGroup(acct.locating_instructions);
            if (!bg) continue;
            const key = bg.toLowerCase();
            if (!accountsByGroup[key]) accountsByGroup[key] = [];
            accountsByGroup[key].push(acct);
        }
        debug(`[${username}] HISTORY: ${accounts.length} DB accounts; ${Object.keys(accountsByGroup).length} extractable billing group(s) for filename mapping`);

        await navigateToInvoicesTab(page, username);

        for (const requestedBg of HISTORY_BILLING_GROUPS) {
            const lcKey = requestedBg.toLowerCase();
            if (matchedGroupSet.has(lcKey)) {
                debug(`[${username}][${requestedBg}] Already handled by an earlier login -- skipping`);
                continue;
            }
            const acctList = accountsByGroup[lcKey] || [];
            debug(`[${username}][${requestedBg}] Attempting (${acctList.length} matching DB account(s)${acctList.length ? ': ' + acctList.map(a => a.acct_num).join(', ') : ''})`);
            try {
                const handled = await downloadAllForBillingGroup(page, requestedBg, acctList, username);
                if (handled) matchedGroupSet.add(lcKey);
            } catch (err) {
                debug(`[${username}][${requestedBg}] Error:`, err);
                await savePuppeteerError(
                    { utility_company_scraper_id: SCRAPER_ID, online_access_username: username },
                    err
                );
            }
            await randomSleepDuration(debug, 2, 4);
        }
        return;
    }

    // ONGOING mode (original behaviour) ---------------------------------------
    const accounts = await db("utility_accounts")
        .where("utility_company_id", UTILITY_COMPANY_ID)
        .where("online_access_username", username)
        .where("status", "Active")
        .where("latest_invoice_date", "<", new Date(Date.now() - 86400000 * 28))
        .select("id", "acct_num", "locating_instructions", "latest_invoice_date");

    debug(`[${username}] ${accounts.length} accounts to process`);

    const billingGroupMap = {};
    for (const acct of accounts) {
        const billingGroup = extractBillingGroup(acct.locating_instructions);
        if (!billingGroup) {
            debug(`[${username}][${acct.acct_num}] Cannot extract billing group from: "${acct.locating_instructions}" -- skipping`);
            continue;
        }
        if (!billingGroupMap[billingGroup]) billingGroupMap[billingGroup] = [];
        billingGroupMap[billingGroup].push(acct);
    }

    const uniqueGroups = Object.keys(billingGroupMap);
    debug(`[${username}] ${uniqueGroups.length} unique billing groups: ${uniqueGroups.join(', ')}`);

    await navigateToInvoicesTab(page, username);

    const entries = Object.entries(billingGroupMap);
    for (let i = 0; i < entries.length; i++) {
        const [billingGroup, acctList] = entries[i];
        debug(`[${username}][${billingGroup}] Processing (${acctList.length} account(s): ${acctList.map(a => a.acct_num).join(', ')})`);
        try {
            await downloadForBillingGroup(page, billingGroup, acctList, username);
        } catch (err) {
            debug(`[${username}][${billingGroup}] Error:`, err);
            await savePuppeteerError(
                { utility_company_scraper_id: SCRAPER_ID, online_access_username: username },
                err
            );
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// --- Navigate to Billing History and click the Invoices tab -----------------
async function navigateToInvoicesTab(page, username) {
    debug(`[${username}] Navigating to billing history...`);

    await page.goto(BILLING_HISTORY_URL, { waitUntil: "domcontentloaded" });

    await page.waitForSelector('[role="tab"]', { timeout: 30000 });
    await randomSleepDuration(debug, 2, 3);

    await page.evaluate(() => {
        const tab = Array.from(document.querySelectorAll('[role="tab"]'))
            .find(el => el.textContent.trim() === 'Invoices');
        if (tab) tab.click();
    });

    await page.waitForFunction(() => {
        const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
        const invoicesTab = tabs.find(t => t.textContent.trim() === 'Invoices');
        return invoicesTab?.getAttribute('aria-selected') === 'true';
    }, { timeout: 15000 });

    await Promise.race([
        page.waitForSelector('[data-rowindex="0"]', { timeout: 25000 }),
        page.waitForSelector('.MuiDataGrid-overlay', { timeout: 25000 }),
    ]).catch(() => {
        debug(`[${username}] Grid settled state not confirmed within timeout -- proceeding`);
    });
    await randomSleepDuration(debug, 1, 2);

    debug(`[${username}] Invoices tab loaded`);
}

// --- Download the most recent invoice for one billing group -----------------
// Downloads the PDF once, then writes one copy per account that belongs to the
// group.
async function downloadForBillingGroup(page, billingGroup, acctList, username) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    // Ongoing mode: hard-fail if the group isn't owned by this login (caller's
    // billingGroupMap was built from DB accounts under this login, so it MUST
    // appear in the dropdown).
    const filtered = await applyBillingGroupFilter(page, billingGroup, username, { softFail: false });
    if (!filtered) return; // (unreachable in hard-fail mode, but defensive)

    debug(`[${username}][${billingGroup}] Reading invoice rows...`);
    const rowData = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('[role="row"]'))
            .filter(r => !r.querySelector('[role="columnheader"]'));
        if (!rows.length) return null;

        const firstRow = rows[0];
        const fiberKey = Object.keys(firstRow).find(k => k.startsWith('__reactFiber'));
        if (!fiberKey) return null;

        function getRowProps(fiber, depth = 0) {
            if (!fiber || depth > 25) return null;
            const row = fiber.memoizedProps?.row;
            if (row && typeof row === 'object' && row.invoiceNumber !== undefined) {
                return row;
            }
            return getRowProps(fiber.child, depth + 1) || getRowProps(fiber.sibling, depth + 1);
        }

        return getRowProps(firstRow[fiberKey]);
    });

    if (!rowData) {
        debug(`[${username}][${billingGroup}] No invoices found`);
        return;
    }

    if (!rowData.hasDocument) {
        debug(`[${username}][${billingGroup}] Invoice ${rowData.invoiceNumber} has no PDF document -- skipping`);
        return;
    }

    const groupMismatch = detectBillingGroupMismatch(rowData, billingGroup);
    if (groupMismatch) {
        debug(
            `[${username}][${billingGroup}] REFUSING to download -- row identifies billing group as "${groupMismatch.found}" via field "${groupMismatch.field}". Skipping to prevent writing this PDF under the wrong account numbers.`
        );
        return;
    }

    debug(`[${username}][${billingGroup}] Most recent invoice: #${rowData.invoiceNumber}, date: ${rowData.invoiceDate}, id: ${rowData.invoiceId}`);

    await downloadAndSaveInvoice(page, rowData, acctList, billingGroup, username);
}

// --- HISTORY MODE: download every available invoice for a billing group ----
// Returns true if the filter applied and we processed the group (even if zero
// invoices were ultimately downloadable), false if the group isn't owned by
// this login.
async function downloadAllForBillingGroup(page, billingGroup, acctList, username) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    const filtered = await applyBillingGroupFilter(page, billingGroup, username, { softFail: true });
    if (!filtered) {
        debug(`[${username}][${billingGroup}] Not owned by this login -- skipping (will try next login)`);
        return false;
    }

    debug(`[${username}][${billingGroup}] HISTORY mode -- collecting all invoice rows...`);
    const allRows = await collectAllInvoiceRows(page);
    debug(`[${username}][${billingGroup}] Collected ${allRows.length} unique invoice row(s)`);

    if (!allRows.length) {
        debug(`[${username}][${billingGroup}] No invoices found`);
        return true;
    }

    let downloaded = 0;
    let skipped = 0;
    for (const rowData of allRows) {
        if (!rowData.hasDocument) {
            debug(`[${username}][${billingGroup}] Invoice ${rowData.invoiceNumber} has no PDF document -- skipping`);
            skipped++;
            continue;
        }

        const groupMismatch = detectBillingGroupMismatch(rowData, billingGroup);
        if (groupMismatch) {
            debug(
                `[${username}][${billingGroup}] REFUSING to download invoice ${rowData.invoiceNumber} -- row identifies billing group as "${groupMismatch.found}" via field "${groupMismatch.field}".`
            );
            skipped++;
            continue;
        }

        try {
            await downloadAndSaveInvoice(page, rowData, acctList, billingGroup, username);
            downloaded++;
        } catch (err) {
            debug(`[${username}][${billingGroup}] Failed to download invoice ${rowData.invoiceNumber}:`, err.message);
            skipped++;
        }
        await randomSleepDuration(debug, 1, 2);
    }

    debug(`[${username}][${billingGroup}] HISTORY complete -- downloaded=${downloaded} skipped=${skipped}`);
    return true;
}

// --- Apply the "Active Filter" UI to one billing group ---------------------
// (2026-07 redesign: the old "Filter linked accounts" icon + "Save accounts
// filter" + dropdown flow was replaced by an "Active Filter" button, top-right
// of the billing-history page, which opens a MUI Drawer: search-as-you-type
// input -> result cards -> "Set active accounts".)
// Flow:
//   1. Click the "Active Filter" button to open the drawer.
//   2. Click "Clear" if a previous group is still selected.
//   3. Type the billing group into the search input (search-as-you-type).
//   4. Wait for a result card whose "Billing group" value matches exactly;
//      "No accounts found matching your search criteria" = unowned group.
//   5. Click every matching result card (a group can span several linked
//      accounts, one card each).
//   6. Click "Set active accounts"; the drawer closes and the grid refilters.
// Options:
//   softFail: when true, returns false (instead of throwing) if the requested
//             billing group has no search results -- i.e. this login doesn't
//             own it. Used by HISTORY mode to probe each login. Also uses a
//             shorter search-results wait (5s vs 15s) so unowned groups don't
//             stall the run.
// Returns true on success, false if softFail was set and the group is unowned.
async function applyBillingGroupFilter(page, billingGroup, username, opts) {
    opts = opts || {};
    const softFail = !!opts.softFail;
    const SEARCH_INPUT_SELECTOR = 'input[placeholder="Enter billing group/customer number"]';
    const NO_RESULTS_TEXT = 'No accounts found matching your search criteria';

    async function closeDrawer() {
        await page.evaluate(() => {
            const drawer = document.querySelector('.MuiDrawer-root');
            if (!drawer) return;
            const cancel = Array.from(drawer.querySelectorAll('button'))
                .find(b => b.textContent.trim() === 'Cancel');
            if (cancel) cancel.click();
        }).catch(() => {});
        await page.waitForFunction(
            (sel) => !document.querySelector(sel),
            { timeout: 10000 },
            SEARCH_INPUT_SELECTOR
        ).catch(() => {});
        await randomSleepDuration(debug, 1, 2);
    }

    // 1. Ensure the drawer is closed, then open it via the "Active Filter" button
    const isAlreadyOpen = await page.evaluate(
        (sel) => !!document.querySelector(sel),
        SEARCH_INPUT_SELECTOR
    );
    if (isAlreadyOpen) {
        debug(`[${username}][${billingGroup}] Filter drawer was already open -- closing first`);
        await closeDrawer();
    }

    debug(`[${username}][${billingGroup}] Opening Active Filter drawer...`);
    await page.waitForFunction(
        () => Array.from(document.querySelectorAll('button'))
            .some(b => b.textContent.trim().toLowerCase() === 'active filter'),
        { timeout: 20000 }
    );
    await page.evaluate(() => {
        Array.from(document.querySelectorAll('button'))
            .find(b => b.textContent.trim().toLowerCase() === 'active filter')
            .click();
    });
    await page.waitForSelector(SEARCH_INPUT_SELECTOR, { visible: true, timeout: 20000 });
    await randomSleepDuration(debug, 1, 2);

    // 2. Clear any previously-selected accounts (selection is pending until
    //    "Set active accounts" is clicked, so this doesn't touch the grid yet)
    const cleared = await page.evaluate(() => {
        const drawer = document.querySelector('.MuiDrawer-root');
        const btn = Array.from(drawer.querySelectorAll('button'))
            .find(b => b.textContent.trim() === 'Clear');
        if (btn) { btn.click(); return true; }
        return false;
    });
    if (cleared) {
        debug(`[${username}][${billingGroup}] Cleared previous account selection`);
        await randomSleepDuration(debug, 1, 2);
    }

    // 3. Enter billing group via React-compatible native setter
    debug(`[${username}][${billingGroup}] Entering billing group search value...`);
    await page.evaluate((bg, sel) => {
        const input = document.querySelector(sel);
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, bg);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
    }, billingGroup, SEARCH_INPUT_SELECTOR);

    // 4. Wait for search results: a card whose "Billing group" value matches
    //    exactly, or the explicit no-results message (= unowned group)
    const searchTimeout = softFail ? 5000 : 15000;
    const searchOutcome = await page.waitForFunction(
        (bg, noResultsText) => {
            const drawer = document.querySelector('.MuiDrawer-root');
            if (!drawer) return false;
            const cards = Array.from(drawer.querySelectorAll('.MuiCard-root'));
            const match = cards.some(c =>
                Array.from(c.querySelectorAll('p'))
                    .some(p => p.textContent.trim().toLowerCase() === bg.toLowerCase()));
            if (match) return 'found';
            if (drawer.textContent.includes(noResultsText)) return 'none';
            return false;
        },
        { timeout: searchTimeout },
        billingGroup, NO_RESULTS_TEXT
    ).then(h => h.jsonValue()).catch(() => false);

    if (searchOutcome !== 'found') {
        await closeDrawer();
        if (softFail) return false;
        throw new Error(`[${username}][${billingGroup}] Billing group never appeared in Active Filter search results (outcome: ${searchOutcome || 'timeout'})`);
    }
    await randomSleepDuration(debug, 1, 2);

    // 5. Click every result card matching the billing group. Clicked cards move
    //    from the results list (below the "Search results" header) to the
    //    selected section above it, so re-query after each click until no
    //    unselected matching card remains.
    let clicks = 0;
    for (let i = 0; i < 25; i++) {
        const clickedOne = await page.evaluate((bg) => {
            const drawer = document.querySelector('.MuiDrawer-root');
            if (!drawer) return false;
            const hdr = Array.from(drawer.querySelectorAll('p'))
                .find(p => /^Search results/.test(p.textContent.trim()));
            if (!hdr) return false;
            const resultCards = Array.from(drawer.querySelectorAll('.MuiCard-root'))
                .filter(c => hdr.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING);
            const target = resultCards.find(c =>
                Array.from(c.querySelectorAll('p'))
                    .some(p => p.textContent.trim().toLowerCase() === bg.toLowerCase()));
            if (target) { target.click(); return true; }
            return false;
        }, billingGroup);
        if (!clickedOne) break;
        clicks++;
        await randomSleepDuration(debug, 1, 2);
    }
    if (!clicks) {
        await closeDrawer();
        if (softFail) return false;
        throw new Error(`[${username}][${billingGroup}] Could not select billing group card from search results`);
    }
    debug(`[${username}][${billingGroup}] Selected ${clicks} linked account card(s)`);

    // 6. Click "Set active accounts" and wait for the drawer to close
    const previousInvoiceNumber = await readFirstRowInvoiceNumber(page);
    debug(`[${username}][${billingGroup}] Previous first-row invoiceNumber: ${previousInvoiceNumber == null ? '(none)' : previousInvoiceNumber}`);

    const applied = await page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll('button'))
            .find(b => b.textContent.trim() === 'Set active accounts');
        if (btn) { btn.click(); return true; }
        return false;
    });
    if (!applied) throw new Error(`[${username}][${billingGroup}] Could not find "Set active accounts" button`);

    await page.waitForFunction(
        (sel) => !document.querySelector(sel),
        { timeout: 15000 },
        SEARCH_INPUT_SELECTOR
    ).catch(() => {});

    // 6. Wait (softly) for the DataGrid to reflect the filtered results
    const transitioned = await page.waitForFunction((prevInvoiceNumber) => {
        if (document.querySelector('.MuiDataGrid-overlay')) return true;

        const rows = Array.from(document.querySelectorAll('[role="row"]'))
            .filter(r => !r.querySelector('[role="columnheader"]'));
        if (!rows.length) return false;

        const fiberKey = Object.keys(rows[0]).find(k => k.startsWith('__reactFiber'));
        if (!fiberKey) return false;

        function findInvoiceNumber(fiber, depth) {
            depth = depth || 0;
            if (!fiber || depth > 25) return null;
            const row = fiber.memoizedProps && fiber.memoizedProps.row;
            if (row && typeof row === 'object' && row.invoiceNumber !== undefined) {
                return row.invoiceNumber;
            }
            return findInvoiceNumber(fiber.child, depth + 1)
                || findInvoiceNumber(fiber.sibling, depth + 1);
        }

        const currentInvoiceNumber = findInvoiceNumber(rows[0][fiberKey]);
        if (currentInvoiceNumber == null) return false;

        if (prevInvoiceNumber == null) return true;
        return String(currentInvoiceNumber) !== String(prevInvoiceNumber);
    }, { timeout: 15000 }, previousInvoiceNumber).then(() => true).catch(() => false);

    if (transitioned) {
        debug(`[${username}][${billingGroup}] Grid transition observed`);
    } else {
        debug(`[${username}][${billingGroup}] Grid transition not observed within timeout -- proceeding; the row-level billing-group guard below will catch any actual mismatch before files are written.`);
    }
    await randomSleepDuration(debug, 2, 3);

    return true;
}

// --- Scroll-collect every invoice row from the (virtualised) DataGrid ------
// MUI DataGrid only mounts rows that are within the scroller's viewport. We
// reset to the top, read currently-rendered rows via the same fiber walk used
// in the latest-only path, then advance the scroller by ~one viewport per
// iteration and repeat until the scroll position stops advancing AND no new
// invoiceIds have appeared for two consecutive passes. A hard cap on iterations
// prevents an unexpected runaway.
async function collectAllInvoiceRows(page) {
    const collected = new Map();

    await page.evaluate(() => {
        const scroller = document.querySelector('.MuiDataGrid-virtualScroller');
        if (scroller) scroller.scrollTop = 0;
    });
    await randomSleepDuration(debug, 1, 2);

    let stableScans = 0;
    let lastScrollTop = -1;
    const MAX_ITERATIONS = 200;
    for (let i = 0; i < MAX_ITERATIONS; i++) {
        const visibleRows = await page.evaluate(() => {
            const rows = Array.from(document.querySelectorAll('[role="row"]'))
                .filter(r => !r.querySelector('[role="columnheader"]'));

            function getRowProps(fiber, depth) {
                depth = depth || 0;
                if (!fiber || depth > 25) return null;
                const row = fiber.memoizedProps && fiber.memoizedProps.row;
                if (row && typeof row === 'object' && row.invoiceNumber !== undefined) {
                    return row;
                }
                return getRowProps(fiber.child, depth + 1)
                    || getRowProps(fiber.sibling, depth + 1);
            }

            const out = [];
            for (const r of rows) {
                const fiberKey = Object.keys(r).find(k => k.startsWith('__reactFiber'));
                if (!fiberKey) continue;
                const data = getRowProps(r[fiberKey]);
                if (data) out.push(data);
            }
            return out;
        });

        const sizeBefore = collected.size;
        for (const r of visibleRows) {
            const key = r.invoiceId != null ? `id:${r.invoiceId}` : `num:${r.invoiceNumber}`;
            if (!collected.has(key)) collected.set(key, r);
        }
        const newRowsThisPass = collected.size - sizeBefore;

        const scrollState = await page.evaluate(() => {
            const scroller = document.querySelector('.MuiDataGrid-virtualScroller');
            if (!scroller) return null;
            return {
                scrollTop: scroller.scrollTop,
                scrollHeight: scroller.scrollHeight,
                clientHeight: scroller.clientHeight,
            };
        });

        if (!scrollState) break;

        const atBottom = scrollState.scrollTop + scrollState.clientHeight >= scrollState.scrollHeight - 5;
        const scrollAdvanced = scrollState.scrollTop > lastScrollTop;
        lastScrollTop = scrollState.scrollTop;

        if (newRowsThisPass === 0 && (atBottom || !scrollAdvanced)) {
            stableScans++;
        } else {
            stableScans = 0;
        }
        if (stableScans >= 2) break;

        await page.evaluate(() => {
            const scroller = document.querySelector('.MuiDataGrid-virtualScroller');
            if (scroller) scroller.scrollTop += Math.max(scroller.clientHeight - 40, 100);
        });
        await randomSleepDuration(debug, 1, 2);
    }

    return Array.from(collected.values());
}

// --- Fetch one invoice PDF and write a copy per account in acctList -------
// If acctList is empty (HISTORY mode found a billing group not present in the
// DB), the file is saved with the billing group as the identifier instead of
// an account number: vendor_<billingGroup>_<date>.pdf.
async function downloadAndSaveInvoice(page, rowData, acctList, billingGroup, username) {
    const invoiceDate = rowData.invoiceDate
        ? DateTime.fromISO(rowData.invoiceDate).toFormat('yyyyMMdd')
        : 'unknown';

    const downloadUrl = `https://cep-api.constellation.com/invoice/api/v1/Invoice/${rowData.invoiceId}/Document`;
    debug(`[${username}][${billingGroup}] Fetching PDF for invoice #${rowData.invoiceNumber} (${invoiceDate}) from ${downloadUrl}...`);

    let buffer;
    try {
        const base64 = await page.evaluate(async (url) => {
            const tokenKey = Object.keys(sessionStorage).find(k => k.includes('-accesstoken-'));
            if (!tokenKey) throw new Error('MSAL access token not found in sessionStorage');
            const token = JSON.parse(sessionStorage.getItem(tokenKey)).secret;

            const res = await fetch(url, {
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
            const ab = await res.arrayBuffer();
            const bytes = new Uint8Array(ab);
            let binary = '';
            const chunkSize = 8192;
            for (let i = 0; i < bytes.length; i += chunkSize) {
                binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
            }
            return btoa(binary);
        }, downloadUrl);

        buffer = Buffer.from(base64, 'base64');

        if (!buffer || buffer.length < 1000) {
            debug(`[${username}][${billingGroup}] Download buffer too small (${buffer ? buffer.length : 0} bytes) -- skipping`);
            return;
        }
    } catch (e) {
        debug(`[${username}][${billingGroup}] Download failed:`, e.message);
        throw e;
    }

    const identifiers = acctList.length
        ? acctList.map(a => ({ label: a.acct_num, file: a.acct_num.replace(/[\/\\:\s]/g, '-') }))
        : [{ label: `<no DB acct; group ${billingGroup}>`, file: String(billingGroup).replace(/[\/\\:\s]/g, '-') }];

    for (const id of identifiers) {
        const targetFileName = `${vendor}_${id.file}_${invoiceDate}.pdf`;
        const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
        await fs.writeFile(targetFilePath, buffer);
        debug(`[${username}][${billingGroup}][${id.label}] Saved: ${targetFileName} (${buffer.length} bytes)`);
    }
}

// --- Read the current grid's first-row invoiceNumber (or null if empty) ---
async function readFirstRowInvoiceNumber(page) {
    return page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('[role="row"]'))
            .filter(r => !r.querySelector('[role="columnheader"]'));
        if (!rows.length) return null;

        const fiberKey = Object.keys(rows[0]).find(k => k.startsWith('__reactFiber'));
        if (!fiberKey) return null;

        function find(fiber, depth) {
            depth = depth || 0;
            if (!fiber || depth > 25) return null;
            const row = fiber.memoizedProps && fiber.memoizedProps.row;
            if (row && typeof row === 'object' && row.invoiceNumber !== undefined) {
                return row.invoiceNumber;
            }
            return find(fiber.child, depth + 1) || find(fiber.sibling, depth + 1);
        }

        return find(rows[0][fiberKey]);
    }).catch(() => null);
}

// --- Verify the grid row belongs to the expected billing group ------------
function detectBillingGroupMismatch(rowData, billingGroup) {
    if (!rowData || billingGroup == null) return null;

    const CANDIDATE_FIELDS = [
        'billingGroup', 'billingGroupId', 'billingGroupNumber', 'billingGroupNum',
        'customerNumber', 'customerNum', 'customerId',
        'accountGroup', 'groupId', 'groupNumber',
    ];

    const target = String(billingGroup).trim().toLowerCase();

    for (const field of CANDIDATE_FIELDS) {
        const raw = rowData[field];
        if (raw == null || raw === '') continue;
        const val = String(raw).trim().toLowerCase();
        if (val === target || val.includes(target) || target.includes(val)) {
            return null;
        }
        return { field, found: raw };
    }

    return null;
}

// --- Extract billing group ID from locating_instructions -------------------
// Patterns:
//   "...enter 7275790-22 in Billing group field..."   -> 7275790-22
//   "...enter BG-311226 in Billing group field..."     -> BG-311226
//   "...Located under customer number 7302697-11..."   -> 7302697-11
//   "...under Customer #713836-88751..."               -> 713836-88751
function extractBillingGroup(locatingInstructions) {
    if (!locatingInstructions) return null;

    const bgMatch = locatingInstructions.match(/enter\s+([\w-]+)\s+in\s+Billing\s+group/i);
    if (bgMatch) return bgMatch[1];

    const custMatch = locatingInstructions.match(/customer\s+(?:number|num)\s+([\w-]+)/i);
    if (custMatch) return custMatch[1];

    const bgMatchGeneric = locatingInstructions.match(/billing\s+group\s+([\w-]+)/i);
    if (bgMatchGeneric) return bgMatchGeneric[1];

    const hashMatch = locatingInstructions.match(/Customer\s+#([\w-]+)/i);
    if (hashMatch) return hashMatch[1];

    return null;
}

main();
