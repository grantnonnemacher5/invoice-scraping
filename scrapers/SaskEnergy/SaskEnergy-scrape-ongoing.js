require("dotenv").config();
const debug = require('debug')('ep-scraper:saskenergy');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
    sleep,
    deleteFilesWithoutPrefix
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id = 427 (from CSV)
const UTILITY_COMPANY_ID = 427;
const LOGIN_URL = 'https://account.saskenergy.com/portal/';
const DASHBOARD_URL = 'https://account.saskenergy.com/portal/Dashboard.aspx';

// inbox JSON lives 3 levels above the scraper folder, at the project root
const INBOX_JSON_PATH = path.join(__dirname, '../../../inbox-utilities_energyprint_com.json');

// ─── Verified via Chrome inspection on 2026-04-15 ────────────────────────────
//
// Login: account.saskenergy.com/portal/
//   1. Navigate to LOGIN_URL
//   2. Fill #txtLogin (email) and #txtpwd (password)
//   3. Click #btnlogin submit button
//   4. Check if redirected to Dashboard.aspx — if not, 2FA is required (see below)
//
// 2FA (when required on new session):
//   - After submitting credentials, the site presents a 2FA page
//   - Click the "Send Code" button to trigger an email to utilities@energyprint.com
//   - Wait ~90 seconds for INBOX_JSON_PATH to update with the new code email
//   - Read the JSON file, find the SaskEnergy MFA email (newest first), extract
//     the 6-digit code with: /Multi-Factor Authentication Code:\s*(\d{6})/
//   - Enter the code in the input field and submit
//   - Wait for redirect to Dashboard.aspx
//
// Per-account flow (all accounts share one login):
//   1. On Dashboard.aspx, locate #ddlAddress <select> element
//   2. Find the <option> whose value contains the account number (no spaces)
//   3. Set select.value and call __doPostBack('ctl00$ddlAddress', '')
//   4. Wait for full page reload (ASP.NET postback)
//   5. Click "VIEW BILL" link → navigates to BillDashboard.aspx
//   6. Read #InvoiceID hidden input (the EncQuery param for PDF generation)
//   7. Read bill period end date from .BillRangelabel div text
//      e.g. "Bill Period:\nMarch 6, 2026 to April 9, 2026" → "April 9, 2026"
//   8. Click "View your Detailed Bill PDF" link (calls BillClick() JS function)
//   9. BillClick POSTs {"EncQuery": invoiceId} to CallPDFGenerator endpoint
//  10. Response d field (double-JSON-encoded) contains relative Upload.ashx URL
//  11. Fetch Upload.ashx with session cookies — server generates PDF async,
//      so retry on 503 with 5s delay up to 8 attempts until %PDF bytes appear
//  12. Save PDF as SaskEnergy_{acctNoSpaces}_{YYYYMMDD}.pdf
//  13. Navigate back to Dashboard.aspx for the next account
//
// File naming: SaskEnergy_<acct-no-spaces>_<YYYYMMDD>.pdf
//   Date = bill period end date from .BillRangelabel (e.g. April 9, 2026 → 20260409)

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 120 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`Accounts to scrape: ${uniqueAccounts.length} login(s)`);

    for (const loginAccount of uniqueAccounts) {
        debug(`\n\nSTART: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            const page = await browserHelper.getPage();
            await page.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 2 });

            await logIn(loginAccount.online_access_username, loginAccount.online_access_password);

            debug(`[${loginAccount.online_access_username}] Logged in — dashboard ready`);

            await scrapeAccounts(loginAccount.acct_nums);

        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error: ${err.message}`);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Login (with 2FA placeholder) ────────────────────────────────────────────
async function logIn(username, password) {
    const page = browserHelper.page;

    debug(`Navigating to login page...`);
    await page.goto(LOGIN_URL, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#txtLogin', { visible: true, timeout: 30000 });

    // Fill credentials
    await page.evaluate((u, p) => {
        document.querySelector('#txtLogin').value = u;
        document.querySelector('#txtpwd').value = p;
        document.querySelector('#btnlogin').click();
    }, username, password);

    // Wait briefly, then check where we landed
    await sleep(4000);
    const currentUrl = page.url();

    if (currentUrl.includes('Dashboard.aspx')) {
        // Logged straight in (session still valid or 2FA not required).
        // NOTE: #ddlAddress is hidden by the bootstrap-select plugin (which
        // wraps the native <select> with a custom button), so we deliberately
        // do NOT pass { visible: true } here — we only need the DOM node.
        await page.waitForSelector('#ddlAddress', { timeout: 30000 });
        return;
    }

    // ── 2FA required ──────────────────────────────────────────────────────────
    // The site sends a 6-digit code to utilities@energyprint.com, which lands
    // in the inbox JSON file that an external poller refreshes ~every minute.
    debug(`Not on Dashboard (landed on ${currentUrl}); assuming 2FA flow...`);
    await handle2FA(page);

    // After 2FA we should be on Dashboard.
    await page.waitForFunction(
        () => window.location.href.includes('Dashboard.aspx'),
        { timeout: 60000 }
    );
    await page.waitForSelector('#ddlAddress', { timeout: 30000 });
}

// ─── 2FA flow: trigger code email, pull code from inbox JSON, submit ─────────
//
// The 2FA page layout isn't fully known ahead of time, so we use content-based
// element discovery (button text, input maxLength/placeholders) rather than
// hard-coded selectors. This also makes the flow resilient to minor UI tweaks.
//
// Sequence:
//   1. Click a button that looks like "Send code" / "Send email" / "Send 2fa".
//   2. Record the click timestamp.
//   3. Poll the inbox JSON on disk for a SaskEnergy MFA email whose
//      receivedDateTime is newer than the click (minus a small clock-skew
//      tolerance). Keep polling for up to ~3 minutes — the external mail
//      poller refreshes the JSON only ~every minute, so we need at least one
//      refresh cycle to pass.
//   4. Extract the 6-digit code via regex.
//   5. Fill the code into whatever input on the page most-plausibly holds it
//      (maxLength === 6, id/name/placeholder mentions code/otp/verif/etc.,
//      or as a fallback the first empty visible text input).
//   6. Click a submit-style button (verify/submit/continue/confirm).
async function handle2FA(page) {
    // -------- Step 1: trigger the code email by clicking a "Send" button ------
    const clickedSendAt = new Date();
    const sendResult = await page.evaluate(() => {
        const visible = (el) => {
            if (!el) return false;
            if (el.offsetParent === null && (!el.getClientRects || el.getClientRects().length === 0)) return false;
            if (el.disabled) return false;
            return true;
        };
        const text = (el) => ((el.innerText || el.textContent || el.value || '') + '').trim();
        const candidates = Array.from(document.querySelectorAll('button, input[type=button], input[type=submit], a'))
            .filter(visible);

        const scoreSend = (t) => {
            const s = t.toLowerCase();
            let score = 0;
            if (/\bsend\b/.test(s)) score += 3;
            if (/(code|email|mfa|2fa|otp|authentication|verify|verification)/.test(s)) score += 2;
            // Penalize "already sent / resend" style buttons less than primary "send"
            if (/\bresend\b/.test(s)) score += 1;
            // Avoid generic "sign in" / "login" / "cancel"
            if (/(cancel|sign ?in|log ?in|back|home)/.test(s)) score -= 5;
            return score;
        };

        let best = null, bestScore = 0;
        for (const el of candidates) {
            const sc = scoreSend(text(el));
            if (sc > bestScore) { best = el; bestScore = sc; }
        }
        if (!best) return { ok: false, reason: 'no send-like button found', candidates: candidates.slice(0, 15).map(text) };
        best.click();
        return { ok: true, text: text(best), score: bestScore };
    });

    if (!sendResult.ok) {
        throw new Error(`[2FA] Could not find Send button. Candidates: ${(sendResult.candidates || []).join(' | ')}`);
    }
    debug(`[2FA] Clicked "${sendResult.text}" to request code (score=${sendResult.score})`);

    // -------- Step 2/3: poll inbox JSON for a fresh SaskEnergy MFA email ------
    const code = await pollInboxForCode(clickedSendAt, {
        timeoutMs: 180000,   // 3 minutes total
        initialWaitMs: 10000, // give the mailer a head start before first read
        pollIntervalMs: 5000,
        clockSkewToleranceMs: 60000, // accept emails up to 60s "before" our click
    });
    debug(`[2FA] Got 6-digit code from inbox`);

    // -------- Step 4: fill the code into the 2FA input ------------------------
    await sleep(800); // give the UI a moment to render the code input if it's async

    const fillResult = await page.evaluate((c) => {
        const visible = (el) => el && el.offsetParent !== null && !el.disabled && !el.readOnly;
        const inputs = Array.from(document.querySelectorAll(
            'input[type=text], input[type=number], input[type=tel], input[type=password], input:not([type])'
        )).filter(visible);

        const signalStr = (el) =>
            ((el.placeholder || '') + ' ' + (el.id || '') + ' ' + (el.name || '') + ' ' + (el.getAttribute('aria-label') || ''))
                .toLowerCase();

        const score = (el) => {
            let s = 0;
            if (el.maxLength === 6) s += 5;          // strongest signal
            if (el.maxLength > 0 && el.maxLength <= 8) s += 1;
            const sig = signalStr(el);
            if (/(code|otp|token|verif|mfa|2fa|auth)/.test(sig)) s += 4;
            if (/(pass|login|user|email|address|first|last|name|phone)/.test(sig)) s -= 6;
            if (el.type === 'password') s -= 2; // 2FA usually text, not password
            if (el.value) s -= 2;               // prefer empty
            return s;
        };

        let best = null, bestScore = -Infinity;
        for (const el of inputs) {
            const sc = score(el);
            if (sc > bestScore) { best = el; bestScore = sc; }
        }
        if (!best) return { ok: false, reason: 'no code input found' };

        // Focus and fire input/change so any JS validators notice the value
        best.focus();
        best.value = c;
        best.dispatchEvent(new Event('input', { bubbles: true }));
        best.dispatchEvent(new Event('change', { bubbles: true }));
        best.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));

        return {
            ok: true,
            id: best.id || null,
            name: best.name || null,
            maxLength: best.maxLength,
            score: bestScore,
        };
    }, code);

    if (!fillResult.ok) {
        throw new Error(`[2FA] Could not fill code input (${fillResult.reason})`);
    }
    debug(`[2FA] Filled code into input id="${fillResult.id}" name="${fillResult.name}" maxLen=${fillResult.maxLength} (score=${fillResult.score})`);

    // -------- Step 5: click the submit/verify button --------------------------
    await sleep(400);
    const submitResult = await page.evaluate(() => {
        const visible = (el) => el && el.offsetParent !== null && !el.disabled;
        const text = (el) => ((el.innerText || el.textContent || el.value || '') + '').trim();
        const candidates = Array.from(document.querySelectorAll('button, input[type=button], input[type=submit], a'))
            .filter(visible);

        const score = (t) => {
            const s = t.toLowerCase();
            let sc = 0;
            if (/(verify|validate|confirm)/.test(s)) sc += 5;
            if (/(submit|continue|next|enter|proceed)/.test(s)) sc += 3;
            if (/\bsend\b/.test(s)) sc -= 4;      // avoid re-clicking the Send button
            if (/(cancel|back|resend)/.test(s)) sc -= 4;
            return sc;
        };

        let best = null, bestScore = 0;
        for (const el of candidates) {
            const sc = score(text(el));
            if (sc > bestScore) { best = el; bestScore = sc; }
        }
        // Fallback: any type=submit button
        if (!best) best = candidates.find(el => el.type === 'submit');
        if (!best) return { ok: false, reason: 'no submit button found' };

        best.click();
        return { ok: true, text: text(best), score: bestScore };
    });

    if (!submitResult.ok) {
        throw new Error(`[2FA] Could not find submit button: ${submitResult.reason}`);
    }
    debug(`[2FA] Clicked "${submitResult.text}" to submit code (score=${submitResult.score})`);
}

