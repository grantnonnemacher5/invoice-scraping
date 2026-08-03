require("dotenv").config()
const debug = require('debug')('ep-scraper:symmetry');
const browserHelperClass = require("../../helpers/browserHelper");
const {deleteFilesWithoutPrefix} = require("../../helpers/scraperHelpers")
const path = require('path');
const fs = require('fs').promises;
const db = require("../../data/dw-config")
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
    deleteFileIfExists,
    getAccounts,
    waitForFileToStabilize,
    renameFile
} = require("../../helpers/scraperHelpers");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const { random } = require("lodash");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __requireStealth: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    headless: false
}

let loginDetails = {
    loginUrl: 'https://portal.symmetryenergy.com/login/',
    usernameSelector: "#username",
    passwordSelector: "#password",
    cookiesAcceptSelector: "#tracking-consent-dialog-accept",
    loginButtonSelector: '#Login',
    loginSuccessSelector: '.profile-menuTrigger',
    badCredentialsSelector: ".loginError",
    invalidFormDataEntered: ".loginError",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',

};

const dashboardSelectors = {
    selectAccountPage: 'https://myaccount.columbiagasohio.com/dashboard/choose',
    customerSelector: 'select[name="Account"]',
    billingGroupSelector: 'select[name="Billing Group"]',
    invoicePage: 'https://portal.symmetryenergy.com/s/view-invoices',
    invoiceLinkSelector: 'a[href*="FileDownload"]',
    invoiceDateSelector: 'td[data-label="INVOICE DATE"][data-cell-value]'
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// =========================================================================
// TEMPORARY VERBOSE DIAGNOSTIC LOGGING
// Flip VERBOSE to false (or delete this block) when the scraper is trusted.
// Screenshots and HTML dumps go under pdfs/SymmetryEnergySolutions/_debug/.
// =========================================================================
const VERBOSE = false;
const DEBUG_DIR_NAME = '_debug';

function vlog(tag, obj) {
  if (!VERBOSE) return;
  try {
    if (obj === undefined) {
      debug(`[VERBOSE] ${tag}`);
    } else if (typeof obj === 'string') {
      debug(`[VERBOSE] ${tag}: ${obj}`);
    } else {
      debug(`[VERBOSE] ${tag}: ${JSON.stringify(obj, null, 2)}`);
    }
  } catch (e) {
    debug(`[VERBOSE] ${tag}: <unstringifiable>`, obj);
  }
}

function vlogSeparator(title) {
  if (!VERBOSE) return;
  debug(`\n[VERBOSE] ──────────────── ${title} ────────────────`);
}

async function ensureDebugDir() {
  // IMPORTANT: keep debug artifacts OUTSIDE downloadPath. If they live inside it,
  //   (1) deleteFilesWithoutPrefix tries to unlink the directory itself (EPERM), and
  //   (2) download-stability helpers see stale PDFs left over between accounts,
  //       which is exactly how we ended up with wrong-content files last run.
  const base = browserHelper.__downloadPath || '.';
  const parent = path.dirname(base);
  const leaf = path.basename(base);
  const p = path.join(parent, `${leaf}-debug`);
  try { await fs.mkdir(p, { recursive: true }); } catch (_) {}
  return p;
}

// -------------------------------------------------------------------------
// Robust download helpers (local; do not modify the shared scraperHelpers).
// -------------------------------------------------------------------------

// Snapshot the current contents of a directory so we can later pick out
// files that were added by the click we're about to perform.
async function snapshotDir(dir) {
  try {
    const entries = await fs.readdir(dir);
    return new Set(entries);
  } catch (_) {
    return new Set();
  }
}

// Waits for a file that (a) did NOT exist in priorFiles, (b) matches regex,
// (c) is not a partial download (.crdownload/.part/.tmp), and (d) has had a
// stable size for `stableMs`. Returns that filename. Throws on timeout.
//
// This is the fix for the "picked up the PREVIOUS account's PDF" bug: the
// shared waitForFileToStabilize matched any *.pdf, so leftover files from
// prior billing groups were returned as if they were the fresh download.
async function waitForNewStableFile(dir, priorFiles, regex, opts = {}) {
  const { timeoutMs = 3 * 60 * 1000, stableMs = 3000, pollMs = 500, minBytes = 1 } = opts;
  const deadline = Date.now() + timeoutMs;
  const sizes = new Map(); // filename -> { size, since }

  while (Date.now() < deadline) {
    let entries = [];
    try { entries = await fs.readdir(dir); } catch (_) { entries = []; }

    const candidates = entries.filter(f =>
      !priorFiles.has(f) &&
      regex.test(f) &&
      !/\.(crdownload|part|tmp)$/i.test(f)
    );

    for (const f of candidates) {
      let st;
      try { st = await fs.stat(path.join(dir, f)); } catch (_) { continue; }
      if (!st.isFile()) continue;
      const prev = sizes.get(f);
      const now = Date.now();
      if (!prev || prev.size !== st.size) {
        sizes.set(f, { size: st.size, since: now });
      } else if (now - prev.since >= stableMs && st.size >= minBytes) {
        return f;
      }
    }

    // Also watch for partial downloads so we can log them.
    const partials = entries.filter(f => /\.(crdownload|part|tmp)$/i.test(f) && !priorFiles.has(f));
    if (VERBOSE && partials.length > 0) {
      debug(`[VERBOSE] waiting for download... partials=${JSON.stringify(partials)}`);
    }

    await new Promise(r => setTimeout(r, pollMs));
  }

  throw new Error(`waitForNewStableFile timed out after ${opts.timeoutMs || 3 * 60 * 1000}ms in ${dir}`);
}

// Actively polls for the invoice table to be ready using page.$$ (which sees
// elements the main-frame document.querySelectorAll misses — e.g. Lightning
// shadow-DOM content). Resolves when links exist, or when the page shows an
// explicit empty state, or when the deadline passes.
async function waitForInvoiceTableReady(page, linkSel, maxMs) {
  const deadline = Date.now() + maxMs;
  // For billing groups that genuinely have no invoices, Symmetry's Lightning
  // datatable renders the column headers + the "Export to Excel" footer with
  // zero data rows AND no "No invoices found" message anywhere. The original
  // /no\s+(invoices?|records|results|data)/ regex never matched and we burned
  // the full 45s timeout on every empty BG (jarada has several). Recognize
  // that empty render as: table chrome rendered (Export to Excel) + no links.
  // Require two consecutive confirmations so a slow data fetch doesn't get
  // misclassified as empty mid-flight.
  let emptyHits = 0;
  while (Date.now() < deadline) {
    try {
      const links = await page.$$(linkSel);
      if (links.length > 0) return { ready: true, reason: `found ${links.length} links` };
    } catch (_) {}
    try {
      const state = await page.evaluate(() => {
        const t = (document.body && document.body.innerText) || '';
        return {
          explicitEmpty: /no\s+(invoices?|records|results|data)/i.test(t),
          tableFooterRendered: t.includes('Export to Excel')
        };
      });
      if (state.explicitEmpty) return { ready: true, reason: 'empty-state text detected' };
      if (state.tableFooterRendered) {
        emptyHits++;
        if (emptyHits >= 2) return { ready: true, reason: 'empty datatable (footer rendered, zero rows)' };
      } else {
        emptyHits = 0;
      }
    } catch (_) {}
    await new Promise(r => setTimeout(r, 500));
  }
  return { ready: false, reason: 'timeout' };
}

function safeTimestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function safeSlug(s) {
  return String(s || 'x').replace(/[^\w.-]+/g, '_').slice(0, 60);
}

async function saveDebugScreenshot(page, label) {
  if (!VERBOSE) return;
  try {
    const dir = await ensureDebugDir();
    const file = path.join(dir, `${safeTimestamp()}__${safeSlug(label)}.png`);
    await page.screenshot({ path: file, fullPage: true });
    debug(`[VERBOSE] screenshot -> ${file}`);
  } catch (e) {
    debug(`[VERBOSE] screenshot FAILED (${label}): ${e && e.message ? e.message : e}`);
  }
}

async function saveDebugText(label, content) {
  if (!VERBOSE) return;
  try {
    const dir = await ensureDebugDir();
    const file = path.join(dir, `${safeTimestamp()}__${safeSlug(label)}.txt`);
    await fs.writeFile(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
    debug(`[VERBOSE] text dump -> ${file}`);
  } catch (e) {
    debug(`[VERBOSE] text dump FAILED (${label}): ${e && e.message ? e.message : e}`);
  }
}

// Dumps every invoice date cell + link on the page along with its enclosing <tr>
// HTML snippet, so mis-pairing is easy to spot by eye.
//
// IMPORTANT: Uses page.$$ instead of document.querySelectorAll-inside-evaluate
// because Salesforce Lightning wraps the invoice table in shadow roots. Plain
// document.querySelectorAll in the main world can't see those cells (returns 0),
// while page.$$ piercing through selector engines does. Last run this function
// misleadingly reported dates=0 links=0 while $$eval found 38 of each.
async function dumpInvoiceTable(page, dateSel, linkSel) {
  if (!VERBOSE) return null;
  try {
    const url = page.url();
    const dateHandles = await page.$$(dateSel);
    const linkHandles = await page.$$(linkSel);

    const dateRows = await Promise.all(dateHandles.map((h, i) =>
      h.evaluate((el, i) => {
        const clip = (s, n = 400) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);
        let cur = el;
        while (cur && cur.tagName !== 'TR' && cur !== document.body) cur = cur.parentElement;
        const row = cur && cur.tagName === 'TR' ? cur : null;
        return {
          i,
          rawDate: (el.getAttribute('data-cell-value') || '').trim(),
          display: clip(el.textContent),
          rowOuter: clip(row ? row.outerHTML : '<no tr ancestor>', 800)
        };
      }, i)
    ));

    const linkRows = await Promise.all(linkHandles.map((h, i) =>
      h.evaluate((el, i) => {
        const clip = (s, n = 400) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);
        let cur = el;
        while (cur && cur.tagName !== 'TR' && cur !== document.body) cur = cur.parentElement;
        const row = cur && cur.tagName === 'TR' ? cur : null;
        return {
          i,
          href: el.getAttribute('href') || '',
          text: clip(el.textContent),
          rowOuter: clip(row ? row.outerHTML : '<no tr ancestor>', 800)
        };
      }, i)
    ));

    const snapshot = {
      url,
      dateCount: dateHandles.length,
      linkCount: linkHandles.length,
      dateRows,
      linkRows
    };

    debug(`[VERBOSE] Invoice table snapshot: url=${snapshot.url} dates=${snapshot.dateCount} links=${snapshot.linkCount}`);
    snapshot.dateRows.forEach(r => debug(`[VERBOSE]   date[${r.i}] raw=${r.rawDate} display="${r.display}"`));
    snapshot.linkRows.forEach(r => debug(`[VERBOSE]   link[${r.i}] href=${r.href} text="${r.text}"`));
    await saveDebugText('invoice-table-snapshot', snapshot);
    return snapshot;
  } catch (e) {
    debug(`[VERBOSE] dumpInvoiceTable FAILED: ${e && e.message ? e.message : e}`);
    return null;
  }
}

