require("dotenv").config();
const debug = require('debug')('ep-scraper:entergy');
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
    sleep,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id = 219 (from Entergy_account_data.csv)
const UTILITY_COMPANY_ID = 219;
const SCRAPER_ID = 0;

// ─── Entergy (myentergy.com) — verified via Chrome 2026-04-13 ────────────────
//
// Login:  https://www.myentergy.com/s/login/
//   Salesforce LWC page. The login form lives inside iframe#vfFrame
//   (https://www.myentergy.com/CDI_ReCaptcha).  A reCAPTCHA v2 must be solved
//   *before* the email/password fields become visible.
//
//   After captcha solve, inputs appear in nested shadow DOM:
//     input[name="actionForm.userId"]      (email)
//     input[name="actionForm.password"]    (password)
//   And a submit button appears in the main document:
//     button.slds-button_brand.modalButton  with text "Login"
//
// Post-login: lands on /s/account/{userId}[/[accountNum]]
//   A popup dialog may appear (eBill enrollment).  Close it via:
//     button[title="Close"].slds-float_right (slds-button_icon-bare)
//
// Top nav "Billing and Payments": opens a dropdown in shadow DOM of
//   c-c-d-i_top-navigation.  The Billing link inside the dropdown goes to
//   /s/lastactiveaccountredirect?subtab=bp  which redirects to
//   /s/account/{userId}/{acctNum}?subtab=bp.
//
// "View Latest Bill Details" link is in shadow DOM:
//   a  with text "View Latest Bill Details"
//   href="/CDI_ShowPDF?docId=...&docType=INVOICE"
//   target="_blank"
//
// Posted dates are in the billing history table in page text:
//   "Posted Date04/08/2026 ... $17,431.40 ... Billing Period: 04/2026"
//
// Multi-account logins: the account card header shows the current account as
//   "<ACCOUNT NAME> : <acctNum>".  A switcher/link is rendered as either
//   a.slds-card__header-link (click to expand a list of accounts) or a
//   separate "Switch account" control.  Logic here handles both defensively.

const LOGIN_URL = "https://www.myentergy.com/s/login/";

// Puppeteer launch options
const customPuppeteerLaunchOptions = {
    __debug: debug,
    __requiresRecaptchaSolver: true,
    __requiresStealth: true,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 120 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Shadow DOM helpers (injected into page) ────────────────────────────────
// These are registered on window by calling page.evaluate with installShadowHelpers,
// then invoked inside page.evaluate with the helper names.
function installShadowHelpers() {
    // Walks the entire document including shadow roots and same-origin iframes.
    window.__deepQueryAll = function (predicate) {
        const out = [];
        function walk(root, depth) {
            if (depth > 20 || !root || !root.querySelectorAll) return;
            for (const el of root.querySelectorAll('*')) {
                try { if (predicate(el)) out.push(el); } catch (e) { }
                if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
            }
            for (const f of root.querySelectorAll('iframe')) {
                try { if (f.contentDocument) walk(f.contentDocument, depth + 1); } catch (e) { }
            }
        }
        walk(document, 0);
        return out;
    };
    window.__deepQuery = function (predicate) {
        const all = window.__deepQueryAll(predicate);
        return all.length ? all[0] : null;
    };
    // Find an input by [name] piercing shadow DOM and iframes.
    window.__findInputByName = function (name) {
        return window.__deepQuery(el => el.tagName === 'INPUT' && el.name === name);
    };
    // Find an element by exact innerText text (trimmed).
    window.__findByText = function (selector, text) {
        return window.__deepQuery(el => {
            if (!el.matches(selector)) return false;
            const t = (el.innerText || el.textContent || '').trim();
            return t === text;
        });
    };
    // Set value on a form field with native setter and fire events (needed
    // for LWC inputs to pick up the change).
    window.__setInputValue = function (el, value) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    };
}

// ─── Main ────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID, { dateThreshold: 28 });

    for (const loginAccount of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: SCRAPER_ID,
            online_access_username: loginAccount.online_access_username,
        };

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            const page = await browserHelper.getNewPage();

            await page._client().send("Page.setDownloadBehavior", {
                behavior: "allow",
                downloadPath: browserHelper.__downloadPath,
            });

            await loginEntergy(page, loginAccount.online_access_username, loginAccount.online_access_password);
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);
            await scrapeLogin(page, loginAccount);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Login (with captcha) ──────────────────────────────────────────────────