// ─── Poll the inbox JSON file on disk for a fresh SaskEnergy MFA code ────────
//
// The inbox JSON is refreshed ~every minute by an external poller. Emails are
// stored as an array of objects (newest first) with fields:
//   from               e.g. "SaskEnergy <account@saskenergy.com>"
//   subject            e.g. "Multi-Factor Authentication Code for SaskEnergy Account"
//   bodyText           plain text body containing "Multi-Factor Authentication Code: 123456"
//   receivedDateTime   ISO-8601 UTC timestamp, e.g. "2026-04-15T23:48:50Z"
//
// We only accept a match whose receivedDateTime is >= (clickedAt - clockSkew),
// so we never pick up a stale code from a previous run.
async function pollInboxForCode(clickedAt, {
    timeoutMs = 180000,
    initialWaitMs = 10000,
    pollIntervalMs = 5000,
    clockSkewToleranceMs = 60000,
} = {}) {
    const deadline = Date.now() + timeoutMs;
    const minAcceptableReceived = new Date(clickedAt.getTime() - clockSkewToleranceMs);

    debug(`[2FA] Waiting ${initialWaitMs / 1000}s before first inbox read...`);
    await sleep(initialWaitMs);

    let attempt = 0;
    while (Date.now() < deadline) {
        attempt++;
        try {
            const raw = await fs.readFile(INBOX_JSON_PATH, 'utf8');
            const emails = JSON.parse(raw);

            if (Array.isArray(emails)) {
                // Find the newest email (array is already newest-first) that is
                //   (a) from SaskEnergy
                //   (b) an MFA code email (by subject OR by body pattern)
                //   (c) received at or after our Send click (minus skew)
                const match = emails.find(e => {
                    const from = (e.from || '').toString();
                    const subject = (e.subject || '').toString();
                    const body = (e.bodyText || '').toString();
                    const received = e.receivedDateTime ? new Date(e.receivedDateTime) : null;

                    if (!/saskenergy/i.test(from + ' ' + subject)) return false;
                    if (!/Multi-Factor Authentication Code:\s*\d{6}/i.test(body)) return false;
                    if (!received || isNaN(received.getTime())) return false;
                    if (received < minAcceptableReceived) return false;
                    return true;
                });

                if (match) {
                    const m = match.bodyText.match(/Multi-Factor Authentication Code:\s*(\d{6})/i);
                    if (m) {
                        debug(`[2FA] Matched email received ${match.receivedDateTime} (poll attempt ${attempt})`);
                        return m[1];
                    }
                }
            }
        } catch (e) {
            debug(`[2FA] Inbox read error (attempt ${attempt}): ${e.message}`);
        }

        if (attempt % 4 === 1) {
            debug(`[2FA] Still waiting for MFA email in inbox JSON (attempt ${attempt})...`);
        }
        await sleep(pollIntervalMs);
    }

    throw new Error(`[2FA] Timed out after ${timeoutMs / 1000}s waiting for SaskEnergy MFA email in ${INBOX_JSON_PATH}`);
}