// Sanity check that the date cell at index N and the link at index N
// actually share an enclosing <tr>. Same shadow-DOM consideration as above:
// count via page.$$, then compare rowOuter HTML from handle.evaluate. We
// can't use strict === across two evaluate calls, so we compare serialized
// outer HTML snippets instead.
async function verifyDateLinkPairing(page, index, dateSel, linkSel) {
  if (!VERBOSE) return null;
  try {
    const dateHandles = await page.$$(dateSel);
    const linkHandles = await page.$$(linkSel);
    if (index >= dateHandles.length || index >= linkHandles.length) {
      return {
        ok: false,
        reason: 'out of range',
        index,
        dateCount: dateHandles.length,
        linkCount: linkHandles.length
      };
    }
    const readRow = (el) => {
      const clip = (s, n = 400) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);
      let cur = el;
      while (cur && cur.tagName !== 'TR' && cur !== document.body) cur = cur.parentElement;
      const row = cur && cur.tagName === 'TR' ? cur : null;
      return row ? clip(row.outerHTML, 800) : null;
    };
    const dateRowSnippet = await dateHandles[index].evaluate(readRow);
    const linkRowSnippet = await linkHandles[index].evaluate(readRow);
    const sameRow = !!(dateRowSnippet && linkRowSnippet && dateRowSnippet === linkRowSnippet);
    return {
      ok: sameRow,
      dateHasRow: !!dateRowSnippet,
      linkHasRow: !!linkRowSnippet,
      sameRow,
      dateRowSnippet: dateRowSnippet || '',
      linkRowSnippet: linkRowSnippet || ''
    };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts} = await getAccounts(763, {dateThreshold: 30});
    for (let account of uniqueAccounts) { // todo - filter out ldcaviator accounts
        const baseError = {
            utility_company_scraper_id: 31, // no saved scraper
            online_access_username: account.online_access_username,
        }
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            // Under native Chrome, /servlet/servlet.FileDownload returns
            // Content-Type: application/pdf with Content-Disposition: inline,
            // so Chrome opens the bill in its built-in PDF viewer instead of
            // firing a download. Rewrite the disposition on the wire so the
            // PDF lands in __downloadPath like it did under packaged chromium.
            await browserHelper.forceDownloadResponses({
                urlPatterns: ['*servlet.FileDownload*'],
                mimeTypes: ['application/pdf']
            });
            debug(`[${loginDetails.online_access_username}] forceDownloadResponses armed on main page`);
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        debug("Doing long sleep...");
        await randomSleepDuration(debug, 50, 60);
    }

    await browserHelper.closeBrowser();
    process.exit();
}