async function loginEntergy(page, username, password) {
    debug(`[${username}] Navigating to login page...`);
    await page.goto(LOGIN_URL, { waitUntil: 'networkidle2', timeout: 90000 });
    await randomSleepDuration(debug, 4, 7);

    await page.evaluate(installShadowHelpers);

    // Solve the reCAPTCHA v2.  The captcha lives inside the Visualforce iframe
    // (iframe#vfFrame → https://www.myentergy.com/CDI_ReCaptcha) NOT on the main
    // page.  puppeteer-extra-plugin-recaptcha does not automatically recurse
    // into child frames, so we call solveRecaptchas() on every frame.
    debug(`[${username}] Attempting reCAPTCHA solve via 2captcha on all frames...`);
    try {
        // Wait for the iframe to be present and have a child document.
        await page.waitForSelector('iframe', { timeout: 30000 }).catch(() => null);
        await sleep(2000);

        let totalSolved = 0;
        const frames = page.frames();
        debug(`[${username}] Page has ${frames.length} frames`);
        for (const frame of frames) {
            try {
                const url = frame.url();
                debug(`[${username}]  frame: ${url.substring(0, 120)}`);
                const { solved, error } = await frame.solveRecaptchas();
                if (error) debug(`[${username}]  frame solve warning:`, error);
                if (solved && solved.length) {
                    totalSolved += solved.length;
                    debug(`[${username}]  frame solved ${solved.length} captcha(s)`);
                }
            } catch (fe) {
                // frame.solveRecaptchas is not a function on non-host frames — ignore
                if (!/solveRecaptchas is not a function/i.test(fe.message)) {
                    debug(`[${username}]  frame solve error:`, fe.message);
                }
            }
        }
        debug(`[${username}] reCAPTCHA total solved: ${totalSolved} solution(s)`);

        // 2captcha injects the token into <textarea name="g-recaptcha-response">
        // but does NOT fire the data-callback that the page uses to enable the
        // form. Fire the callback manually inside the CDI_ReCaptcha iframe.
        const cdiFrame = page.frames().find(f => f.url().includes('CDI_ReCaptcha'));
        if (cdiFrame) {
            const cbResult = await cdiFrame.evaluate(() => {
                const ta = document.querySelector('textarea#g-recaptcha-response, textarea[name="g-recaptcha-response"]');
                const token = ta && ta.value ? ta.value : null;
                if (!token) return { fired: [], reason: 'no-token' };

                const fired = [];
                const errors = [];

                // 1) Walk grecaptcha's internal client config to find the real
                //    callback function registered via grecaptcha.render().
                try {
                    const cfg = window.___grecaptcha_cfg;
                    if (cfg && cfg.clients) {
                        const seen = new WeakSet();
                        const findCallback = (obj, path, depth) => {
                            if (!obj || depth > 6 || typeof obj !== 'object' || seen.has(obj)) return null;
                            seen.add(obj);
                            for (const k of Object.keys(obj)) {
                                let v;
                                try { v = obj[k]; } catch (e) { continue; }
                                if (typeof v === 'function' && k.toLowerCase() === 'callback') return { fn: v, path: path + '.' + k };
                                if (v && typeof v === 'object') {
                                    const hit = findCallback(v, path + '.' + k, depth + 1);
                                    if (hit) return hit;
                                }
                            }
                            return null;
                        };
                        for (const [id, client] of Object.entries(cfg.clients)) {
                            const hit = findCallback(client, 'clients.' + id, 0);
                            if (hit) {
                                try { hit.fn(token); fired.push('grecaptcha' + hit.path); }
                                catch (e) { errors.push('grecaptcha' + hit.path + ': ' + e.message); }
                            }
                        }
                    }
                } catch (e) { errors.push('grecaptcha-walk: ' + e.message); }

                // 2) Try the data-callback on the g-recaptcha container.
                const el = document.querySelector('.g-recaptcha, [data-sitekey]');
                let cbName = el && (el.getAttribute('data-callback') || el.dataset.callback);
                if (cbName && cbName.startsWith('window.')) cbName = cbName.slice(7);
                if (cbName && typeof window[cbName] === 'function' && !fired.some(x => x.endsWith(cbName))) {
                    try { window[cbName](token); fired.push('data-callback:' + cbName); }
                    catch (e) { errors.push('data-callback: ' + e.message); }
                }

                // 3) Known Entergy callback (verified 2026-04-13): grecaptchaRenderCallback.
                //    Also try common Salesforce/other callback names.
                for (const name of ['grecaptchaRenderCallback',
                                    'captchaCallback', 'onCaptchaSuccess', 'recaptchaCallback',
                                    'onRecaptchaCallback', 'onSuccess', 'verifyCallback',
                                    'verifyRecaptcha', 'onCaptchaCallback', 'callback']) {
                    if (typeof window[name] === 'function' && !fired.some(x => x.endsWith(name))) {
                        try { window[name](token); fired.push('window.' + name); }
                        catch (e) { errors.push('window.' + name + ': ' + e.message); }
                    }
                }

                // 4) Dynamically try every window function whose name looks like
                //    a captcha / verify / recaptcha handler, skipping already-fired.
                for (const k of Object.keys(window)) {
                    if (!/captcha|verify|recaptch/i.test(k)) continue;
                    if (/expired|error|reset/i.test(k)) continue;          // skip negative-path handlers
                    if (fired.some(x => x.endsWith(k))) continue;
                    try {
                        if (typeof window[k] === 'function') {
                            window[k](token);
                            fired.push('dynamic.' + k);
                        }
                    } catch (e) { errors.push('dynamic.' + k + ': ' + e.message); }
                }

                // 4) Dispatch events on the textarea.
                try {
                    ta.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                    ta.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
                } catch (e) { errors.push('dispatch: ' + e.message); }

                // Return a small summary of the page so we know what's in there.
                const info = {
                    hasGrecaptchaCfg: !!window.___grecaptcha_cfg,
                    dataCallback: cbName || null,
                    sitekey: el ? el.getAttribute('data-sitekey') : null,
                    windowFunctions: Object.keys(window)
                        .filter(k => /captcha|verify|submit/i.test(k) && typeof window[k] === 'function')
                        .slice(0, 20),
                    // Dump the grecaptchaRenderCallback source so we know what the
                    // real handler does (postMessage? set hidden input? form submit?).
                    renderCallbackSrc: typeof window.grecaptchaRenderCallback === 'function'
                        ? String(window.grecaptchaRenderCallback).substring(0, 600)
                        : null,
                    // Look for any form in this frame — may need form.submit().
                    forms: Array.from(document.querySelectorAll('form')).map(f => ({
                        action: f.action,
                        method: f.method,
                        inputs: Array.from(f.querySelectorAll('input'))
                            .map(i => ({ name: i.name, type: i.type, value: (i.value || '').substring(0, 40) }))
                            .slice(0, 10),
                    })),
                };
                return { fired, errors, tokenLen: token.length, info };
            });
            debug(`[${username}] CDI_ReCaptcha callback result:`, JSON.stringify(cbResult));
        } else {
            debug(`[${username}] No CDI_ReCaptcha frame found to fire callback.`);
        }
    } catch (captchaErr) {
        debug(`[${username}] solveRecaptchas failed:`, captchaErr.message);
    }
    await randomSleepDuration(debug, 3, 5);

    // Wait for the login form inputs to become reachable/visible after captcha.
    debug(`[${username}] Waiting for login form inputs to appear...`);
    const loginFormReady = await waitFor(page, () => {
        return page.evaluate(() => {
            const e = window.__findInputByName && window.__findInputByName('actionForm.userId');
            const p = window.__findInputByName && window.__findInputByName('actionForm.password');
            return !!(e && p && e.offsetWidth > 0 && p.offsetWidth > 0);
        });
    }, 60000);

    if (!loginFormReady) {
        // Some captcha challenges require a human solve.  Pause and wait until
        // someone completes it in the visible Chrome window.
        debug(`[${username}] Login form still not visible — pausing for manual captcha solve...`);
        const manualOk = await waitFor(page, () => page.evaluate(() => {
            const e = window.__findInputByName && window.__findInputByName('actionForm.userId');
            const p = window.__findInputByName && window.__findInputByName('actionForm.password');
            return !!(e && p && e.offsetWidth > 0 && p.offsetWidth > 0);
        }), 5 * 60 * 1000, 2000);
        if (!manualOk) throw new Error('Login form never appeared — captcha not solved.');
    }

    // Type credentials into shadow-DOM inputs using real keystrokes.  LWC
    // tracks input state via InputEvent and relies on the value matching
    // its internal reactive model; native setters can be invisible to LWC.
    // Using real focus + keyboard.type() fires keydown/keypress/input/keyup
    // which LWC fully listens to.
    debug(`[${username}] Entering credentials (real keystrokes)...`);
    await page.evaluate(() => {
        const email = window.__findInputByName('actionForm.userId');
        if (email) { email.value = ''; email.focus(); }
    });
    await page.keyboard.type(username, { delay: 25 });
    await sleep(300);
    await page.evaluate(() => {
        const pwd = window.__findInputByName('actionForm.password');
        if (pwd) { pwd.value = ''; pwd.focus(); }
    });
    await page.keyboard.type(password, { delay: 25 });
    await sleep(300);
    // Dispatch blur so LWC validation finalizes the field value.
    await page.evaluate(() => {
        const email = window.__findInputByName('actionForm.userId');
        const pwd = window.__findInputByName('actionForm.password');
        if (email) email.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        if (email) email.dispatchEvent(new Event('blur', { bubbles: true, composed: true }));
        if (pwd) pwd.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        if (pwd) pwd.dispatchEvent(new Event('blur', { bubbles: true, composed: true }));
    });
    await randomSleepDuration(debug, 2, 4);

    // Re-fire grecaptchaRenderCallback now that the login form's LWC message
    // listener is definitely registered.  grecaptchaRenderCallback does:
    //   parent.postMessage({action:"checkCAPTCHAState", isValid:true, responseLWC:token}, '*')
    // which is how the parent /s/login/ LWC enables the Login button.  On the
    // first attempt (right after captcha solve) the LWC listener may not be
    // attached yet, so we re-post here AND again in the click-retry loop.
    const cdiFrame2 = page.frames().find(f => f.url().includes('CDI_ReCaptcha'));
    if (cdiFrame2) {
        const r = await cdiFrame2.evaluate(() => {
            const ta = document.querySelector('textarea#g-recaptcha-response, textarea[name="g-recaptcha-response"]');
            const token = ta && ta.value ? ta.value : null;
            if (!token) return { ok: false, reason: 'no-token' };
            // Direct postMessage + callback call (defense in depth).
            try {
                if (typeof window.grecaptchaRenderCallback === 'function') window.grecaptchaRenderCallback(token);
            } catch (e) { }
            try {
                parent.postMessage({ action: 'checkCAPTCHAState', isValid: true, responseLWC: token }, '*');
            } catch (e) { }
            return { ok: true, tokenLen: token.length };
        });
        debug(`[${username}] Re-fired captcha callback post-credentials:`, JSON.stringify(r));
    }
    await sleep(1000);

    // Click the submit Login button (lives in the main document).  If the
    // click doesn't trigger navigation (form still gated on captcha), keep
    // retrying for up to ~2 minutes AND re-post the captcha message each time.
    debug(`[${username}] Submitting login...`);
    const navPromise = page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 120000 }).catch(() => null);
    const submitDeadline = Date.now() + 110000;
    let clicksAttempted = 0;
    // Read the token once so we can fire synthetic MessageEvents on the main
    // frame even if the CDI iframe gets reset/destroyed.
    let cachedToken = null;
    if (cdiFrame2) {
        try {
            cachedToken = await cdiFrame2.evaluate(() => {
                const ta = document.querySelector('textarea#g-recaptcha-response, textarea[name="g-recaptcha-response"]');
                return ta && ta.value ? ta.value : null;
            });
        } catch (e) { }
    }
    while (Date.now() < submitDeadline) {
        // (1) Re-post from inside the CDI frame (parent.postMessage path).
        if (cdiFrame2) {
            await cdiFrame2.evaluate(() => {
                const ta = document.querySelector('textarea#g-recaptcha-response, textarea[name="g-recaptcha-response"]');
                const token = ta && ta.value ? ta.value : null;
                if (!token) return;
                try { parent.postMessage({ action: 'checkCAPTCHAState', isValid: true, responseLWC: token }, '*'); } catch (e) { }
                try { if (typeof window.grecaptchaRenderCallback === 'function') window.grecaptchaRenderCallback(token); } catch (e) { }
            }).catch(() => null);
        }

        // (2) Synthetic MessageEvent dispatched DIRECTLY on the main /s/login/
        //     window — with event.source forged to equal the vfFrame
        //     contentWindow — in case the LWC listener checks event.source
        //     against a cached iframe ref.
        if (cachedToken) {
            await page.evaluate((token) => {
                try {
                    const iframe = document.querySelector('iframe#vfFrame, iframe[src*="CDI_ReCaptcha"]');
                    const src = iframe ? iframe.contentWindow : window;
                    const ev = new MessageEvent('message', {
                        data: { action: 'checkCAPTCHAState', isValid: true, responseLWC: token },
                        origin: location.origin,
                        source: src,
                    });
                    window.dispatchEvent(ev);
                    // Also dispatch on document in case a handler uses it there.
                    document.dispatchEvent(ev);
                } catch (e) { }
            }, cachedToken).catch(() => null);
        }

        const clickInfo = await page.evaluate(() => {
            const btn = Array.from(document.querySelectorAll('button'))
                .find(b => (b.innerText || '').trim() === 'Login' && b.className.includes('slds-button_brand'));
            if (!btn) return { clicked: false, reason: 'no-button' };
            const disabled = btn.disabled || btn.getAttribute('aria-disabled') === 'true';
            if (disabled) return { clicked: false, reason: 'disabled', ariaDisabled: btn.getAttribute('aria-disabled') };
            try {
                btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, composed: true }));
                btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, composed: true }));
            } catch (e) { }
            btn.click();
            return { clicked: true };
        });
        clicksAttempted++;
        if (clicksAttempted === 1 || clicksAttempted % 5 === 0) {
            debug(`[${username}] Click attempt ${clicksAttempted}:`, JSON.stringify(clickInfo));
        }

        // (3) After 8 attempts (~24s) of disabled state, FORCE the button:
        //     remove disabled / aria-disabled and click anyway.  Also try to
        //     call any submit handler on the enclosing form.
        if (clicksAttempted === 8 && clickInfo.reason === 'disabled') {
            debug(`[${username}] Forcing login: removing disabled + form.submit()`);
            await page.evaluate(() => {
                const btn = Array.from(document.querySelectorAll('button'))
                    .find(b => (b.innerText || '').trim() === 'Login' && b.className.includes('slds-button_brand'));
                if (btn) {
                    try { btn.removeAttribute('disabled'); } catch (e) { }
                    try { btn.disabled = false; } catch (e) { }
                    try { btn.setAttribute('aria-disabled', 'false'); } catch (e) { }
                    try { btn.click(); } catch (e) { }
                    // Walk up to find an enclosing form and submit it.
                    let node = btn;
                    while (node && node.tagName !== 'FORM') node = node.parentElement || (node.getRootNode && node.getRootNode().host) || null;
                    if (node && node.tagName === 'FORM') {
                        try { node.submit(); } catch (e) { }
                        try { node.requestSubmit && node.requestSubmit(btn); } catch (e) { }
                    }
                }
                // Also look for any LWC component with a 'login' / 'submit' method exposed.
                const lwcs = window.__deepQueryAll(el =>
                    el.tagName && el.tagName.toLowerCase().startsWith('c-') && typeof el.handleLogin === 'function'
                );
                for (const c of lwcs) { try { c.handleLogin(); } catch (e) { } }
            }).catch(() => null);
        }

        if (!/\/s\/login\/?$/i.test(page.url())) break;
        await sleep(3000);
        const formGone = await page.evaluate(() => {
            const e = window.__findInputByName && window.__findInputByName('actionForm.userId');
            return !(e && e.offsetWidth > 0);
        }).catch(() => false);
        if (formGone) break;
    }
    await navPromise;
    await randomSleepDuration(debug, 5, 8);

    const currentUrl = page.url();
    if (/\/s\/login/i.test(currentUrl)) {
        // Check for error text
        const err = await page.evaluate(() => {
            const t = (document.body.innerText || '').toLowerCase();
            if (t.includes('invalid') || t.includes('incorrect')) return 'invalid credentials';
            return null;
        });
        throw new Error('Login failed: ' + (err || 'still on /s/login/'));
    }

    debug(`[${username}] Login confirmed (after ${clicksAttempted} click attempt(s)) — now at: ${currentUrl}`);

    // Reinstall helpers on the post-login page.
    await page.evaluate(installShadowHelpers);
}