// ─── Iterate over account numbers for one login ───────────────────────────────
async function scrapeAccounts(acctNums) {
    for (const acctNum of acctNums) {
        debug(`[${acctNum}] Processing...`);
        try {
            await switchToAccount(acctNum);
            await navigateToViewBill();
            await downloadBill(acctNum);
        } catch (err) {
            debug(`[${acctNum}] Error: ${err.message}`);
        }
        await randomSleepDuration(debug, 3, 6);
    }
}

// ─── Switch the account dropdown to the target account ───────────────────────
async function switchToAccount(acctNum) {
    const page = browserHelper.page;
    const cleanAcctNum = acctNum.replace(/\s+/g, ''); // "426 589 4858 5" → "4265894858​5"

    // Ensure we're on the dashboard before switching
    if (!page.url().includes('Dashboard.aspx')) {
        await page.goto(DASHBOARD_URL, { waitUntil: 'networkidle0' });
    }

    // #ddlAddress is hidden by bootstrap-select — don't require visibility.
    await page.waitForSelector('#ddlAddress', { timeout: 30000 });

    // Check if this account is already selected
    const alreadySelected = await page.evaluate((target) => {
        return document.querySelector('#ddlAddress')?.value?.includes(target);
    }, cleanAcctNum);

    if (alreadySelected) {
        debug(`[${acctNum}] Already selected, skipping switch`);
        return;
    }

    // Verify the option exists before we arm the nav promise
    debug(`[${acctNum}] Selecting account in dropdown...`);
    const optionExists = await page.evaluate((target) => {
        const sel = document.querySelector('#ddlAddress');
        return !!Array.from(sel.options).find(o => o.value.includes(target));
    }, cleanAcctNum);

    if (!optionExists) {
        const available = await page.evaluate(() =>
            Array.from(document.querySelectorAll('#ddlAddress option'))
                .map(o => o.text.trim())
                .filter(t => t && !t.startsWith('Click'))
        );
        throw new Error(`Account ${cleanAcctNum} not found in dropdown. Available: [${available.join(' | ')}]`);
    }

    // Arm waitForNavigation BEFORE triggering __doPostBack so we don't miss
    // the navigation event (the form submit fires synchronously inside evaluate).
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 45000 }),
        page.evaluate((target) => {
            const sel = document.querySelector('#ddlAddress');
            const opt = Array.from(sel.options).find(o => o.value.includes(target));
            sel.value = opt.value;
            // The select's onchange calls __doPostBack which submits the form,
            // causing a full ASP.NET page reload with the new account context.
            __doPostBack('ctl00$ddlAddress', '');
        }, cleanAcctNum),
    ]);
    await page.waitForSelector('#ddlAddress', { timeout: 30000 });
    await randomSleepDuration(debug, 2, 3);
    debug(`[${acctNum}] Account switched`);
}