async function scrapeGlobalAccount(page, account) {

    // open select accounts page:
    await page.goto(dashboardSelectors.invoicePage, {waitUntil: 'networkidle0'});
    debug("I'm on the invoice page")
    await randomSleepDuration(debug);

    // for each customer option
    // for each billing group
    const customerOptions = await page.$$eval(`${dashboardSelectors.customerSelector} option`, options =>
      options.map(option => ({
        value: option.value,
        text: option.textContent.trim()
      }))
    );

    // Log customer options for debugging
    console.log('Customer Options:', customerOptions.map(opt => opt.text));


    const activeLocatingInstructions = await db("utility_accounts as ua")
      .where({utility_company_id: 763, status: "Active"})
      .whereIn('acct_num', account.acct_nums)
      .pluck("locating_instructions")

      console.log(activeLocatingInstructions)

    const customerOptionsToScrape = customerOptions.filter(opt =>
      activeLocatingInstructions.some(instruction =>
        instruction.replace(/[^\w]/ig, "").toLowerCase().includes(opt.text.replace(/[^\w]/ig, "").toLowerCase())
      )
    )

    console.log("About to scrape for these customers:", customerOptionsToScrape)

    for (const customerOption of customerOptionsToScrape) {
      debug(`Selecting customer option: ${customerOption.text} (value: ${customerOption.value})`);
      // Select the customer option by its value
      await page.select(dashboardSelectors.customerSelector, customerOption.value);
      await randomSleepDuration(debug);

      // Get options for billing group selector after selecting a customer.
      // (The original filter compared .value on a string, which was a no-op — now correctly filtering.)
      const billingGroupOptions = await page.$$eval(`${dashboardSelectors.billingGroupSelector} option`, options =>
        options
          .map(option => option.value)
          .filter(v => v && v !== "All")
      );

      billingGroupOptions.forEach((option, i) => {
        console.log(`${i}: ${option}`)
      })

      for (const billingGroupOptionValue of billingGroupOptions) {
        try {
          vlogSeparator(`customer=${customerOption.text} billingGroup=${billingGroupOptionValue}`);
          // Select the billing group option by its value
          await page.select(dashboardSelectors.billingGroupSelector, billingGroupOptionValue);
          await randomSleepDuration(debug);

          // Dump what the Billing Group dropdown now reads after the select.
          if (VERBOSE) {
            const bgState = await page.evaluate(sel => {
              const s = document.querySelector(sel);
              if (!s) return { error: 'no select element' };
              const opt = s.options[s.selectedIndex];
              return {
                selectedValue: s.value,
                selectedIndex: s.selectedIndex,
                selectedText: opt ? opt.textContent.trim() : null,
                allOptions: Array.from(s.options).map(o => ({ value: o.value, text: o.textContent.trim() }))
              };
            }, dashboardSelectors.billingGroupSelector);
            vlog('billing-group-after-select', bgState);
          }

          await scrapeAccountWithRetry(page, {
            name: customerOption.value,
            customerText: customerOption.text,
            acct_nums: account.acct_nums,
            billingGroupOptionValue
          });
        } catch (err) {
          // Contain failures to a single billing group so the rest of the run still proceeds.
          debug(`Error scraping billing group ${billingGroupOptionValue} for customer ${customerOption.text}:`, err && err.message ? err.message : err);
        }
      }
    }
}