// ─── Process all accounts for one login ─────────────────────────────────────
async function scrapeLogin(page, loginAccount) {
    const { online_access_username, acct_nums } = loginAccount;

    debug(`[${online_access_username}] Accounts to process: ${JSON.stringify(acct_nums)}`);
    if (!acct_nums || !acct_nums.length) {
        debug(`[${online_access_username}] No account numbers to scrape`);
        return;
    }

    await dismissEbillModal(page);

    // Navigate to Billing & Payments via the top-nav link, human-style.
    await clickBillingAndPayments(page);
    await sleep(5000);
    await dismissEbillModal(page);
    await page.evaluate(installShadowHelpers);

    // Determine the list of accounts available for this login.
    const availableAccounts = await getAvailableAccounts(page);
    debug(`[${online_access_username}] Available accounts on login: ${JSON.stringify(availableAccounts)}`);

    // Work through each requested acct_num in our CSV list.
    for (const targetAcct of acct_nums) {
        const cleanTarget = String(targetAcct).replace(/\D/g, '');
        try {
            await ensureAccountSelected(page, cleanTarget, availableAccounts);
            await dismissEbillModal(page);
            await sleep(2000);
            await downloadCurrentBill(page, targetAcct, cleanTarget, online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${targetAcct}] Error: ${err.message}`);
            await savePuppeteerError({
                utility_company_scraper_id: SCRAPER_ID,
                online_access_username,
                acct_num: targetAcct,
                screenshots: browserHelper.screenshotLog,
            }, err);
        }
        await randomSleepDuration(debug, 3, 5);
    }
}

// ─── UI actions ─────────────────────────────────────────────────────────────

// Close the "enroll in eBill" popup if present.  It's the most common modal
// that appears after landing on an account page.
async function dismissEbillModal(page) {
    try {
        const closed = await page.evaluate(() => {
            const closeBtns = Array.from(document.querySelectorAll(
                'button[title="Close"].slds-float_right, button.slds-button_icon-bare.slds-float_right'
            ));
            let n = 0;
            for (const b of closeBtns) {
                if (b.offsetWidth > 0) { b.click(); n++; }
            }
            return n;
        });
        if (closed > 0) {
            debug(`Closed ${closed} popup modal(s)`);
            await sleep(1500);
        }
    } catch (e) { /* ignore */ }
}

// Click "Billing and Payments" in the top navigation, then the sub-link with
// href containing subtab=bp.  Falls back to direct navigation.
async function clickBillingAndPayments(page) {
    debug('Clicking "Billing and Payments" in top nav...');
    try {
        await page.evaluate(() => {
            const topNavLink = window.__deepQuery(el =>
                el.tagName === 'A' &&
                (el.innerText || '').trim().toLowerCase() === 'billing and payments'
            );
            if (topNavLink) topNavLink.click();
        });
        await sleep(1500);
        // Click the sub-item with href subtab=bp (most commonly "Account history")
        const navigated = await page.evaluate(() => {
            const sub = window.__deepQuery(el =>
                el.tagName === 'A' && (el.href || '').includes('subtab=bp') && el.offsetWidth > 0
            );
            if (sub) { sub.click(); return true; }
            return false;
        });
        if (!navigated) {
            debug('Subnav link not found — navigating directly to lastactiveaccountredirect');
            await page.goto('https://www.myentergy.com/s/lastactiveaccountredirect?subtab=bp', { waitUntil: 'networkidle2', timeout: 90000 }).catch(() => null);
        } else {
            await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 90000 }).catch(() => null);
        }
    } catch (e) {
        debug('clickBillingAndPayments error, falling back to direct nav:', e.message);
        await page.goto('https://www.myentergy.com/s/lastactiveaccountredirect?subtab=bp', { waitUntil: 'networkidle2', timeout: 90000 }).catch(() => null);
    }
    await page.evaluate(installShadowHelpers);
}

// Return info on the accounts visible in the account switcher, and what the
// current account is.
async function getAvailableAccounts(page) {
    return await page.evaluate(() => {
        const out = { current: null, items: [] };
        // Current account shown as a.slds-card__header-link text like "NAME : 208556100"
        const cur = window.__deepQuery(el => el.tagName === 'A' && el.classList.contains('slds-card__header-link'));
        if (cur) {
            const txt = (cur.textContent || '').trim();
            const m = txt.match(/:\s*(\d+)/);
            out.current = { text: txt, acctNum: m ? m[1] : null };
        }
        // URL also contains the current account number.
        const urlMatch = location.pathname.match(/\/s\/account\/[^\/]+\/(\d+)/);
        if (urlMatch) out.url_acctNum = urlMatch[1];
        return out;
    });
}

// Ensure the target account is selected on the page.  If the current account
// already matches, no-op.  Otherwise drive the "Switch Account" lightning-datatable UI.
//
// Picker UI structure (verified in Chrome 2026-04-13):
//   button.switchAccountButton  (text "Switch Account")  → opens picker modal
//   Inside modal, a lightning-datatable with rows:
//     tr[data-row-key-value="<SFID>"]
//       th[data-label="Account Number"][data-cell-value="<acctNum>"]
//       <lightning-primitive-cell-checkbox> (shadow root)
//           input[type="radio"][name="lgt-datatable-N-options"]
//   button (text "Confirm" / "Apply" / "Submit") to commit the selection.
async function ensureAccountSelected(page, targetClean, available) {
    const current = await page.evaluate(() => {
        const urlM = location.pathname.match(/\/s\/account\/[^\/]+\/(\d+)/);
        return urlM ? urlM[1] : null;
    });
    const strip = s => (s || '').replace(/^0+/, '');
    if (current && strip(current) === strip(targetClean)) {
        debug(`Account ${targetClean} is already selected.`);
        return;
    }
    debug(`Current account=${current}, target=${targetClean}. Opening Switch Account picker...`);

    // Click the "Switch Account" button (lives in the account card).
    const switcherOpened = await page.evaluate(() => {
        const byClass = window.__deepQuery(e => e.tagName === 'BUTTON' && e.classList.contains('switchAccountButton'));
        if (byClass) { byClass.click(); return 'class'; }
        const byText = window.__deepQuery(e => {
            if (e.tagName !== 'BUTTON' && e.tagName !== 'A') return false;
            const t = (e.innerText || e.textContent || '').trim().toLowerCase();
            return t === 'switch account';
        });
        if (byText) { byText.click(); return 'text'; }
        return null;
    });
    if (!switcherOpened) {
        throw new Error('Could not find "Switch Account" button to open picker.');
    }
    debug(`Opened switcher via ${switcherOpened}`);
    await sleep(2500);
    await page.evaluate(installShadowHelpers);

    // Wait for the datatable to render.
    const datatableReady = await waitFor(page, () => page.evaluate((target) => {
        const row = window.__deepQuery(el =>
            el.tagName === 'TH' &&
            el.getAttribute('data-label') === 'Account Number' &&
            el.getAttribute('data-cell-value') === target
        );
        return !!row;
    }, targetClean), 20000, 500);

    if (!datatableReady) {
        throw new Error(`Account ${targetClean} not found in Switch Account datatable.`);
    }

    // Click the radio input for the target account, piercing the nested
    // lightning-primitive-cell-checkbox shadow root.
    const radioClicked = await page.evaluate((target) => {
        // Find the TH cell with the account number, then walk up to its TR.
        const cell = window.__deepQuery(el =>
            el.tagName === 'TH' &&
            el.getAttribute('data-label') === 'Account Number' &&
            el.getAttribute('data-cell-value') === target
        );
        if (!cell) return { ok: false, reason: 'no-cell' };
        let row = cell;
        while (row && row.tagName !== 'TR') row = row.parentElement;
        if (!row) return { ok: false, reason: 'no-row' };

        // Walk the row's descendants including nested shadow roots looking for
        // the radio input.
        const stack = [row];
        let radio = null;
        while (stack.length && !radio) {
            const node = stack.pop();
            if (!node) continue;
            if (node.tagName === 'INPUT' && node.type === 'radio') { radio = node; break; }
            if (node.shadowRoot) stack.push(...node.shadowRoot.querySelectorAll('*'));
            if (node.children) stack.push(...node.children);
        }
        if (!radio) return { ok: false, reason: 'no-radio' };

        // Some LWC radios only respond to click on their label. Try click +
        // native setter + change event for maximum compatibility.
        try { radio.click(); } catch (e) { }
        try {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'checked').set;
            setter.call(radio, true);
            radio.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
            radio.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        } catch (e) { }

        // If there is a containing label, click it too (LWC datatables often
        // listen on the label's click rather than the raw input).
        let lbl = radio.parentElement;
        while (lbl && lbl.tagName !== 'LABEL') lbl = lbl.parentElement;
        if (lbl) { try { lbl.click(); } catch (e) { } }

        return { ok: true };
    }, targetClean);

    if (!radioClicked || !radioClicked.ok) {
        throw new Error(`Failed to click radio for ${targetClean}: ${radioClicked && radioClicked.reason}`);
    }
    debug(`Radio clicked for ${targetClean}.`);
    await sleep(1500);

    // Look for a confirm/apply/submit button inside the modal and click it.
    // Also accept a button whose text is just "OK".  If no explicit confirm
    // button exists, the URL may have already changed.
    const confirmClicked = await page.evaluate(() => {
        const modalBtns = window.__deepQueryAll(e => {
            if (e.tagName !== 'BUTTON') return false;
            const t = (e.innerText || e.textContent || '').trim().toLowerCase();
            return ['confirm', 'apply', 'submit', 'switch', 'ok', 'select', 'go'].includes(t);
        });
        // Prefer brand buttons (slds-button_brand) and visible buttons.
        const ranked = modalBtns.sort((a, b) => {
            const score = e => (e.className && e.className.includes('slds-button_brand') ? 0 : 1);
            return score(a) - score(b);
        });
        for (const b of ranked) {
            if (b.offsetWidth > 0 && !b.disabled) { b.click(); return (b.innerText || '').trim(); }
        }
        return null;
    });
    if (confirmClicked) debug(`Clicked confirm button: "${confirmClicked}"`);

    // Wait for URL to change to the target account.
    const switched = await waitFor(page, async () => {
        const ok = await page.evaluate((target) => {
            const m = location.pathname.match(/\/s\/account\/[^\/]+\/(\d+)/);
            if (!m) return false;
            const stripLeading = s => (s || '').replace(/^0+/, '');
            return stripLeading(m[1]) === stripLeading(target);
        }, targetClean);
        return ok;
    }, 30000, 1000);

    if (!switched) {
        // Direct navigation fallback.
        const userId = await page.evaluate(() => {
            const m = location.pathname.match(/\/s\/account\/([^\/]+)/);
            return m ? m[1] : null;
        });
        if (userId) {
            const paddedTarget = targetClean.padStart(12, '0');
            const url = `https://www.myentergy.com/s/account/${userId}/${paddedTarget}?subtab=bp`;
            debug(`Switch didn't stick, direct nav to ${url}`);
            await page.goto(url, { waitUntil: 'networkidle2', timeout: 90000 }).catch(() => null);
        } else {
            throw new Error(`Failed to switch to account ${targetClean}.`);
        }
    }
    await sleep(3000);
    await page.evaluate(installShadowHelpers);
}