// ─── Click "VIEW BILL" to navigate to the bill detail page ───────────────────
async function navigateToViewBill() {
    const page = browserHelper.page;

    debug('Clicking VIEW BILL link...');
    // Arm navigation before the click — the link navigates to BillDashboard.aspx
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 30000 }),
        page.evaluate(() => {
            const link = Array.from(document.querySelectorAll('a'))
                .find(a => a.innerText?.trim() === 'VIEW BILL');
            if (link) link.click();
        }),
    ]);
    // Wait for the InvoiceID hidden field which confirms the bill page is ready
    await page.waitForSelector('#InvoiceID', { timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);
    debug('Bill dashboard loaded');
}

// ─── Download the most recent bill for the currently-loaded account ───────────
const MAX_BILL_DOWNLOAD_ATTEMPTS = 3;
const BILL_RETRY_DELAY_MS = 5000;

async function downloadBill(acctNum) {
    let lastError;
    for (let attempt = 1; attempt <= MAX_BILL_DOWNLOAD_ATTEMPTS; attempt++) {
        try {
            return await _downloadBillAttempt(acctNum);
        } catch (err) {
            lastError = err;
            debug(`[${acctNum}] Download attempt ${attempt}/${MAX_BILL_DOWNLOAD_ATTEMPTS} failed: ${err.message}`);
            if (attempt < MAX_BILL_DOWNLOAD_ATTEMPTS) {
                debug(`[${acctNum}] Retrying in ${BILL_RETRY_DELAY_MS / 1000}s...`);
                await sleep(BILL_RETRY_DELAY_MS);
                // Re-navigate: go back to Dashboard first (VIEW BILL link only exists there),
                // then click through to the bill page again
                await browserHelper.page.goto(DASHBOARD_URL, { waitUntil: 'networkidle0' }).catch(() => {});
                await navigateToViewBill().catch(() => {});
            }
        }
    }
    throw lastError;
}

