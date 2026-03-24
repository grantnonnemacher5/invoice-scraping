require("dotenv").config();
const debug = require('debug')('ep-scraper:directenergy');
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
const db = require("../../data/dw-config");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id = 87
const UTILITY_COMPANY_ID = 87;

// ─── Verified via Chrome inspection on 2026-03-20 ────────────────────────────
//
// Site: AngularJS SPA at https://myaccount.directenergy.com/portal#!/
// Auth: Cookie-based (same domain) — fetch(..., {credentials:'include'}) works
//
// Login flow:
//   1. Navigate to https://myaccount.directenergy.com/
//   2. Fill #EmailAddress, #Password, click button[type="submit"]
//   3. Success: a[href*="/Portal/LogOff"] appears in nav
//   NOTE: page.type() is used for password to ensure Angular ng-model fires
//
// Dashboard flow (after login):
//   1. "Customers" dropdown: [ng-model="customerSelection"] button.btn.dropdown-toggle
//      → search input appears: input[placeholder="Search..."]
//      → native input events required to trigger Angular filterText binding
//      → items: a[ng-click="UpdateSelection(customerdata)"]
//   2. "Accounts" dropdown: [ng-model="accountSelection"] button.btn.dropdown-toggle
//      → items already in DOM after customer selection: a[ng-click="updateModel(account)"]
//   3. After account selection: a[href*="/files/"] (Download Invoice link) renders
//      → href last path segment = MM-DD-YYYY (the invoice date)
//      → target="_blank" — we fetch the PDF directly via page.evaluate fetch
//
// Gas accounts use hyphenated IDs in the dropdown (e.g. "746841 - 930848").
// A single DB row may have multiple acct_nums separated by "/" — we save one
// copy of the PDF per acct_num, consistent with the Constellation approach.

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

let loginDetails = {
    loginUrl: "https://myaccount.directenergy.com/",
    usernameSelector: "#EmailAddress",
    passwordSelector: "#Password",
    loginButtonSelector: 'button[type="submit"]',
    // Use the Customers dropdown as the success signal — it only exists on the
    // dashboard and is always visible, avoiding the mobile-nav Log Out link
    // (zero-size, never passes visible:true) that a[href*="/Portal/LogOff"] hits.
    loginSuccessSelector: '[ng-model="customerSelection"]',
    // Keep bad-credentials selector tight: .help-block exists as a static hint
    // element on the login form itself and would cause a false-positive match.
    badCredentialsSelector: ".alert-danger",
    invalidFormDataEntered: ".alert-danger",
    online_access_username: "$$____________$$",
    online_access_password: "$$____________$$",
};

const DASHBOARD_URL = "https://myaccount.directenergy.com/portal#!/";

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID);

    for (const loginAccount of uniqueAccounts) {
        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            await browserHelper.logIn(loginDetails);
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);
            await scrapeAccount(browserHelper.page, loginAccount);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ online_access_username: loginAccount.online_access_username }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Process all accounts that share one login ────────────────────────────────