// Wrapper: one retry per bill download (per user preference).
async function scrapeAccountWithRetry(page, account) {
  const MAX_ATTEMPTS = 2;
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await scrapeAccount(page, account);
      return;
    } catch (err) {
      lastErr = err;
      debug(`Attempt ${attempt}/${MAX_ATTEMPTS} failed for billing group ${account.billingGroupOptionValue}:`, err && err.message ? err.message : err);
      if (attempt < MAX_ATTEMPTS) {
        // Reload the invoice page to recover a clean state before retrying.
        try {
          await page.goto(dashboardSelectors.invoicePage, {waitUntil: 'networkidle0'});
          await randomSleepDuration(debug, 3, 6);
          await page.select(dashboardSelectors.customerSelector, account.name);
          await randomSleepDuration(debug, 2, 4);
          await page.select(dashboardSelectors.billingGroupSelector, account.billingGroupOptionValue);
          await randomSleepDuration(debug, 2, 4);
        } catch (navErr) {
          debug("Recovery navigation failed:", navErr && navErr.message ? navErr.message : navErr);
        }
      }
    }
  }
  throw lastErr;
}

async function scrapeAccount(page, account) {
    const downloadPath = browserHelper.__downloadPath;
    // Clean up any non-vendor files first so our regex can uniquely identify the new download.
    await deleteFilesWithoutPrefix(downloadPath, vendor)
    debug(`[Downloading latest bill....`);

    // Actively wait for the invoice table to finish rendering.
    //
    // NOTE: earlier versions used page.waitForFunction with document.querySelectorAll,
    // which timed out on EVERY run because the Lightning invoice table is inside a
    // shadow root that document.querySelectorAll can't pierce. We now poll with
    // page.$$ instead, which DOES see the shadow-DOM rows (same as $$eval).
    const TABLE_WAIT_MS = 45 * 1000;
    const tableWait = await waitForInvoiceTableReady(
      page, dashboardSelectors.invoiceLinkSelector, TABLE_WAIT_MS
    );
    if (!tableWait.ready) {
      debug(`Timed out (${TABLE_WAIT_MS}ms) waiting for invoice table to settle: ${tableWait.reason}`);
    } else {
      debug(`Invoice table ready: ${tableWait.reason}`);
    }
    // Small settle pause so all rows are attached before we enumerate.
    await randomSleepDuration(debug, 3, 6);

    // === VERBOSE: dump the full invoice table state + take a screenshot ===
    await saveDebugScreenshot(page, `before-enumerate_${account.customerText || account.name}_${account.billingGroupOptionValue}`);
    await dumpInvoiceTable(page, dashboardSelectors.invoiceDateSelector, dashboardSelectors.invoiceLinkSelector);

    // Enumerate invoice rows using the PROVEN selectors (these are known to work at
    // document level even inside Lightning components). Grab all date cells in DOM order,
    // and all download links in DOM order — they're paired by index.
    const dateCellValues = await page.$$eval(
      dashboardSelectors.invoiceDateSelector,
      cells => cells.map(c => ({
        rawDate: (c.getAttribute('data-cell-value') || '').trim(),
        display: (c.textContent || '').trim()
      }))
    );
    const linkHandles = await page.$$(dashboardSelectors.invoiceLinkSelector);

    debug(`Invoice scan: ${dateCellValues.length} date cell(s), ${linkHandles.length} download link(s). URL=${page.url()}`);
    vlog('date-cells-in-order', dateCellValues);

    // Dump every link handle's href so mis-pairing with a stray link is easy to spot.
    if (VERBOSE) {
      try {
        const linkHrefs = await Promise.all(linkHandles.map(async (h, i) => {
          const href = await h.evaluate(a => a.getAttribute('href'));
          const text = await h.evaluate(a => (a.textContent || '').trim());
          return { i, href, text };
        }));
        vlog('link-handle-hrefs', linkHrefs);
      } catch (e) {
        debug(`[VERBOSE] link-handle dump FAILED: ${e && e.message ? e.message : e}`);
      }
    }

    if (dateCellValues.length === 0 || linkHandles.length === 0) {
      debug("No invoices available");
      return;
    }

    // Pair by index. If counts differ, zip up to the shorter list and log the mismatch.
    if (dateCellValues.length !== linkHandles.length) {
      debug(`NOTE: date cell count (${dateCellValues.length}) != link count (${linkHandles.length}); zipping by index up to the shorter list.`);
    }
    const pairCount = Math.min(dateCellValues.length, linkHandles.length);
    const pairs = [];
    for (let i = 0; i < pairCount; i++) {
      const { rawDate, display } = dateCellValues[i];
      if (!rawDate && !display) continue;
      pairs.push({ rawDate: rawDate || display, link: linkHandles[i], idx: i });
    }
    if (pairs.length === 0) {
      debug("Rows detected but no usable invoice dates found");
      return;
    }

    // Sort descending. ISO yyyy-mm-dd strings sort correctly lexicographically, but we
    // also have a Date-based fallback for any non-ISO formats.
    pairs.sort((a, b) => {
      const isoA = /^\d{4}-\d{2}-\d{2}/.test(a.rawDate);
      const isoB = /^\d{4}-\d{2}-\d{2}/.test(b.rawDate);
      if (isoA && isoB) return b.rawDate.localeCompare(a.rawDate);
      const ta = new Date(a.rawDate).getTime();
      const tb = new Date(b.rawDate).getTime();
      if (isNaN(ta) && isNaN(tb)) return 0;
      if (isNaN(ta)) return 1;
      if (isNaN(tb)) return -1;
      return tb - ta;
    });

    const latestRow = pairs[0];
    debug(`Candidate invoice dates (desc): ${pairs.map(p => p.rawDate).join(', ')}`);
    debug(`Selected most recent invoice (idx=${latestRow.idx}): ${latestRow.rawDate}`);

    // Prove the date at idx N and the link at idx N actually share the same <tr>.
    // If this ever logs { ok: false, ... }, the zip-by-index scheme is unsafe for this page.
    const pairing = await verifyDateLinkPairing(
      page, latestRow.idx,
      dashboardSelectors.invoiceDateSelector,
      dashboardSelectors.invoiceLinkSelector
    );
    vlog('pair-verification', pairing);
    if (pairing && pairing.ok === false) {
      debug(`[VERBOSE] WARNING: date[${latestRow.idx}] and link[${latestRow.idx}] do NOT share a <tr>. Download may target the wrong invoice.`);
    }

    const invoiceLinkElement = latestRow.link;
    if (!invoiceLinkElement) {
      debug("Couldn't locate download link on the latest invoice row");
      return;
    }
    debug("Found invoice link on the latest row.");

    // Capture server-provided filename from Content-Disposition as a fallback hint.
    let invoiceFileNameFromServer = null;
    const responseListener = (response) => {
      try {
        const contentDisposition = response.headers()['content-disposition'];
        if (contentDisposition && /attachment/i.test(contentDisposition)) {
          const filenameMatch = contentDisposition.match(/filename\*?=(?:UTF-8'')?"?([^";\r\n]+)"?/i);
          if (filenameMatch && filenameMatch[1]) {
            invoiceFileNameFromServer = filenameMatch[1].trim();
            debug(`Detected file download with name: ${invoiceFileNameFromServer}`);
          }
        }
      } catch (e) {
        // Listener should never throw - ignore
      }
    };
    page.on('response', responseListener);

    try {
      // Determine account number from the Billing Group selector text.
      const accountInfo = await page.evaluate(() => {
        const selectElement = document.querySelector('select[name="Billing Group"]');
        if (!selectElement) {
          return { error: 'Select element with name="Billing Group" not found' };
        }
        const selectedOption = selectElement.options[selectElement.selectedIndex];
        if (!selectedOption) {
          return { error: 'No option selected in Billing Group' };
        }
        const selectedText = selectedOption.textContent.trim();
        const match = selectedText.match(/-\s*(\d+)$/);
        return {
          selectedText,
          selectedValue: selectedOption.value,
          matchedAcctNum: match ? match[1] : null
        };
      });

      vlog('accountNumber-extraction', accountInfo);
      if (accountInfo && accountInfo.error) {
        throw new Error(accountInfo.error);
      }
      const accountNumber = accountInfo ? accountInfo.matchedAcctNum : null;
      debug("accountNumber", accountNumber)

      if (!accountNumber) {
        debug("Could not determine account number from Billing Group text - skipping this billing group.");
        return;
      }

      // Look up but don't enforce (preserving existing behavior).
      await db("utility_accounts as ua")
        .where({utility_company_id: 763})
        .where("locating_instructions", "LIKE", `%${accountNumber}%`)
        .first();

      // Use the date from the most-recent row we already identified above.
      const invoiceDate = latestRow.rawDate.replace(/-/g, "");
      debug("invoiceDate", invoiceDate)

      if (!invoiceDate) {
        debug("No invoice date found - skipping this billing group.");
        return;
      }

      const targetBillFileName = `${vendor}_${accountNumber}_${invoiceDate}.pdf`;
      const targetAbsolutePath = path.join(downloadPath, targetBillFileName);

      // Single consolidated view of every input that feeds the filename.
      vlog('target-filename', {
        vendor,
        accountNumber,
        invoiceDate,
        rawDateFromRow: latestRow.rawDate,
        latestRowIdx: latestRow.idx,
        customerText: account.customerText,
        customerValue: account.name,
        billingGroupOptionValue: account.billingGroupOptionValue,
        targetBillFileName,
        targetAbsolutePath
      });

      // If we already have this bill on disk (e.g. from a prior run), skip re-downloading.
      try {
        await fs.access(targetAbsolutePath);
        debug(`[${account.name}]: ${targetBillFileName} already exists - skipping download.`);
        await buildAccountFilesFromMasterAccount(targetBillFileName);
        return;
      } catch (_noFile) { /* not present - proceed */ }

      debug(`[${account.name}]: ${targetBillFileName} Download starting...`);
      debug("Clicking Download Link");

      // === CRITICAL: snapshot downloadPath BEFORE clicking. ===
      // Last run's bug: the shared waitForFileToStabilize matched any *.pdf,
      // so the PREVIOUS billing group's finalized copy (left in the dir on
      // purpose as the run's output) was returned as the "new" download.
      // We then renamed that OLD file to the current target name and fanned
      // it out — producing 8 identical-byte copies with wrong content.
      //
      // Fix: diff the directory. We only ever accept a file that WASN'T there
      // before the click.
      const filesBeforeClick = await snapshotDir(downloadPath);

      // Capture the href of the row we INTEND to click. We'll use this to
      // re-resolve a fresh handle right before clicking — Lightning frequently
      // does a second render pass between enumeration and click that detaches
      // the originally-captured nodes. The stale handle still exists on the
      // CDP side, so .click() doesn't throw, but it dispatches into a detached
      // node and silently does nothing — producing the "first attempt times
      // out, retry succeeds instantly" pattern we saw on every account.
      let targetHref = null;
      try {
        targetHref = await invoiceLinkElement.evaluate(a => a.getAttribute('href'));
      } catch (e) {
        debug(`[VERBOSE] capture-target-href FAILED: ${e && e.message ? e.message : e}`);
      }

      if (VERBOSE) {
        vlog('files-before-click', Array.from(filesBeforeClick));
        vlog('about-to-click-href', { idx: latestRow.idx, href: targetHref });
      }

      // Click strategy: create a FRESH, DETACHED anchor in document.body with
      // the absolute href and click it. Rationale: the original anchor lives
      // inside a Lightning component whose shadow-DOM listeners intercept
      // clicks (preventDefault, custom routing, event delegation). Both CDP
      // mouse clicks and handle.evaluate(a => a.click()) go through those
      // listeners and get absorbed on the first pass — which is why every
      // first attempt silently times out and only the post-goto retry works
      // (a full reload re-runs Lightning bootstrap into a different state).
      //
      // A fresh anchor created via document.createElement has ZERO Lightning
      // wiring attached to it, so .click() falls straight through to the
      // native HTMLAnchorElement navigation, and the servlet.FileDownload
      // endpoint responds with Content-Disposition: attachment -> download.
      let clickStrategy = 'unknown';
      let clickResult = null;
      if (targetHref) {
        try {
          clickResult = await page.evaluate((href) => {
            try {
              const absoluteUrl = new URL(href, window.location.href).href;
              const a = document.createElement('a');
              a.href = absoluteUrl;
              a.rel = 'noopener';
              a.style.display = 'none';
              document.body.appendChild(a);
              a.click();
              // Remove on next tick so any in-flight event processing completes.
              setTimeout(() => { try { a.remove(); } catch (_) {} }, 0);
              return { ok: true, url: absoluteUrl };
            } catch (e) {
              return { ok: false, error: String(e && e.message ? e.message : e) };
            }
          }, targetHref);
          clickStrategy = clickResult && clickResult.ok
            ? 'detached-anchor'
            : 'detached-anchor-failed';
        } catch (e) {
          clickStrategy = 'detached-anchor-threw';
          clickResult = { ok: false, error: String(e && e.message ? e.message : e) };
        }
      } else {
        clickStrategy = 'no-targetHref';
      }

      vlog('click-fired', { strategy: clickStrategy, result: clickResult });

      // Fallback: if the detached-anchor click couldn't fire (unlikely), fall
      // back to the original CDP-mouse click on the captured handle. This is
      // the old behavior and exists only as a safety net.
      if (!clickResult || !clickResult.ok) {
        debug(`[VERBOSE] detached-anchor click failed, falling back to handle.click(): ${clickResult && clickResult.error}`);
        await invoiceLinkElement.click();
      }

      // Wait for a file that (a) did NOT exist pre-click, (b) matches /\.pdf$/i,
      // (c) isn't a partial .crdownload/.part/.tmp, and (d) has had a stable size
      // for 3s. This guarantees we're looking at THIS click's download.
      const downloadRegex = /\.pdf$/i;
      const DOWNLOAD_TIMEOUT_MS = 3 * 60 * 1000; // 3 minutes per attempt

      let pdfFile;
      try {
        pdfFile = await waitForNewStableFile(downloadPath, filesBeforeClick, downloadRegex, {
          timeoutMs: DOWNLOAD_TIMEOUT_MS,
          stableMs: 3000,
          pollMs: 1000,
          minBytes: 1024, // reject empty/aborted downloads
        });
      } catch (waitErr) {
        // Last-chance scan in case the file landed just past the deadline.
        const filesNow = await fs.readdir(downloadPath).catch(() => []);
        pdfFile = filesNow.find(f =>
          !filesBeforeClick.has(f) &&
          downloadRegex.test(f) &&
          !/\.(crdownload|part|tmp)$/i.test(f)
        );
        if (!pdfFile) {
          throw new Error(`Download never completed for ${targetBillFileName}: ${waitErr.message}`);
        }
        debug(`Download appeared after timeout - proceeding with: ${pdfFile}`);
      }

      debug(`[${account.name}]: INFO | billFileName=${targetBillFileName} | downloadedFilename=${pdfFile} | serverHint=${invoiceFileNameFromServer}`);

      // Log the downloaded file's size + the delta (files that weren't there pre-click).
      if (VERBOSE) {
        try {
          const filesAfter = await fs.readdir(downloadPath);
          const filesAdded = filesAfter.filter(f => !filesBeforeClick.has(f));
          vlog('files-after-download', { total: filesAfter.length, added: filesAdded });
          if (pdfFile) {
            const stat = await fs.stat(path.join(downloadPath, pdfFile));
            vlog('new-stable-file-result', {
              pdfFile,
              size: stat.size,
              mtime: stat.mtime.toISOString(),
              wasPrePresent: filesBeforeClick.has(pdfFile) // MUST be false after the fix
            });
          } else {
            vlog('new-stable-file-result', { pdfFile });
          }
        } catch (e) {
          debug(`[VERBOSE] post-download stat FAILED: ${e && e.message ? e.message : e}`);
        }
      }

      if (pdfFile === targetBillFileName) {
        debug(`[${account.name}]: file already at target name.`);
      } else if (pdfFile) {
        vlog('rename', { from: pdfFile, to: targetBillFileName, dir: downloadPath });
        // Guard: never call renameFile with undefined.
        await renameFile(downloadPath, pdfFile, targetBillFileName);
      } else {
        throw new Error(`No downloaded PDF found in ${downloadPath} after waiting.`);
      }

      // Final size check on the renamed master file so we can tell if every account
      // ends up with a copy of the same bytes (current smoking gun).
      if (VERBOSE) {
        try {
          const stat = await fs.stat(path.join(downloadPath, targetBillFileName));
          vlog('master-file-final', { targetBillFileName, size: stat.size });
        } catch (e) {
          debug(`[VERBOSE] master file stat FAILED: ${e && e.message ? e.message : e}`);
        }
      }

      await buildAccountFilesFromMasterAccount(targetBillFileName);
      debug(`[${account.name}]: ${targetBillFileName} Download finished.`);
      await randomSleepDuration(debug);
    } finally {
      // Always detach the listener so it doesn't leak across billing groups / accounts.
      page.off('response', responseListener);
    }
}