async function _downloadBillAttempt(acctNum) {
    const page = browserHelper.page;

    // ── 1. Read the InvoiceID (for the filename; not used for download) ───────
    const invoiceId = await page.evaluate(() => {
        return document.querySelector('#InvoiceID')?.value || null;
    });
    if (!invoiceId) {
        throw new Error(`[${acctNum}] No InvoiceID found on bill page`);
    }
    debug(`[${acctNum}] InvoiceID: ${invoiceId}`);

    // ── 2. Read the bill period end date for filename ─────────────────────────
    // The .BillRangelabel div contains text like:
    //   "Bill Period:\nMarch 6, 2026 to April 9, 2026\ntext"
    const billDateStr = await page.evaluate(() => {
        const el = document.querySelector('.BillRangelabel');
        if (!el) return null;
        // Extract the end date: everything after " to "
        const match = el.innerText.match(/to\s+(\w+ \d+,\s*\d{4})/i);
        return match ? match[1] : null;
    });

    if (!billDateStr) {
        throw new Error(`[${acctNum}] Could not read bill period end date from .BillRangelabel`);
    }

    const d = new Date(billDateStr);
    if (isNaN(d.getTime())) {
        throw new Error(`[${acctNum}] Invalid date parsed from bill period: "${billDateStr}"`);
    }
    const formattedDate = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    debug(`[${acctNum}] Bill period end: ${billDateStr} → ${formattedDate}`);

    // ── 3. Click the "View your Detailed Bill PDF" link & capture PDF bytes ──
    // We do exactly what a real user does: click the link. BillClick() fires
    // CallPDFGenerator and then navigates the tab to the returned URL. The
    // server may respond with an intermediate HTML "loading" page (which runs
    // JS to poll for the generated PDF), so we do NOT try to intercept the
    // first response — we attach a Network listener and wait for a response
    // whose body is an actual PDF (%PDF- magic bytes), then lift those bytes
    // out via CDP's Network.getResponseBody.
    const pdfBuffer = await clickAndCapturePdf(acctNum);

    // ── 4. Save the PDF ────────────────────────────────────────────────────────
    const cleanAcctNum = acctNum.replace(/\s+/g, '');
    const targetFileName = `${vendor}_${cleanAcctNum}_${formattedDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, pdfBuffer);
    debug(`[${acctNum}] Saved: ${targetFileName} (${pdfBuffer.length} bytes)`);
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    // ── 5. Navigate back to Dashboard for the next account ────────────────────
    // Clicking the detailed-PDF link will have navigated the tab to the PDF
    // viewer, so we explicitly return to Dashboard.aspx for the next iteration.
    await page.goto(DASHBOARD_URL, { waitUntil: 'networkidle0', timeout: 30000 });
    await page.waitForSelector('#ddlAddress', { timeout: 30000 });

    return targetFilePath;
}

// ─── Click the PDF link and capture the PDF response via CDP Fetch ──────────
//
// Why CDP Fetch and not CDP Network:
//
//   Chrome inspection (2026-04-15) confirmed the PDF *is* loading successfully
//   in the browser — it's rendered inside a modal <embed type="application/pdf">
//   via Chrome's built-in PDF plugin. BillClick() posts to CallPDFGenerator,
//   receives a one-shot Upload.ashx token URL, then sets the <embed>'s src to
//   that URL. The embed's request IS a real application/pdf response.
//
//   The catch: once Chrome's PDF plugin starts consuming that response,
//   CDP's Network.getResponseBody returns "No data found" or an empty buffer —
//   the body has been handed off to the plugin pipeline. That's why the
//   previous Network-domain implementation never saw %PDF- bytes even though
//   the PDF was visibly loaded.
//
//   CDP's Fetch domain solves this by pausing the request at the Response
//   stage BEFORE the body is forwarded to the renderer. Fetch.getResponseBody
//   is always available while the request is paused; after we've read the
//   bytes we Fetch.continueResponse to let the embed finish rendering as
//   usual. This gives us the authoritative PDF bytes that the browser itself
//   is about to display — "obviously getting the file in browser, get it on
//   the disk" in the most literal sense possible.
//
// We also extract the Upload.ashx URL from the CallPDFGenerator XHR response
// as a safety net (JSON body starts with {"d":"\"Upload.ashx?TOKEN\""}), in
// case we need to re-fetch it after a transient 5xx from the generator.
async function clickAndCapturePdf(acctNum, {
    overallTimeoutMs = 120000,
    reclickAfterMs = 25000,
} = {}) {
    const page = browserHelper.page;

    const cdp = await page.target().createCDPSession();

    // Enable both domains: Network for observation/logging, Fetch for
    // response-stage interception of Upload.ashx.
    await cdp.send('Network.enable');
    await cdp.send('Fetch.enable', {
        patterns: [
            { urlPattern: '*Upload.ashx*', requestStage: 'Response' },
        ],
    });

    let pdfBuffer = null;
    let lastUploadUrl = null;

    // Track every Upload.ashx response we see (for debugging visibility)
    const onResponseReceived = (event) => {
        const r = event.response;
        if (r && r.url && r.url.includes('Upload.ashx')) {
            lastUploadUrl = r.url;
            debug(`[${acctNum}] Saw Upload.ashx response: status=${r.status} mime=${r.mimeType || '?'} len=${r.headers && (r.headers['content-length'] || r.headers['Content-Length']) || '?'}`);
        }
    };

    // THE key handler: every Upload.ashx response is paused here *before*
    // the PDF plugin sees it. We read the body, continue the response so
    // the browser keeps rendering normally, and keep the bytes if they're
    // a real PDF.
    const onRequestPaused = async (event) => {
        const { requestId, request, responseStatusCode } = event;
        const url = request.url || '';

        try {
            // Only Upload.ashx responses are of interest.
            if (!url.includes('Upload.ashx')) {
                await cdp.send('Fetch.continueResponse', { requestId }).catch(() => {});
                return;
            }

            if (responseStatusCode === undefined) {
                // Request-stage interception (shouldn't happen — we asked for
                // Response stage only — but be defensive).
                await cdp.send('Fetch.continueRequest', { requestId }).catch(() => {});
                return;
            }

            if (responseStatusCode < 200 || responseStatusCode >= 300) {
                debug(`[${acctNum}] Upload.ashx ${responseStatusCode} — letting browser handle`);
                await cdp.send('Fetch.continueResponse', { requestId }).catch(() => {});
                return;
            }

            // Read the body while the request is paused
            const { body, base64Encoded } = await cdp.send('Fetch.getResponseBody', { requestId });
            const buf = base64Encoded ? Buffer.from(body, 'base64') : Buffer.from(body, 'utf8');

            const head = buf.slice(0, 5).toString('ascii');
            if (head === '%PDF-') {
                if (!pdfBuffer) {
                    pdfBuffer = buf;
                    debug(`[${acctNum}] ✔ Captured PDF from Upload.ashx (${buf.length} bytes)`);
                }
            } else {
                const preview = buf.slice(0, 40).toString('ascii').replace(/[^\x20-\x7E]/g, '.');
                debug(`[${acctNum}] Upload.ashx body not a PDF yet (${buf.length} bytes, "${preview}")`);
            }

            // Always continue — we want the browser to keep doing what it
            // would normally do (so <embed> renders, BillClick success
            // handlers fire, etc.). We're a silent observer.
            await cdp.send('Fetch.continueResponse', { requestId }).catch(() => {});
        } catch (e) {
            debug(`[${acctNum}] Fetch.requestPaused handler error: ${e.message}`);
            // Don't leave the browser hung on a paused request
            try { await cdp.send('Fetch.continueResponse', { requestId }); } catch (_) {}
        }
    };

    cdp.on('Network.responseReceived', onResponseReceived);
    cdp.on('Fetch.requestPaused', onRequestPaused);

    // Close any lingering PDF modal from a previous iteration so the
    // BillClick flow runs through its "open modal" path cleanly.
    const dismissPdfModal = async () => {
        await page.evaluate(() => {
            // Bootstrap modal: dismiss via jQuery if present
            if (window.jQuery && jQuery('#pdfpopupmodal').length) {
                try { jQuery('#pdfpopupmodal').modal('hide'); } catch (_) {}
            }
            // Also strip a stuck backdrop / body modal-open class
            document.querySelectorAll('.modal-backdrop').forEach(n => n.remove());
            document.body.classList.remove('modal-open');
            document.body.style.paddingRight = '';
            document.body.style.overflow = '';
            // And empty the embed so Chrome's plugin releases the prior PDF
            const embed = document.querySelector('#pdf1 embed, #pdfpopupmodal embed');
            if (embed) embed.setAttribute('src', 'about:blank');
        }).catch(() => {});
    };

    const clickDetailedPdfLink = async () => {
        await dismissPdfModal();
        await sleep(250);
        debug(`[${acctNum}] Clicking "View your Detailed Bill PDF"...`);
        const clickInfo = await page.evaluate(() => {
            // Prefer the exact link copy; fall back to anything that contains
            // "Detailed Bill PDF" in its text. Anchors wrapping BillClick are
            // the expected target.
            const links = Array.from(document.querySelectorAll('a'));
            const link = links.find(a => a.innerText && /view\s+your\s+detailed\s+bill\s+pdf/i.test(a.innerText))
                || links.find(a => a.innerText && /detailed\s+bill\s+pdf/i.test(a.innerText))
                || links.find(a => (a.getAttribute('onclick') || '').toLowerCase().includes('billclick'));
            if (!link) return { ok: false };
            link.click();
            return { ok: true, text: (link.innerText || '').trim(), onclick: link.getAttribute('onclick') || null };
        });
        if (!clickInfo.ok) throw new Error('Detailed bill PDF link not found on page');
        debug(`[${acctNum}] Clicked link text="${clickInfo.text}"${clickInfo.onclick ? ` onclick="${clickInfo.onclick}"` : ''}`);
    };

    try {
        await clickDetailedPdfLink();

        const startedAt = Date.now();
        let lastClickAt = Date.now();
        const POLL_MS = 400;

        while (!pdfBuffer && (Date.now() - startedAt) < overallTimeoutMs) {
            await sleep(POLL_MS);

            if (!pdfBuffer && (Date.now() - lastClickAt) > reclickAfterMs) {
                debug(`[${acctNum}] No PDF yet after ${Math.round((Date.now() - lastClickAt) / 1000)}s, re-clicking...`);
                try {
                    // BillClick should stay on BillDashboard.aspx and just
                    // open a modal; if something navigated us away, bounce back.
                    if (!page.url().includes('BillDashboard.aspx')) {
                        await page.goto('https://account.saskenergy.com/portal/BillDashboard.aspx', {
                            waitUntil: 'networkidle0',
                            timeout: 30000,
                        });
                        await page.waitForSelector('#InvoiceID', { timeout: 15000 });
                    }
                    await clickDetailedPdfLink();
                } catch (e) {
                    debug(`[${acctNum}] Re-click sequence failed: ${e.message}`);
                }
                lastClickAt = Date.now();
            }
        }

        if (!pdfBuffer) {
            throw new Error(`[${acctNum}] Timed out after ${overallTimeoutMs / 1000}s waiting for PDF (lastUploadUrl=${lastUploadUrl || 'none'})`);
        }

        return pdfBuffer;
    } finally {
        cdp.off('Network.responseReceived', onResponseReceived);
        cdp.off('Fetch.requestPaused', onRequestPaused);
        // Disable Fetch so any subsequent requests aren't paused after we
        // leave this function (important for the navigation back to Dashboard).
        await cdp.send('Fetch.disable').catch(() => {});
        await cdp.detach().catch(() => {});
        // Best-effort: close the modal/embed before moving on
        await dismissPdfModal();
    }
}

main();