async function scrapeAccount(page, loginAccount) {
    const accounts = await db("utility_accounts")
        .where("utility_company_id", UTILITY_COMPANY_ID)
        .where("online_access_username", loginAccount.online_access_username)
        .where("status", "Active")
        .where("latest_invoice_date", "<", new Date(Date.now() - 86400000 * 28))
        .select("id", "acct_num", "locating_instructions", "latest_invoice_date");

    debug(`[${loginAccount.online_access_username}] ${accounts.length} accounts to process`);

    // ── Build group map: (customer, accountId) → [{id, acctNum}] ──────────────
    // "accountId" is the dropdown value, e.g. "746841 - 930848".
    // One DB row may contribute to multiple groups (e.g. "Accounts: A and B").
    // acct_num may have "/" separators representing multiple physical numbers.
    //
    // When no accountId is specified in the locating instructions (e.g. just
    // "Select Customer: Medstar Health Inc"), each DB row is keyed separately
    // by its own acct_num so each gets its own account selection.  The
    // acct_num is then passed to selectAccount() as a fallback lookup value —
    // electric accounts appear in the dropdown as plain numbers (e.g. "1097590")
    // that match the DB acct_num directly.
    const groupMap = {};
    for (const acct of accounts) {
        const pairs = parseLocatingInstructions(acct.locating_instructions);
        if (!pairs.length) {
            debug(`[${loginAccount.online_access_username}][${acct.acct_num}] Cannot parse locating instructions: "${acct.locating_instructions}" — skipping`);
            continue;
        }
        for (const { customer, accountId } of pairs) {
            // Split acct_num on "/" to get individual account numbers
            const acctNums = acct.acct_num.split(/\s*\/\s*/).map(n => n.trim()).filter(Boolean);

            let key;
            let dbAcctNumForSelection = null;

            if (accountId) {
                // Explicit account from locating instructions — group rows that share it
                key = `${customer}|||${accountId}`;
            } else {
                // No account in instructions: key per acct_num so each DB row
                // downloads its own invoice.  Use first acct_num as the value to
                // look up in the Accounts dropdown.
                key = `${customer}|||_db_${acct.acct_num}`;
                dbAcctNumForSelection = acctNums[0] || null;
            }

            if (!groupMap[key]) {
                groupMap[key] = {
                    customer,
                    accountId:              accountId || null,
                    dbAcctNumForSelection,  // non-null only for no-account-in-instructions rows
                    accts: [],
                };
            }

            for (const acctNum of acctNums) {
                // Avoid duplicates (same id + acctNum pair)
                if (!groupMap[key].accts.some(a => a.id === acct.id && a.acctNum === acctNum)) {
                    groupMap[key].accts.push({ id: acct.id, acctNum });
                }
            }
        }
    }

    const groups = Object.values(groupMap);
    debug(`[${loginAccount.online_access_username}] ${groups.length} unique (customer, account) groups to download`);

    for (const group of groups) {
        const acctLabel = group.accountId || (group.dbAcctNumForSelection ? `db:${group.dbAcctNumForSelection}` : 'none');
        debug(`[${loginAccount.online_access_username}] Group: Customer="${group.customer}", Account="${acctLabel}" (${group.accts.map(a => a.acctNum).join(', ')})`);
        try {
            await downloadForGroup(page, group, loginAccount.online_access_username);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Error in group Customer="${group.customer}" Account="${group.accountId}":`, err);
            await savePuppeteerError({ online_access_username: loginAccount.online_access_username }, err);
        }
        await randomSleepDuration(debug, 3, 5);
    }
}

// ─── Download the most recent invoice for one (customer, account) group ───────
// Navigates to the dashboard, selects customer, then selects account using:
//   • the explicit accountId from the locating instructions, OR
//   • the DB acct_num when no account appears in the instructions.
// If the Accounts dropdown is absent (customer has only one account, which is
// auto-selected), account selection is skipped and the download link is
// expected to appear immediately after customer selection.
async function downloadForGroup(page, group, username) {
    const { customer, accountId, dbAcctNumForSelection, accts } = group;
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    // The effective account to pass to selectAccount(): explicit instruction
    // value takes priority; fall back to DB acct_num for no-account rows.
    const accountToSelect = accountId || dbAcctNumForSelection || null;

    // ── 1. Navigate to dashboard (resets dropdown state) ─────────────────────
    debug(`[${username}][${customer}] Navigating to dashboard...`);
    await page.goto(DASHBOARD_URL, { waitUntil: "networkidle2", timeout: 60000 });
    await randomSleepDuration(debug, 3, 5);

    // ── 2. Select customer ────────────────────────────────────────────────────
    await selectCustomer(page, customer, username);
    await randomSleepDuration(debug, 3, 4);

    // ── 3. Select account — but only if the Accounts dropdown is present ──────
    // For some customers DirectEnergy omits the second dropdown entirely (only
    // one account exists) and the Download Invoice link appears immediately.
    if (accountToSelect) {
        // Give the page up to 5 s to render the Accounts dropdown toggle.
        const hasAccountDropdown = await page
            .waitForSelector('[ng-model="accountSelection"] button.btn.dropdown-toggle', { visible: true, timeout: 5000 })
            .then(() => true)
            .catch(() => false);

        if (hasAccountDropdown) {
            await selectAccount(page, accountToSelect, username);
            await randomSleepDuration(debug, 3, 4);
        } else {
            debug(`[${username}][${customer}] Accounts dropdown not present — single-account customer, proceeding to download`);
        }
    } else {
        debug(`[${username}][${customer}] No account ID to select`);
    }

    // ── 4. Wait for the Download Invoice link to appear ───────────────────────
    debug(`[${username}][${customer}][${accountId || 'n/a'}] Waiting for Download Invoice link...`);
    let downloadLinkHref;
    try {
        await page.waitForSelector('a[href*="/files/"]', { visible: true, timeout: 120000 });
        downloadLinkHref = await page.$eval('a[href*="/files/"]', el => el.href);
    } catch (e) {
        debug(`[${username}][${customer}][${accountId || 'n/a'}] Download Invoice link not found within timeout — skipping`);
        return;
    }

    debug(`[${username}][${customer}][${accountId || 'n/a'}] Download link: ${downloadLinkHref}`);

    // ── 5. Parse invoice date from URL ─────────────────────────────────────────
    const invoiceDate = parseDateFromUrl(downloadLinkHref);
    debug(`[${username}][${customer}][${accountId || 'n/a'}] Invoice date: ${invoiceDate}`);

    // ── 6. Fetch PDF via in-page fetch (cookie auth) ───────────────────────────
    // The link has target="_blank" so clicking would open a new tab.
    // Instead we fetch the PDF directly inside the page context using the
    // session cookies that are already present (same-domain auth).
    let buffer;
    try {
        const base64 = await page.evaluate(async (url) => {
            const res = await fetch(url, { credentials: 'include' });
            if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
            const ab = await res.arrayBuffer();
            const bytes = new Uint8Array(ab);
            let binary = '';
            const chunkSize = 8192;
            for (let i = 0; i < bytes.length; i += chunkSize) {
                binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
            }
            return btoa(binary);
        }, downloadLinkHref);

        buffer = Buffer.from(base64, 'base64');

        if (!buffer || buffer.length < 1000) {
            debug(`[${username}][${customer}][${accountId || 'n/a'}] PDF buffer too small (${buffer?.length} bytes) — skipping`);
            return;
        }
    } catch (e) {
        debug(`[${username}][${customer}][${accountId || 'n/a'}] PDF fetch failed:`, e.message);
        throw e;
    }

    // ── 7. Write one copy per acct_num in this group ───────────────────────────
    for (const { acctNum } of accts) {
        const cleanAcctNum = acctNum.replace(/[\/\\:\s]/g, '-');
        const targetFileName = `${vendor}_${cleanAcctNum}_${invoiceDate}.pdf`;
        const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
        await fs.writeFile(targetFilePath, buffer);
        debug(`[${username}][${customer}][${accountId || 'n/a'}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
    }
}

// ─── Select a customer from the Customers dropdown ────────────────────────────
// The customer dropdown uses Angular Bootstrap with a live search input.
// Native input events are required to trigger Angular's ng-model filter binding.
async function selectCustomer(page, customerName, username) {
    debug(`[${username}] Selecting customer: "${customerName}"`);

    // Wait for customer dropdown toggle and click it
    await page.waitForSelector('[ng-model="customerSelection"] button.btn.dropdown-toggle', { timeout: 30000 });
    await page.evaluate(() => {
        document.querySelector('[ng-model="customerSelection"] button.btn.dropdown-toggle').click();
    });
    await randomSleepDuration(debug, 1, 2);

    // Wait for the search input inside the open dropdown
    await page.waitForSelector('[ng-model="customerSelection"] input[placeholder="Search..."]', { visible: true, timeout: 15000 });

    // Type customer name via native events to trigger Angular's filterText binding.
    // Setting scope.filterText directly doesn't update the view; native keyboard
    // events on the input are required.
    await page.evaluate((searchText) => {
        const input = document.querySelector('[ng-model="customerSelection"] input[placeholder="Search..."]');
        input.focus();
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        nativeSetter.call(input, searchText);
        input.dispatchEvent(new Event('input',   { bubbles: true }));
        input.dispatchEvent(new Event('change',  { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
    }, customerName);

    await randomSleepDuration(debug, 2, 3);

    // Click the matching item.
    // Priority: exact (case-insensitive) → startsWith (case-insensitive) → includes.
    // If nothing else matches and only one item is visible, click it (the search
    // filter has already narrowed the list to just the relevant customer).
    const matched = await page.evaluate((targetName) => {
        const items = Array.from(document.querySelectorAll('a[ng-click="UpdateSelection(customerdata)"]'));
        const norm = s => s.trim().toLowerCase();
        const target = norm(targetName);
        let item = items.find(el => norm(el.textContent) === target);
        if (!item) item = items.find(el => norm(el.textContent).startsWith(target) || target.startsWith(norm(el.textContent)));
        if (!item) item = items.find(el => norm(el.textContent).includes(target) || target.includes(norm(el.textContent)));
        // Last resort: if the filter left exactly one result, just pick it
        if (!item && items.length === 1) item = items[0];
        if (item) { item.click(); return item.textContent.trim(); }
        return null;
    }, customerName);

    if (!matched) {
        throw new Error(`[${username}] Could not find customer "${customerName}" in Customers dropdown`);
    }
    debug(`[${username}] Selected customer: "${matched}"`);

    // Wait for the dropdown to close
    await page.waitForFunction(
        () => {
            const dd = document.querySelector('[ng-model="customerSelection"]');
            return dd && !dd.classList.contains('open');
        },
        { timeout: 10000 }
    ).catch(() => {});
}

// ─── Select an account from the Accounts dropdown ─────────────────────────────
// After customer selection the Accounts dropdown is populated immediately.
// Items are a[ng-click="updateModel(account)"] — no lazy load.
// We normalise spacing around hyphens to match "733920-77329" ↔ "733920 - 77329".
async function selectAccount(page, accountId, username) {
    debug(`[${username}] Selecting account: "${accountId}"`);

    // Wait for account dropdown toggle and click it
    await page.waitForSelector('[ng-model="accountSelection"] button.btn.dropdown-toggle', { timeout: 30000 });
    await page.evaluate(() => {
        document.querySelector('[ng-model="accountSelection"] button.btn.dropdown-toggle').click();
    });
    await randomSleepDuration(debug, 1, 2);

    // Wait for account items to be in the DOM
    await page.waitForSelector('a[ng-click="updateModel(account)"]', { timeout: 15000 });
    await randomSleepDuration(debug, 1, 2);

    // Find and click the matching account item
    const matched = await page.evaluate((targetId) => {
        const normalize = id => id.replace(/\s*-\s*/g, ' - ').trim();
        const normalizedTarget = normalize(targetId);
        const items = Array.from(document.querySelectorAll('a[ng-click="updateModel(account)"]'));
        const item = items.find(el => normalize(el.textContent.trim()) === normalizedTarget);
        if (item) { item.click(); return item.textContent.trim(); }
        // Log available items to help debug misses
        return { notFound: true, available: items.map(el => el.textContent.trim()) };
    }, accountId);

    if (!matched || matched.notFound) {
        const available = matched?.available || [];
        debug(`[${username}] Available accounts: ${available.join(', ')}`);
        throw new Error(`[${username}] Could not find account "${accountId}" in Accounts dropdown`);
    }
    debug(`[${username}] Selected account: "${matched}"`);

    // Wait for the dropdown to close
    await page.waitForFunction(
        () => {
            const dd = document.querySelector('[ng-model="accountSelection"]');
            return dd && !dd.classList.contains('open');
        },
        { timeout: 10000 }
    ).catch(() => {});
}

// ─── Parse locating instructions into (customer, accountId) pairs ─────────────
// All patterns seen in CSV:
//   "Select Customer: X and Account: 784091 - 944897"        → [{X, "784091 - 944897"}]
//   "Select Customer: X and Account: 733920-77329"           → [{X, "733920 - 77329"}]  ← normalised
//   "Select Customer: X and Accounts: A - B and A - C"       → [{X, "A - B"}, {X, "A - C"}]
//   "Select Customer: X and Account: A - B. Account may..."  → [{X, "A - B"}]  ← note stripped
//   "Select Customer: X"                                     → [{X, null}]
//   "Select Customer: X "  (trailing spaces/punctuation)     → [{X, null}]
function parseLocatingInstructions(instructions) {
    if (!instructions) return [];

    const text = instructions.trim();

    // Extract customer name: stops at " and Account(s):" or end-of-string
    const customerMatch = text.match(/Select Customer:\s*(.+?)(?:\s+and\s+Accounts?:|$)/i);
    if (!customerMatch) return [];

    const customer = customerMatch[1].trim().replace(/\s+$/, '').replace(/[,.\s]+$/, '').trim();
    if (!customer) return [];

    // Extract the accounts section after "and Account(s):"
    const accountsSection = text.match(/and\s+Accounts?:\s*(.+)/i);
    if (!accountsSection) {
        return [{ customer, accountId: null }];
    }

    let accountsStr = accountsSection[1];
    // Strip trailing notes that start with a capital letter after a period/comma
    // e.g. ". Account may be inactive in winter months."
    accountsStr = accountsStr.replace(/\.\s+[A-Z].*$/, '').trim();

    // Split on " and " to separate multiple account IDs
    // e.g. "746841 - 930848 and 746841 - 930849" → ["746841 - 930848", "746841 - 930849"]
    const parts = accountsStr.split(/\s+and\s+/i).map(p => p.trim()).filter(Boolean);

    return parts.map(part => ({
        customer,
        accountId: normalizeAccountId(part),
    }));
}

// ─── Normalise spacing around hyphens in account IDs ─────────────────────────
// "733920-77329"  → "733920 - 77329"
// "746841 - 930848" → "746841 - 930848"  (unchanged)
function normalizeAccountId(id) {
    if (!id) return id;
    return id.replace(/\s*-\s*/g, ' - ').trim();
}

// ─── Extract invoice date from a /files/ URL ──────────────────────────────────
// URL structure: .../files/MM-DD-YYYY  or  .../files/MM-DD-YYYY.pdf
// Returns YYYYMMDD string, or "unknown" if the pattern doesn't match.
function parseDateFromUrl(url) {
    const match = url.match(/\/(\d{2})-(\d{2})-(\d{4})(?:\.pdf)?(?:[?#].*)?$/);
    if (!match) return 'unknown';
    return `${match[3]}${match[1]}${match[2]}`; // YYYYMMDD
}

main();