async function buildAccountFilesFromMasterAccount(fileName) {
  vlogSeparator(`buildAccountFilesFromMasterAccount: ${fileName}`);
  const downloadPath = await ensureFolderExists(vendor);
  const acctNum = fileName.split("_")[1];
  if (!acctNum) {
    debug(`[VERBOSE] buildAccountFilesFromMasterAccount: no acctNum parsed from "${fileName}" - aborting`);
    return;
  }
  console.log("Searching for account:", acctNum);

  // Log the master file's size so every copy-to can be compared against it.
  let masterSize = null;
  try {
    const masterStat = await fs.stat(path.join(downloadPath, fileName));
    masterSize = masterStat.size;
    vlog('build-master-file', { fileName, size: masterSize, path: path.join(downloadPath, fileName) });
  } catch (e) {
    debug(`[VERBOSE] master stat FAILED for ${fileName}: ${e && e.message ? e.message : e}`);
  }

  // Build the query explicitly so we can print the actual SQL being sent.
  const query = db("utility_accounts as ua")
    .where({ utility_company_id: 763 })
    .whereIn("status", ["Active", "Onboarding"])
    .where("locating_instructions", "LIKE", `%${acctNum}%`);

  try {
    const sqlInfo = query.toSQL();
    vlog('build-sql', { sql: sqlInfo.sql, bindings: sqlInfo.bindings });
  } catch (e) {
    debug(`[VERBOSE] toSQL() FAILED: ${e && e.message ? e.message : e}`);
  }

  const accounts = await query;
  vlog('build-matched-accounts', {
    acctNum,
    matchCount: accounts.length,
    accounts: accounts.map(a => ({
      id: a.id,
      acct_num: a.acct_num,
      locating_instructions: a.locating_instructions,
      status: a.status
    }))
  });

  // !!! PRIME SUSPECT !!!
  // This LIKE '%${acctNum}%' is a SUBSTRING match. If acctNum="123" it will match
  // any account whose locating_instructions contain "123" anywhere — including
  // unrelated accounts whose numbers happen to embed the substring. That is
  // exactly the shape of the bug: one master PDF getting fanned out to many
  // unrelated accounts, all ending up as identical 136045-byte copies.
  if (accounts.length > 1) {
    debug(`[VERBOSE] WARNING: LIKE %${acctNum}% matched ${accounts.length} accounts. Potential substring-match fan-out.`);
    const exactMatches = accounts.filter(a =>
      (a.locating_instructions || '').split(/[^0-9]/).includes(acctNum)
    );
    vlog('build-exact-vs-substring', {
      acctNum,
      totalMatched: accounts.length,
      exactWholeTokenMatchCount: exactMatches.length,
      suspectedSubstringOnly: accounts.length - exactMatches.length
    });
  }

  for (const account of accounts) {
    const newFileName = fileName.replace(acctNum, account.acct_num);
    const fromPath = path.join(downloadPath, fileName);
    const toPath = path.join(downloadPath, newFileName);
    console.log("Saving...", newFileName);
    vlog('build-copy', {
      acctInstructions: account.locating_instructions,
      acct_num: account.acct_num,
      from: fromPath,
      to: toPath,
      masterSize
    });
    try {
      await fs.copyFile(fromPath, toPath);
      try {
        const stat = await fs.stat(toPath);
        vlog('build-copy-done', {
          newFileName,
          size: stat.size,
          matchesMaster: masterSize !== null ? stat.size === masterSize : null
        });
      } catch (_) {}
    } catch (e) {
      debug(`[VERBOSE] copyFile FAILED from=${fromPath} to=${toPath}: ${e && e.message ? e.message : e}`);
    }
  }
  // Delete the original file after creating copies for all accounts.
  try {
    await fs.unlink(path.join(downloadPath, fileName));
    console.log(`${fileName} has been deleted after processing.`);
  } catch (e) {
    console.log(`Could not delete ${fileName}:`, e && e.message ? e.message : e);
  }
}

main();