// Download the PDF from "View Latest Bill Details" link.
async function downloadCurrentBill(page, acctNum, cleanAcctNum, username) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    // Make sure we are on the billing subtab so the billing history is in view.
    await page.evaluate(() => {
        const tabSelect = window.__deepQuery(el => el.tagName === 'SELECT' && el.classList.contains('slds-select'));
        if (tabSelect && tabSelect.value !== 'bp') {
            tabSelect.value = 'bp';
            tabSelect.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }).catch(() => null);
    await sleep(1500);

    // Extract bill date (e.g. most recent "Posted Date mm/dd/yyyy") from page text.
    const billDate = await extractBillDate(page);
    debug(`[${username}][${acctNum}] Bill date: ${billDate}`);

    // Grab the href from the "View Latest Bill Details" link (shadow DOM).
    const pdfHref = await page.evaluate(() => {
        const a = window.__deepQuery(el =>
            el.tagName === 'A' && (el.innerText || '').trim() === 'View Latest Bill Details'
        );
        return a ? (a.href || a.getAttribute('href')) : null;
    });

    if (!pdfHref) {
        throw new Error(`"View Latest Bill Details" link not found for account ${acctNum}`);
    }
    const fullUrl = pdfHref.startsWith('http') ? pdfHref : `https://www.myentergy.com${pdfHref}`;
    debug(`[${username}][${acctNum}] PDF link: ${fullUrl.substring(0, 80)}...`);

    const targetFileName = `${vendor}_${cleanAcctNum}_${billDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);

    // The CDI_ShowPDF endpoint returns an HTML Visualforce page whose inline
    // script contains a base64-encoded copy of the PDF (confirmed in Chrome).
    // Fetch that HTML, extract the base64 string, and save the PDF directly.
    const buf = await tryFetchPDFBuffer(page, fullUrl);
    if (buf && buf.length > 500) {
        await fs.writeFile(targetFilePath, buf);
        debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${buf.length} bytes)`);
    } else {
        throw new Error(`Failed to extract PDF bytes for account ${acctNum}`);
    }

    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
}

