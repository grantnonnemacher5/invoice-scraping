require("dotenv").config();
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
const db = require("../../data/dw-config");

const vendor = getCompanyNameFromFile(__filename);

// ─── Config ──────────────────────────────────────────────────────────────────
// Duke Energy's Business Portal is a React SPA that starts to throw
// "Oops, something went wrong. We can't seem to find the page you were
// looking for." after ~8 successive BP-dropdown selections in the same
// tab (observed on requests@energyprint.com which has 10+ BPs in the
// dropdown).  Two defenses:
//   1. Only select the BPs we actually need (parsed from locating_instructions).
//   2. Re-navigate to the billing-history URL every RESET_AFTER_BP_CLICKS
//      selections so the SPA never accumulates enough state to wedge.
const RESET_AFTER_BP_CLICKS = 5;
// When an account has no locating_instructions we fall back to iterating BPs,
// but we refuse to click more than this many – partial data is better than a
// wedged session.
const MAX_FALLBACK_BP_CLICKS = 6;

// Utility company IDs for the two Duke sub-utilities that share the same portal
const UTILITY_COMPANY_IDS = [116, 284];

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
    // Duke Energy uses Auth0 at login.duke-energy.com (2-phase: email → then password on a new page)
    // browserHelper.logIn() handles 2-phase: submits step-1 with loginButtonSelector[0], waits for
    // passwordSelector to appear, then submits step-2 with loginButtonSelector[1].
    // /my-account/dashboard immediately triggers Auth0 redirect (shows #username).
    // /my-account/sign-in stays on the duke-energy.com React SPA and never reaches Auth0.
    loginUrl: 'https://www.duke-energy.com/my-account/dashboard',
    usernameSelector: '#username',                  // Auth0 step-1: email field
    passwordSelector: '#password',                  // Auth0 step-2: password field (separate page load)
    loginButtonSelector: ['button._button-login-id', 'button._button-login-password'],
    loginSuccessSelector: 'nav',   // <nav> is present on both the passkey-enrollment page and duke-energy.com post-redirect
    badCredentialsSelector: ".c53c50b04, [class*='error-global'], .alert-danger",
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

    // Gather accounts for both Duke Energy (116) and Duke Energy Progress (284).
    // getAccounts() gives us the distinct login list; per-account details
    // (acct_num + locating_instructions) are fetched below with a per-login
    // DB query so we can parse the locating_instructions for targeted scraping.
    const [result116, result284] = await Promise.all([
        getAccounts(116, { dateThreshold: 28, EXCLUDED_LOCATING_INSTRUCTIONS_TEXT: "Home", EXCLUDED_USERNAMES: ["jared.martin@highlandfleets.com"] }),
        getAccounts(284, { dateThreshold: 28, EXCLUDED_LOCATING_INSTRUCTIONS_TEXT: "Home", EXCLUDED_USERNAMES: ["jared.martin@highlandfleets.com"] }),
    ]);

    // Merge both sets so each unique login is processed once, even if it spans
    // both sub-utilities (e.g. utilities@energyprint.com has accounts under both
    // Duke Energy and Duke Energy Progress).
    const loginMap = new Map();
    for (const acc of [...result116.uniqueAccounts, ...result284.uniqueAccounts]) {
        const key = `${acc.online_access_username}||${acc.online_access_password}`;
        if (!loginMap.has(key)) loginMap.set(key, acc);
    }
    const uniqueLogins = Array.from(loginMap.values());

    debug(`Found ${uniqueLogins.length} unique logins`);

    for (const login of uniqueLogins) {
        const baseError = {
            utility_company_scraper_id: 20,
            online_access_username: login.online_access_username,
        };

        loginDetails.online_access_username = login.online_access_username;
        loginDetails.online_access_password = login.online_access_password;

        // Pull per-account data (acct_num + locating_instructions) from the DB
        // for this login.  Uses the same filters as getAccounts() so the rows
        // align — see getAccounts() in ../../helpers/scraperHelpers.js.
        const accounts = await fetchAccountsForLogin(login.online_access_username);

        debug(`\n\nSTART ═══ ${vendor} | ${login.online_access_username} (${accounts.length} accounts) ═══`);

        if (!accounts.length) {
            debug('No accounts needing bills for this login, skipping');
            continue;
        }

        // Attach a parsed target to each account (null if not parseable)
        for (const acct of accounts) {
            acct.target = parseLocatingInstructions(acct.locating_instructions);
            acct.acct_num_clean = (acct.acct_num || '').replace(/\s/g, '');
            acct.acct_num_norm = normalizeAcctNum(acct.acct_num);
        }

        // Log the per-account targets so the scraper's plan is inspectable in logs
        for (const acct of accounts) {
            debug(`  • ${acct.acct_num_clean}  ← ${describeTarget(acct.target)}  | "${acct.locating_instructions || ''}"`);
        }

        try {
            await browserHelper.logIn(loginDetails);

            // Handle "Continue without Passkey" prompt (Auth0 passkey screen)
            await clickContinueWithoutPasskeyIfPresent(browserHelper.page);

            // Handle Home / Business disambiguation (seen on Young Life account)
            await clickBusinessIfDisambiguationPresent(browserHelper.page);

            await scrapeAccountsForLogin(browserHelper.page, accounts);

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

// ─── DB helpers ───────────────────────────────────────────────────────────────

/**
 * Re-query utility_accounts for the rows relevant to one login.  Mirrors the
 * filters inside getAccounts() (status=Active, online delivery, date threshold,
 * excludes "Home" locating_instructions) so the rows line up with the acct_nums
 * that getAccounts() returned.  Returns: [{ id, acct_num, locating_instructions }]
 */
async function fetchAccountsForLogin(username) {
    const thresholdDate = new Date(Date.now() - 86400000 * 28);
    return db("utility_accounts")
        .whereIn("utility_company_id", UTILITY_COMPANY_IDS)
        .where("online_access_username", username)
        .where("status", "Active")
        .where("delivery_method", "LIKE", "%online%")
        .where("invoice_requires_manual_processing", "!=", true)
        .andWhere(function () {
            this.whereNull("latest_invoice_date").orWhere("latest_invoice_date", "<", thresholdDate);
        })
        // Defense-in-depth: Home-Duke-Energy accounts are excluded at getAccounts()
        // too, but repeat the check here so a DB change in one place can't quietly
        // reintroduce them.
        .andWhere(function () {
            this.whereNull("locating_instructions").orWhere("locating_instructions", "NOT LIKE", "%Home%");
        })
        .select("id", "acct_num", "locating_instructions");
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
 *
 * FIX: The disambiguation cards are React components. Native target.click()
 * only fires a DOM event — it does NOT trigger React's synthetic event system,
 * so the navigation never happens even though the card may highlight visually.
 * Solution: invoke the React onClick handler directly via the component fiber,
 * exactly as selectDropdownOptionAndWaitForApi does for the BP/Portfolio dropdowns.
 * Also replaced the blind sleep with an explicit navigation / element wait so we
 * don't proceed to the business portal while still sitting on the picker page.
 */
async function clickBusinessIfDisambiguationPresent(page) {
    await randomSleepDuration(debug, 2, 5);

    // Primary selector matches the card divs Duke Energy renders for each account type.
    const cardSelector = 'li div.relative.ease-in-out';
    const cardHandles = await page.$$(cardSelector);
    if (!cardHandles.length) return;

    debug(`Disambiguation page detected (${cardHandles.length} options)`);

    // CRITICAL: Register the navigation listener BEFORE firing the click.
    // If the SPA router navigates immediately on click, a listener registered
    // after page.evaluate() returns will miss the event.
    const navigationPromise = Promise.race([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 25_000 }),
        page.waitForSelector(dashboardSelectors.businessPartnerDropdown, { timeout: 25_000 }),
        page.waitForFunction(
            (sel) => !document.querySelector(sel),
            { timeout: 25_000 },
            cardSelector
        ),
    ]).catch(() => null);

    // Pick the Business card — prefer text match, else second or first card.
    let targetHandle = null;
    for (const handle of cardHandles) {
        const text = await handle.evaluate(el => el.textContent);
        if (/business/i.test(text)) { targetHandle = handle; break; }
    }
    if (!targetHandle) targetHandle = cardHandles[1] || cardHandles[0];

    // Walk up from the inner div to the <li> ancestor — that is the actual
    // interactive container and the most reliable click target.
    const liHandle = await targetHandle.evaluateHandle(el => {
        let node = el;
        while (node && node.tagName !== 'LI') node = node.parentElement;
        return node || el;
    });
    const clickTarget = liHandle.asElement() || targetHandle;

    // Use Puppeteer's native ElementHandle.click() — this dispatches real CDP
    // pointer events (pointerdown → mousedown → pointerup → mouseup → click)
    // that bubble through the DOM and reach React's root delegation listener,
    // which is why fiber / evaluate approaches failed.
    await clickTarget.click();
    debug('Clicked Business disambiguation option (Puppeteer native click on <li>)');

    await navigationPromise;
    await randomSleepDuration(debug, 3, 5);
}

// ─── Locating-instructions parsing ───────────────────────────────────────────

/**
 * Parse the DB's `locating_instructions` field into a structured target.
 * Supported Duke Energy patterns (observed in CSV as of 2026-03):
 *
 *   "Select Business Duke Energy. Locate account under customer number: 1102688155."
 *     → { type: 'bp', id: '1102688155' }
 *
 *   "Select Business Partner: 1200552394"
 *   "Select Business Partner: 1114817057 (HEF-P KIPP DURHAM LLC)"
 *     → { type: 'bp', id: '<digits>' }
 *
 *   "Select Business Duke Energy. Locate account under 3rd instance of portfolio: 1107114061_1."
 *     → { type: 'portfolio', id: '1107114061_1', instance: 3 }
 *
 *   "Select Home Duke Energy."        → { type: 'home' }  (upstream filter should
 *                                         already exclude; keep as defense)
 *   ""  /  null  /  unrecognised      → null  (caller will fall back to iteration)
 */
function parseLocatingInstructions(instructions) {
    if (!instructions) return null;
    const text = String(instructions).trim();

    if (/Select\s+Home\s+Duke\s+Energy/i.test(text)) {
        return { type: 'home' };
    }

    // "Nth instance of portfolio: <id>" — e.g. "3rd instance of portfolio: 1107114061_1"
    // NB: charset excludes `.` so a trailing sentence period ("...1107114061_1.") doesn't
    // leak into the captured id. Portfolio ids observed so far are digits+underscore only.
    const portfolioMatch = text.match(/(\d+)\s*(?:st|nd|rd|th)?\s+instance\s+of\s+portfolio\s*[:#]?\s*([A-Za-z0-9_-]+)/i);
    if (portfolioMatch) {
        return {
            type: 'portfolio',
            id: portfolioMatch[2],
            instance: parseInt(portfolioMatch[1], 10),
        };
    }

    // "customer number: NNNN" — most common Duke pattern
    const customerNumMatch = text.match(/customer\s+number\s*[:#]?\s*([0-9][0-9\s-]*)/i);
    if (customerNumMatch) {
        const id = customerNumMatch[1].replace(/[\s-]/g, '');
        if (id) return { type: 'bp', id };
    }

    // "Business Partner: NNNN" (optionally followed by " (Name)")
    const bpMatch = text.match(/Business\s+Partner\s*[:#]?\s*([0-9][0-9\s-]*)/i);
    if (bpMatch) {
        const id = bpMatch[1].replace(/[\s-]/g, '');
        if (id) return { type: 'bp', id };
    }

    return null;
}

function describeTarget(t) {
    if (!t) return 'no-target';
    if (t.type === 'bp') return `bp:${t.id}`;
    if (t.type === 'portfolio') return `portfolio:${t.id}#${t.instance}`;
    return t.type;
}

// ─── Main scrape flow (per login) ─────────────────────────────────────────────

async function scrapeAccountsForLogin(page, accounts) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    // Group accounts by the target we need to navigate to.  Multiple accounts
    // often share the same BP (e.g. 6 meters under customer number 1102688155),
    // so a single BP selection will cover all of them.
    const bpGroups = new Map();          // bpId -> [accounts]
    const portfolioGroups = new Map();   // "instance|id" -> { instance, id, accts }
    const unlabeled = [];                // accounts with null/unknown target

    for (const acct of accounts) {
        const t = acct.target;
        if (!t || t.type === 'home') {
            if (!t) unlabeled.push(acct);
            // 'home' already excluded at query level; ignore
            continue;
        }
        if (t.type === 'bp') {
            if (!bpGroups.has(t.id)) bpGroups.set(t.id, []);
            bpGroups.get(t.id).push(acct);
        } else if (t.type === 'portfolio') {
            const key = `${t.instance}|${t.id}`;
            if (!portfolioGroups.has(key)) {
                portfolioGroups.set(key, { instance: t.instance, id: t.id, accts: [] });
            }
            portfolioGroups.get(key).accts.push(acct);
        }
    }

    debug(`Plan: ${bpGroups.size} BP group(s), ${portfolioGroups.size} portfolio-only group(s), ${unlabeled.length} unlabeled`);

    // Navigate to billing history once; capture both the initial API response
    // AND the response fired by setRowsPerPage(25). The default pagination is
    // 10 rows, so the nav response is a truncated view; the rows-per-page
    // response is the 25-row superset we actually want to match against.
    const navApiResponse = await navigateToBillingHistory(page);
    const rowsApiResponse = await setRowsPerPage(page, 25);
    const initialApiResponse = rowsApiResponse || navApiResponse;
    await randomSleepDuration(debug, 2, 3);

    // Read BP dropdown options up-front.  Empty => single-BP login => skip BP selection.
    const businessPartners = await safeGetDropdownOptions(page, dashboardSelectors.businessPartnerDropdown);
    debug(`Business Partners available: ${businessPartners.length}`);

    // Track which account numbers we've successfully downloaded (de-dupe).
    const downloaded = new Set();

    // ── Fast path: single-BP login (dropdown absent) ────────────────────────
    // Examples: energy@highlandfleets.com, carissa.massaro@energyprint.com.
    // Also applies to camping@sw.younglife.org post-Business-disambiguation if
    // it exposes the Portfolio dropdown directly.
    if (businessPartners.length === 0) {
        debug('No BP dropdown — single-BP login');
        await processCurrentView(page, initialApiResponse, accounts, portfolioGroups, downloaded);
        reportUndownloaded(accounts, downloaded);
        return;
    }

    // ── Default-BP fast path ────────────────────────────────────────────────
    // If any of our target BPs happens to be the login's Default BP, the
    // initialApiResponse already contains that BP's invoices.  Clicking the
    // already-selected option in Duke's React-16 MultiSelect is a no-op that
    // does NOT fire a new API call, so we must consume the initial response
    // directly (otherwise the waitForResponse below would time out and we'd
    // "lose" the accounts — this was the root cause of the missed matches on
    // requests@energyprint.com / utilities@energyprint.com).
    const defaultBpIdx = findDefaultBpIndex(businessPartners);
    if (defaultBpIdx !== -1) {
        const defaultOptionText = businessPartners[defaultBpIdx];
        debug(`Default BP in dropdown: [${defaultBpIdx}] "${defaultOptionText}"`);
        for (const [bpId, groupAccounts] of Array.from(bpGroups)) {
            const bpIdx = findBpIndex(businessPartners, bpId);
            if (bpIdx === defaultBpIdx) {
                debug(`▶ BP ${bpId} is the login's Default — using initial API response (${groupAccounts.length} acct(s))`);
                const acctNums = groupAccounts.map(a => a.acct_num_clean);
                await processCurrentView(page, initialApiResponse, groupAccounts, portfolioGroups, downloaded, acctNums);
                bpGroups.delete(bpId);
            }
        }
    }

    // ── Targeted BP selection (primary path) ────────────────────────────────
    let bpClicksSinceReset = 0;
    for (const [bpId, groupAccounts] of bpGroups) {
        const bpIdx = findBpIndex(businessPartners, bpId);
        if (bpIdx === -1) {
            debug(`  ✗ BP ${bpId} not found in dropdown — skipping (${groupAccounts.length} account(s) will be missed)`);
            continue;
        }
        debug(`▶ Selecting BP ${bpId} [idx ${bpIdx}] → "${businessPartners[bpIdx]}" (${groupAccounts.length} acct(s))`);

        // Periodic reset — the SPA wedges after ~8 BP selections in the same tab.
        if (bpClicksSinceReset >= RESET_AFTER_BP_CLICKS) {
            debug(`  ⟲ resetting billing history (${bpClicksSinceReset} BP clicks since last reset)`);
            await navigateToBillingHistory(page);
            await setRowsPerPage(page, 25);
            bpClicksSinceReset = 0;
        }

        try {
            // Pass the BP id as textIncludes so the selection survives React
            // virtualization (only the first ~8 options have rendered fibers).
            const apiResponse = await selectDropdownOptionAndWaitForApi(
                page,
                dashboardSelectors.businessPartnerDropdown,
                bpIdx,
                dashboardSelectors.billsHistoryApiPath,
                { textIncludes: bpId, defaultOptionText: businessPartners[defaultBpIdx] || null }
            );
            bpClicksSinceReset += 1;
            await randomSleepDuration(debug, 3, 5);

            // Detect the "Oops" error page — if the BP dropdown disappeared the SPA
            // has navigated away.  Reset and continue to the next target.
            if (await isOopsPage(page)) {
                debug('  ⚠ "Oops" page detected — resetting');
                await navigateToBillingHistory(page);
                await setRowsPerPage(page, 25);
                bpClicksSinceReset = 0;
                continue;
            }

            const acctNums = groupAccounts.map(a => a.acct_num_clean);
            await processCurrentView(page, apiResponse, groupAccounts, portfolioGroups, downloaded, acctNums);

        } catch (err) {
            debug(`  ✗ Error processing BP ${bpId}:`, err.message);
            try {
                await navigateToBillingHistory(page);
                await setRowsPerPage(page, 25);
                bpClicksSinceReset = 0;
            } catch (_) { /* best-effort */ }
        }
    }

    // ── Portfolio-only targets (no BP instruction given, e.g. camping@) ─────
    // These accounts specified ONLY "Nth instance of portfolio: <id>", implying
    // a single-BP login where the portfolio dropdown is primary.  On multi-BP
    // logins we'd need the BP chosen first, but Duke customers that use this
    // pattern happen to have 1 BP each.
    if (portfolioGroups.size) {
        for (const [, g] of portfolioGroups) {
            const stillNeeded = g.accts.filter(a => !downloaded.has(a.acct_num_norm));
            if (!stillNeeded.length) continue;
            debug(`▶ Portfolio target: ${g.id} #${g.instance} (${stillNeeded.length} acct(s) still needed)`);
            try {
                await processPortfolioTarget(page, g.instance, g.id, stillNeeded, downloaded);
            } catch (err) {
                debug(`  ✗ Portfolio ${g.id}#${g.instance} failed:`, err.message);
                try { await navigateToBillingHistory(page); } catch (_) {}
            }
        }
    }

    // ── Fallback: unlabeled accounts via capped BP iteration ────────────────
    // For logins like jared.martin@ where some rows have no locating_instructions,
    // iterate BPs we haven't touched yet, up to a hard cap.  We stop early if
    // every unlabeled acct_num has been downloaded.
    const stillNeeded = unlabeled.filter(a => !downloaded.has(a.acct_num_norm));
    if (stillNeeded.length) {
        debug(`Fallback: iterating remaining BPs for ${stillNeeded.length} unlabeled account(s) (cap ${MAX_FALLBACK_BP_CLICKS})`);
        await iterateRemainingBpsForUnlabeled(page, businessPartners, bpGroups, stillNeeded, downloaded, bpClicksSinceReset);
    }

    reportUndownloaded(accounts, downloaded);
}

/**
 * After selecting a BP (or on the default view), process the current API
 * response: download any matching invoices, then — if the BP has multiple
 * portfolios — iterate portfolios too.
 *
 * `acctNums` limits the per-invoice match to the caller's current group;
 * if omitted, matches against all `accounts`.
 */
async function processCurrentView(page, apiResponse, accounts, portfolioGroups, downloaded, acctNums) {
    const invoices = apiResponse ? await parseInvoiceResponse(apiResponse) : [];
    const acctNumsForMatch = acctNums || accounts.map(a => a.acct_num_clean);
    const matching = getMostRecentInvoicesForAccounts(invoices, acctNumsForMatch);

    // 1) ALWAYS download anything already visible in the current response, even
    //    when there are multiple portfolios in the dropdown. The currently-
    //    selected portfolio's invoices live in this response; if we skip this
    //    step and go straight to iteration, the first portfolio-dropdown click
    //    lands on the already-selected option (a no-op in Duke's React-16
    //    MultiSelect) which times out on waitForResponse and wedges the
    //    dropdown for subsequent clicks. Harvesting matches first means we
    //    only iterate portfolios we actually still need.
    if (matching.length) {
        debug(`  └─ ${matching.length} match(es) in current view`);
        await downloadMatchingInvoices(page, matching);
        matching.forEach(i => downloaded.add(normalizeAcctNum(i.contractAccountNumber)));
    }

    const portfolios = await safeGetDropdownOptions(page, dashboardSelectors.portfolioDropdown);

    // 2) Single-portfolio (or no portfolio dropdown) case — nothing else to do.
    if (portfolios.length <= 1) {
        if (!matching.length) {
            debug(`  └─ No matches for these accounts in default view`);
            // Help future diagnosis: show the raw API account numbers so we can
            // see any formatting mismatch between CSV and API.
            const apiAccts = Array.from(new Set(invoices.map(i => i.contractAccountNumber))).slice(0, 15);
            debug(`       looking for: ${acctNumsForMatch.join(', ')}`);
            debug(`       API returned (first 15): ${apiAccts.join(', ')}`);
        }
        return;
    }

    // 3) Multiple portfolios — iterate for accounts we still need. Skip if the
    //    current view already covered everything (common when a BP has several
    //    portfolios but all target accounts sit in the one that's pre-selected).
    const stillNeeded = accounts.filter(a => !downloaded.has(a.acct_num_norm));
    if (!stillNeeded.length) {
        debug(`  └─ Current view covered all target accounts — skipping portfolio iteration`);
        return;
    }

    debug(`  └─ ${portfolios.length} portfolios — iterating for ${stillNeeded.length} remaining account(s)`);
    for (let pIdx = 0; pIdx < portfolios.length; pIdx++) {
        // Bail as soon as we've covered every account, so we don't waste clicks
        // (and potentially wedge the SPA) after we're already done.
        if (accounts.every(a => downloaded.has(a.acct_num_norm))) {
            debug(`    └─ All target accounts downloaded — stopping portfolio iteration`);
            break;
        }

        try {
            const pRsp = await selectDropdownOptionAndWaitForApi(
                page,
                dashboardSelectors.portfolioDropdown,
                pIdx,
                dashboardSelectors.billsHistoryApiPath
            );
            await randomSleepDuration(debug, 2, 3);

            // No API response usually means we clicked the currently-selected
            // option (a no-op in the React-16 MultiSelect). Its invoices are
            // already in the response we processed at the top of this fn, so
            // we can safely move on.
            if (!pRsp) {
                debug(`    ⤼ [Portfolio ${pIdx + 1}/${portfolios.length}] ${portfolios[pIdx]} — no API response (likely already selected); skipping`);
                continue;
            }

            const pInvoices = await parseInvoiceResponse(pRsp);
            const pMatching = getMostRecentInvoicesForAccounts(pInvoices, acctNumsForMatch)
                .filter(inv => !downloaded.has(normalizeAcctNum(inv.contractAccountNumber)));
            if (pMatching.length) {
                debug(`    └─ [Portfolio ${pIdx + 1}/${portfolios.length}] ${portfolios[pIdx]} → ${pMatching.length} match(es)`);
                await downloadMatchingInvoices(page, pMatching);
                pMatching.forEach(i => downloaded.add(normalizeAcctNum(i.contractAccountNumber)));
            }
        } catch (err) {
            debug(`    ✗ Portfolio [${pIdx}] ${portfolios[pIdx]} failed:`, err.message);
        }
    }
}

/**
 * Select the Nth occurrence of a portfolio id in the Portfolio dropdown and
 * download invoices for `accts`.
 */
async function processPortfolioTarget(page, instance, id, accts, downloaded) {
    const portfolios = await safeGetDropdownOptions(page, dashboardSelectors.portfolioDropdown);
    if (!portfolios.length) {
        debug(`  ⚠ Portfolio dropdown absent — cannot select ${id}#${instance}`);
        return;
    }

    // Find the Nth entry whose text includes the portfolio id
    const matchingIndexes = portfolios
        .map((text, idx) => ({ text, idx }))
        .filter(({ text }) => text && text.includes(id))
        .map(({ idx }) => idx);

    if (!matchingIndexes.length) {
        debug(`  ⚠ Portfolio "${id}" not found in dropdown (${portfolios.length} options)`);
        return;
    }
    // instance is 1-indexed in the locating_instructions ("3rd instance")
    const targetIdx = matchingIndexes[Math.min(instance, matchingIndexes.length) - 1];
    debug(`  Portfolio "${id}" found at indexes ${matchingIndexes.join(',')}, using instance #${instance} → idx ${targetIdx}`);

    const pRsp = await selectDropdownOptionAndWaitForApi(
        page,
        dashboardSelectors.portfolioDropdown,
        targetIdx,
        dashboardSelectors.billsHistoryApiPath
    );
    await randomSleepDuration(debug, 2, 3);

    const pInvoices = pRsp ? await parseInvoiceResponse(pRsp) : [];
    const acctNums = accts.map(a => a.acct_num_clean);
    const pMatching = getMostRecentInvoicesForAccounts(pInvoices, acctNums)
        .filter(inv => !downloaded.has(normalizeAcctNum(inv.contractAccountNumber)));
    if (pMatching.length) {
        debug(`    └─ ${pMatching.length} match(es) in portfolio ${id}#${instance}`);
        await downloadMatchingInvoices(page, pMatching);
        pMatching.forEach(i => downloaded.add(normalizeAcctNum(i.contractAccountNumber)));
    } else {
        debug(`    └─ No matches in portfolio ${id}#${instance}`);
    }
}

/**
 * Fallback iteration for accounts that came in with no locating_instructions.
 * Skip BPs we've already visited.  Capped hard at MAX_FALLBACK_BP_CLICKS to
 * avoid the 8-BP SPA-wedge.
 */
async function iterateRemainingBpsForUnlabeled(page, businessPartners, visitedBpGroups, unlabeled, downloaded, bpClicksSinceReset) {
    const visitedIndexes = new Set();
    for (const bpId of visitedBpGroups.keys()) {
        const idx = findBpIndex(businessPartners, bpId);
        if (idx !== -1) visitedIndexes.add(idx);
    }

    let clicks = 0;
    for (let bpIdx = 0; bpIdx < businessPartners.length; bpIdx++) {
        if (visitedIndexes.has(bpIdx)) continue;
        if (clicks >= MAX_FALLBACK_BP_CLICKS) {
            debug(`  Fallback cap (${MAX_FALLBACK_BP_CLICKS}) reached — stopping`);
            break;
        }
        const stillNeeded = unlabeled.filter(a => !downloaded.has(a.acct_num_norm));
        if (!stillNeeded.length) {
            debug('  All unlabeled accounts downloaded — stopping fallback early');
            break;
        }

        if (bpClicksSinceReset >= RESET_AFTER_BP_CLICKS) {
            await navigateToBillingHistory(page);
            await setRowsPerPage(page, 25);
            bpClicksSinceReset = 0;
        }

        debug(`  Fallback BP [${bpIdx}]: "${businessPartners[bpIdx]}"`);
        try {
            const apiResponse = await selectDropdownOptionAndWaitForApi(
                page, dashboardSelectors.businessPartnerDropdown, bpIdx,
                dashboardSelectors.billsHistoryApiPath
            );
            bpClicksSinceReset += 1;
            clicks += 1;
            await randomSleepDuration(debug, 3, 5);

            if (await isOopsPage(page)) {
                debug('  ⚠ "Oops" page — stopping fallback');
                break;
            }

            const acctNums = stillNeeded.map(a => a.acct_num_clean);
            await processCurrentView(page, apiResponse, stillNeeded, new Map(), downloaded, acctNums);
        } catch (err) {
            debug(`  ✗ Fallback BP [${bpIdx}] error:`, err.message);
            try { await navigateToBillingHistory(page); } catch (_) {}
            bpClicksSinceReset = 0;
        }
    }
}

function reportUndownloaded(accounts, downloaded) {
    const missed = accounts.filter(a => !downloaded.has(a.acct_num_norm));
    if (missed.length) {
        debug(`⚠ ${missed.length} account(s) not downloaded:`);
        for (const a of missed) {
            debug(`    - ${a.acct_num_clean} (${describeTarget(a.target)})`);
        }
    } else {
        debug(`✓ All ${accounts.length} accounts downloaded for this login`);
    }
}

/**
 * Match a customer number / BP id against the dropdown option text.
 * Duke shows options like "ACME CORP (1102688155)" or plain "1102688155".
 * We match on substring, anchored to a digit boundary so 112 doesn't match 1120.
 */
function findBpIndex(options, bpId) {
    if (!bpId) return -1;
    const re = new RegExp(`(?:^|\\D)${bpId}(?:\\D|$)`);
    for (let i = 0; i < options.length; i++) {
        if (re.test(options[i] || '')) return i;
    }
    return -1;
}

/**
 * Detect Duke's "Default" suffix on a dropdown option.  The business-partner
 * option list marks the user's default BP like:
 *   "1102694179(UNC ROCKINGHAM HEALTH CARE ) Default"
 *
 * When the target BP matches the Default, the initial billinghistory API call
 * already contains that BP's invoices — we can skip the BP-click entirely
 * (which is flaky on Duke's React-16 MultiSelect) and use the initial response.
 */
function isBpOptionDefault(optionText) {
    return /\bDefault\s*$/i.test(String(optionText || ''));
}

/**
 * Index of the option marked "Default" in the BP dropdown (or -1 if none).
 */
function findDefaultBpIndex(options) {
    for (let i = 0; i < options.length; i++) {
        if (isBpOptionDefault(options[i])) return i;
    }
    return -1;
}

// ─── SPA resilience helpers ──────────────────────────────────────────────────

/**
 * Navigate to the billing-history page and wait for the initial API response.
 * Used both at the start of a login's scrape and as a reset between BP clicks
 * to avoid the "Oops" page caused by too many rapid BP switches.
 */
async function navigateToBillingHistory(page) {
    debug('Navigating to billing history…');
    await randomSleepDuration(debug, 3, 6);
    const [, apiResponse] = await Promise.all([
        page.goto(dashboardSelectors.billsHistoryPage).catch(() => null),
        page.waitForResponse(
            r => r.url().includes(dashboardSelectors.billsHistoryApiPath) && r.request().method() === 'POST',
            { timeout: 60_000 }
        ).catch(() => null),
    ]);
    await randomSleepDuration(debug, 2, 4);
    return apiResponse;
}

/**
 * Duke's generic error page contains this text.  Checking via evaluate keeps the
 * detection resilient to className churn.
 */
async function isOopsPage(page) {
    return page.evaluate(() => /Oops,\s*something\s+went\s+wrong/i.test(document.body?.textContent || '')).catch(() => false);
}

async function safeGetDropdownOptions(page, selector) {
    try {
        return await getDropdownOptions(page, selector);
    } catch (err) {
        debug(`  (dropdown ${selector} read failed: ${err.message})`);
        return [];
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
 * Normalise an account number for comparison.  The CSV often stores numbers
 * with spaces ("9101 1877 8758"); Duke's API sometimes returns the same value
 * with leading zero padding, no spaces, dashes, or a different width.  Strip
 * everything non-alphanumeric and remove leading zeros so the two sides line
 * up. We keep a separate `acct_num_clean` (no-spaces only) for logging.
 */
function normalizeAcctNum(raw) {
    if (raw == null) return '';
    return String(raw).replace(/[^A-Za-z0-9]/g, '').replace(/^0+/, '');
}

/**
 * From a raw invoiceRecords array, keep only the single most-recent downloadable
 * invoice per account, filtered to accounts in acctNums (or acctNumsNorm).
 *
 * Matching is done on the *normalised* account number so CSV formatting quirks
 * (spaces, dashes) and API formatting quirks (leading-zero padding) don't
 * cause a miss.  The returned invoice keeps the API's original
 * `contractAccountNumber` (used for the filename) but also carries
 * `_matchedAcctNum` = the CSV-side value it matched, for logging/dedupe.
 */
function getMostRecentInvoicesForAccounts(invoiceRecords, acctNums) {
    // Build normalised → original-CSV-value map so we can report matches back
    const normMap = new Map();
    for (const a of acctNums) {
        const n = normalizeAcctNum(a);
        if (n) normMap.set(n, a);
    }

    const best = {};
    for (const inv of invoiceRecords) {
        const acct = inv.contractAccountNumber;
        const acctNorm = normalizeAcctNum(acct);
        if (!normMap.has(acctNorm)) continue;
        if (!inv.documentNumber) continue; // no PDF available yet

        // Normalise to YYYYMMDD for comparison
        const dateStr = (inv.billEndDate || '').replace(/(\d{2})\/(\d{2})\/(\d{4})/, '$3$1$2');
        const key = acctNorm;
        if (!best[key] || dateStr > best[key].billEndDate) {
            best[key] = { ...inv, billEndDate: dateStr, _matchedAcctNum: normMap.get(acctNorm) };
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
        await randomSleepDuration(debug, 2, 5);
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

        // If the dropdown selection didn't fire an API response, the filter didn't
        // apply (account may not exist in the dropdown).  Bail now rather than
        // clicking a random first link that belongs to a different account.
        if (!accountFilterApiResponse) {
            debug(`  Fallback: no API response after filtering – account ${contractAccountNumber} not found in dropdown`);
            return false;
        }

        await deleteFileIfExists(path.join(browserHelper.__downloadPath, serverFileName));

        // Use the same account-verified row-click as the primary path so we never
        // download the wrong bill even if the filter left extra rows visible.
        const [clicked, pdfResponse] = await Promise.all([
            page.evaluate((acctNum) => {
                const rows = Array.from(document.querySelectorAll('tr'));
                const targetRow = rows.find(row => {
                    const cells = row.querySelectorAll('td');
                    // Account number is in the 4th cell (index 3) – same as primary path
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
                r => r.url().includes('/pdf/getpdf') && r.request().method() === 'POST',
                { timeout: 30_000 }
            ).catch(() => null),
        ]);

        if (!clicked) {
            debug(`  Fallback: row for ${contractAccountNumber} not found in filtered table`);
            return false;
        }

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

async function getDropdownOptions(page, selector) {
    const el = await page.$(selector);
    if (!el) return [];
    await el.evaluate(node => node.querySelector('.Header')?.click());
    await randomSleepDuration(debug, 1, 2);
    const options = await page.evaluate((sel) => {
        const dd = document.querySelector(sel);
        return Array.from(dd?.querySelectorAll('.OptionList__item') || [])
            .map(li => li.querySelector('label.Option')?.textContent?.trim()
                    || li.textContent?.trim());
    }, selector);
    await el.evaluate(node => node.querySelector('.Header')?.click());
    await randomSleepDuration(debug, 0.5, 1);
    return options.filter(Boolean);
}

/**
 * Click an option in a Duke MultiSelect dropdown and wait for the
 * getinvoicehistory POST that the click should trigger.
 *
 * Duke's dropdown uses React virtualization: with 25+ BPs, only the first
 * ~8 `.OptionList__item label.Option` elements are actually rendered with
 * React fibers.  Clicking an index past the rendered window silently fails
 * (the old scraper's "crash at customer 8" was the same underlying bug —
 * the 9th click didn't fire, and subsequent BP changes got the SPA into a
 * bad state).  To fix:
 *
 *   1. Open the dropdown.
 *   2. Scroll the OptionList until the target item (by index, or by a
 *      text-match predicate) is rendered and in view.
 *   3. Try three click strategies, in order:
 *        (a) React fiber pendingProps.onClick / memoizedProps.onClick
 *        (b) native label.click()
 *        (c) dispatch synthetic MouseEvent
 *   4. In parallel, wait up to 30s for a POST to /getinvoicehistory.
 *
 * `matchFn` can be supplied as `{ index }` or `{ textIncludes: "1102694179" }`.
 */
async function selectDropdownOptionAndWaitForApi(page, selector, optionIndex, apiPath, opts = {}) {
    const el = await page.$(selector);
    if (!el) return null;
    const {
        textIncludes = null,
        timeout = 30_000,
        defaultOptionText = null,
    } = opts;

    const apiPromise = page.waitForResponse(
        r => r.url().includes(apiPath) && r.request().method() === 'POST',
        { timeout }
    ).catch(() => null);

    // Open the dropdown
    await el.evaluate(node => node.querySelector('.Header')?.click());
    await randomSleepDuration(debug, 1, 2);

    // Scroll target into view (React virtualizes long lists; clicks past the
    // rendered window silently fail).
    const scrollResult = await page.evaluate((sel, idx, txt) => {
        const dd = document.querySelector(sel);
        if (!dd) return { ok: false, reason: 'dropdown_not_found' };
        const items = Array.from(dd.querySelectorAll('.OptionList__item'));
        if (!items.length) return { ok: false, reason: 'no_items' };

        let targetItem;
        if (txt) targetItem = items.find(li => (li.textContent || '').includes(txt));
        else targetItem = items[idx];
        if (!targetItem) return { ok: false, reason: 'item_out_of_range', itemsLen: items.length };

        try { targetItem.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch (_) {
            try { targetItem.scrollIntoView(); } catch (_) {}
        }
        return { ok: true, itemsLen: items.length };
    }, selector, optionIndex, textIncludes);

    if (!scrollResult.ok) {
        debug(`  ⚠ dropdown open/scroll failed: ${scrollResult.reason} (items=${scrollResult.itemsLen ?? 0})`);
    } else {
        // Allow React to hydrate the newly-visible label
        await randomSleepDuration(debug, 1, 1);
    }

    // Click/toggle with escalating strategies.  Duke's dropdown is a React-16
    // MultiSelect with checkboxes: the event handlers live on the DOM node
    // under the key `__reactEventHandlers$<id>` (NOT as `onClick` via fiber
    // pendingProps — that shape is React 17+).
    //
    //   - <label class="Option">  exposes  onMouseDown, onKeyDown, onMouseOver…
    //   - <input type="checkbox"> exposes  onChange
    //
    // The reliable sequence is:
    //   1. Invoke onMouseDown on the label with a synthetic SyntheticEvent
    //      (Duke's dropdown uses mousedown, not click, to toggle selection).
    //   2. If that fails, flip `checkbox.checked` and fire onChange.
    //   3. If this is a MultiSelect and there's a Default already checked,
    //      toggle the Default off so only our target remains selected
    //      (otherwise the API returns merged invoices for multiple BPs).
    //   4. Fall back to native click / dispatchEvent as last resort.
    const clicked = await page.evaluate((sel, idx, txt, defaultText) => {
        const getReactHandlers = (node) => {
            if (!node) return null;
            const key = Object.keys(node).find(k => k.startsWith('__reactEventHandlers$'));
            return key ? node[key] : null;
        };
        const fireMouseDown = (label) => {
            const handlers = getReactHandlers(label);
            if (handlers && typeof handlers.onMouseDown === 'function') {
                try {
                    const rect = label.getBoundingClientRect();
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
                        nativeEvent: { button: 0 },
                    });
                    return true;
                } catch (_) { return false; }
            }
            return false;
        };
        const fireChange = (checkbox) => {
            const handlers = getReactHandlers(checkbox);
            if (handlers && typeof handlers.onChange === 'function') {
                try {
                    const nativeDesc = Object.getOwnPropertyDescriptor(
                        window.HTMLInputElement.prototype, 'checked'
                    );
                    // Flip checked using the native setter so React registers the change
                    nativeDesc?.set?.call(checkbox, !checkbox.checked);
                    handlers.onChange({
                        type: 'change',
                        target: checkbox,
                        currentTarget: checkbox,
                        bubbles: true,
                        cancelable: true,
                        preventDefault() {},
                        stopPropagation() {},
                        persist() {},
                        nativeEvent: {},
                    });
                    return true;
                } catch (_) { return false; }
            }
            return false;
        };

        const dd = document.querySelector(sel);
        if (!dd) return { ok: false, stage: 'dropdown_gone' };
        const items = Array.from(dd.querySelectorAll('.OptionList__item'));
        let targetItem = txt
            ? items.find(li => (li.textContent || '').includes(txt))
            : items[idx];
        if (!targetItem) return { ok: false, stage: 'item_lost_after_scroll' };

        const label = targetItem.querySelector('label.Option') || targetItem;
        const checkbox = targetItem.querySelector('input[type="checkbox"]');
        const wasChecked = !!(checkbox && checkbox.checked);

        // Strategy A: React-16 onMouseDown on the label
        let stage = null;
        if (fireMouseDown(label)) stage = 'react16_mousedown';

        // Strategy B: React-16 onChange on the checkbox
        if (!stage && checkbox && fireChange(checkbox)) stage = 'react16_onchange';

        // Strategy C: legacy fiber onClick (React 17+)
        if (!stage) {
            const fiberKey = Object.keys(label).find(k =>
                k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance')
            );
            if (fiberKey) {
                const fiber = label[fiberKey];
                const onClick = fiber?.return?.pendingProps?.onClick
                            || fiber?.return?.memoizedProps?.onClick;
                if (typeof onClick === 'function') {
                    try {
                        onClick({
                            target: label, currentTarget: label,
                            preventDefault() {}, stopPropagation() {},
                        });
                        stage = 'fiber_onclick';
                    } catch (_) { /* fall through */ }
                }
            }
        }

        // Strategy D: native click on label
        if (!stage) {
            try { label.click(); stage = 'native_click'; } catch (_) { /* fall through */ }
        }

        // Strategy E: synthetic MouseEvent
        if (!stage) {
            try {
                label.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
                stage = 'dispatch_event';
            } catch (e) {
                return { ok: false, stage: 'all_click_strategies_failed', error: String(e) };
            }
        }

        // MultiSelect cleanup: if the Default BP is still checked and it's not
        // the one we want, uncheck it so the API returns only our target's
        // invoices. Duke's dropdown keeps multiple BPs selectable.
        let defaultToggled = false;
        if (defaultText && !(targetItem.textContent || '').includes(defaultText)) {
            const defaultItem = items.find(li => (li.textContent || '').includes(defaultText));
            if (defaultItem) {
                const defLabel = defaultItem.querySelector('label.Option') || defaultItem;
                const defCheckbox = defaultItem.querySelector('input[type="checkbox"]');
                if (defCheckbox && defCheckbox.checked) {
                    if (fireMouseDown(defLabel) || fireChange(defCheckbox)) {
                        defaultToggled = true;
                    }
                }
            }
        }

        return { ok: true, stage, wasChecked, defaultToggled };
    }, selector, optionIndex, textIncludes, defaultOptionText);

    if (!clicked.ok) {
        debug(`  ⚠ dropdown click failed: ${clicked.stage} ${clicked.error || ''}`);
    } else {
        debug(`  ✓ clicked dropdown option via ${clicked.stage}` +
              (clicked.wasChecked ? ' (was already checked)' : '') +
              (clicked.defaultToggled ? ' (default BP toggled off)' : ''));
    }

    // Close the dropdown to commit the selection.  In Duke's MultiSelect the
    // API only fires after blur/close, not on the individual toggle.
    try {
        await el.evaluate(node => {
            const header = node.querySelector('.Header');
            if (header) {
                const key = Object.keys(header).find(k => k.startsWith('__reactEventHandlers$'));
                const handlers = key ? header[key] : null;
                if (handlers && typeof handlers.onMouseDown === 'function') {
                    try {
                        handlers.onMouseDown({
                            type: 'mousedown',
                            target: header, currentTarget: header,
                            bubbles: true, cancelable: true, button: 0, buttons: 1,
                            preventDefault() {}, stopPropagation() {}, persist() {},
                            nativeEvent: { button: 0 },
                        });
                        return;
                    } catch (_) {}
                }
                try { header.click(); } catch (_) {}
            } else {
                // Click outside to blur the dropdown
                try {
                    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
                    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                } catch (_) {}
            }
        });
    } catch (_) { /* best-effort close */ }

    const apiResponse = await apiPromise;
    if (!apiResponse) {
        debug(`  ⚠ no API response after dropdown click (timeout ${timeout}ms)`);
    }
    return apiResponse;
}

async function selectDropdownOptionByTextAndWaitForApi(page, selector, text, apiPath) {
    // Thin wrapper — defer to the main implementation so both entry points use
    // the same React-16-aware click logic (and close-to-commit sequence).
    return selectDropdownOptionAndWaitForApi(page, selector, 0, apiPath, {
        textIncludes: text,
        timeout: 60_000,
    });
}

// ─── Rows-per-page ────────────────────────────────────────────────────────────

/**
 * Switch the billing-history table to `count` rows per page. Returns the
 * /getinvoicehistory POST response that the change triggers, or null if no
 * change was needed / the control was absent / no API fired.
 *
 * We MUST return this response. The default pagination is 10; several logins
 * (e.g. camping@sw.younglife.org, 10 accounts under a single portfolio) have
 * all their target bills sitting in rows 11–25, so the response captured by
 * navigateToBillingHistory() doesn't contain them — but the response fired by
 * this page-size change does. Previously we discarded it and then fell
 * through to blind portfolio iteration, which times out on the already-
 * selected portfolio and wedges the dropdown for the next click.
 */
async function setRowsPerPage(page, count) {
    const trigger = await page.$(dashboardSelectors.rowsPerPageButton);
    if (!trigger) {
        debug('Rows-per-page control not found, skipping');
        return null;
    }
    const current = await page.evaluate((sel) => {
        return document.querySelector(sel)?.textContent?.trim();
    }, dashboardSelectors.rowsPerPageButton);
    if (current === String(count)) {
        debug(`Rows per page already set to ${count}`);
        return null;
    }
    await trigger.evaluate(el => el.click());
    await randomSleepDuration(debug, 1, 2);

    // Register the listener BEFORE we click the size option so we don't race
    // the React SPA's POST to /getinvoicehistory.
    const apiPromise = page.waitForResponse(
        r => r.url().includes(dashboardSelectors.billsHistoryApiPath) && r.request().method() === 'POST',
        { timeout: 30_000 }
    ).catch(() => null);

    const selected = await page.evaluate((targetCount) => {
        const allLis = Array.from(document.querySelectorAll('li'));
        const target = allLis.find(li =>
            li.textContent?.trim() === String(targetCount) &&
            li.closest('[class*="jss"]') !== null
        );
        if (target) { target.click(); return true; }
        return false;
    }, count);

    if (!selected) {
        debug(`Could not find "${count}" in rows-per-page dropdown`);
        await trigger.evaluate(el => el.click()).catch(() => {});
        return null;
    }

    debug(`Set rows per page to ${count}`);
    const apiResponse = await apiPromise;
    if (!apiResponse) {
        debug(`  (rows-per-page change fired no API response within timeout)`);
    }
    await randomSleepDuration(debug, 2, 3);
    return apiResponse;
}

// ─── Exports for testing ──────────────────────────────────────────────────────

module.exports = {
    parseLocatingInstructions,
    findBpIndex,
    findDefaultBpIndex,
    isBpOptionDefault,
    describeTarget,
};

// ─── Entry point ──────────────────────────────────────────────────────────────
if (require.main === module) {
    main();
}