// ─── Helpers ────────────────────────────────────────────────────────────────

async function waitFor(page, predicate, timeoutMs = 60000, intervalMs = 1000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            if (await predicate()) return true;
        } catch (e) { /* ignore */ }
        await sleep(intervalMs);
    }
    return false;
}

async function waitForNewPDF(downloadPath, existingFiles, options = {}) {
    const { timeoutMs = 60000, checkIntervalMs = 500, stabilityThresholdMs = 2500 } = options;
    const deadline = Date.now() + timeoutMs;
    let lastSize = null;
    let lastSizeTime = null;
    let candidate = null;

    while (Date.now() < deadline) {
        const allFiles = await fs.readdir(downloadPath);
        const newPdf = allFiles.filter(f => /\.pdf$/i.test(f)).find(f => !existingFiles.has(f));
        const newCr = allFiles.filter(f => f.endsWith('.crdownload')).find(f => !existingFiles.has(f));
        if (newPdf) {
            const full = path.join(downloadPath, newPdf);
            const stat = await fs.stat(full);
            if (stat.size === 0) { await sleep(checkIntervalMs); continue; }
            if (candidate !== newPdf) { candidate = newPdf; lastSize = stat.size; lastSizeTime = Date.now(); }
            else if (stat.size !== lastSize) { lastSize = stat.size; lastSizeTime = Date.now(); }
            else if (Date.now() - lastSizeTime >= stabilityThresholdMs) {
                debug(`New PDF stabilized: ${newPdf} (${stat.size} bytes)`);
                return newPdf;
            }
        } else if (newCr) { candidate = null; lastSize = null; }
        await sleep(checkIntervalMs);
    }
    throw new Error('Timed out waiting for new PDF download');
}

async function tryFetchPDFBuffer(page, url) {
    try {
        const b64 = await page.evaluate(async (u) => {
            const resp = await fetch(u, { credentials: 'include' });
            if (!resp.ok) return null;
            const text = await resp.text();
            if (text.startsWith('%PDF')) {
                const enc = new TextEncoder();
                const bytes = enc.encode(text);
                let bin = '';
                const chunk = 0x8000;
                for (let i = 0; i < bytes.length; i += chunk) {
                    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
                }
                return btoa(bin);
            }
            let m = text.match(/base64String\s*=\s*"([A-Za-z0-9+\/=\r\n]+)"/);
            if (!m) m = text.match(/(JVBERi[A-Za-z0-9+\/=\r\n]{500,})/);
            if (!m) return null;
            return m[1].replace(/\s+/g, '');
        }, url);
        if (b64) {
            const buf = Buffer.from(b64, 'base64');
            if (buf.slice(0, 4).toString('ascii') === '%PDF') return buf;
            debug('tryFetchPDFBuffer: decoded bytes do not begin with %PDF');
            return buf;
        }
    } catch (e) {
        debug('tryFetchPDFBuffer failed:', e.message);
    }
    return null;
}

async function extractBillDate(page) {
    const dateStr = await page.evaluate(() => {
        const body = document.body.innerText || '';
        const postedMatches = body.match(/Posted Date\s*(\d{1,2}\/\d{1,2}\/\d{4})/g);
        if (postedMatches && postedMatches.length > 0) {
            const dates = postedMatches
                .map(m => m.replace(/Posted Date\s*/, ''))
                .map(d => {
                    const [mm, dd, yyyy] = d.split('/');
                    return { raw: d, sortable: yyyy + mm.padStart(2, '0') + dd.padStart(2, '0') };
                })
                .sort((a, b) => b.sortable.localeCompare(a.sortable));
            return dates[0].sortable;
        }
        const dueMatch = body.match(/Due (?:by|on)\s+(\w+\s+\d{1,2},?\s*\d{4})/i);
        if (dueMatch) {
            const d = new Date(dueMatch[1]);
            if (!isNaN(d.getTime())) {
                return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
            }
        }
        return null;
    });
    if (dateStr) return dateStr;
    const now = new Date();
    return now.getFullYear() + String(now.getMonth() + 1).padStart(2, '0') + String(now.getDate()).padStart(2, '0');
}

main();
