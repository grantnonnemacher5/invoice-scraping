let puppeteer = require('puppeteer');
const _ = require('lodash');
const {
    randomSleepDuration,
    ensureFileIsSavedWithCorrectName,
    waitUntilFilesExist,
    askQuestion,
    sleep
} = require("../helpers/scraperHelpers");
const {saveLoginError} = require("../helpers/errorHelpers")
const usersAgents = require("../data/userAgents");
const path = require("path");
const fs = require("fs")
const http = require("http");
const https = require("https");

// Stream an HTTP(S) URL straight to disk via Node, following redirects.
// Used by BrowserHelper.downloadUrlToFile to bypass Chrome's PDF viewer +
// download pipeline for cases where the bill URL is exposed via window.open.
function streamUrlToFile(url, filePath, cookieHeader, userAgent) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const lib = u.protocol === 'https:' ? https : http;
        const headers = {};
        if (cookieHeader) headers.cookie = cookieHeader;
        if (userAgent) headers['user-agent'] = userAgent;
        lib.get(url, {headers}, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                streamUrlToFile(new URL(res.headers.location, url).href, filePath, cookieHeader, userAgent)
                    .then(resolve, reject);
                return;
            }
            if (res.statusCode !== 200) {
                reject(new Error(`HTTP ${res.statusCode} for ${url}`));
                return;
            }
            const file = fs.createWriteStream(filePath);
            res.pipe(file);
            file.on('finish', () => file.close(() => resolve(filePath)));
            file.on('error', reject);
        }).on('error', reject);
    });
}

class BrowserHelper {

    DEFAULT_LAUNCH_OPTIONS = {
        headless: true,
        executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    }

    constructor(launchOptions = {}) {
        if (process.env.NODE_ENV === "development") {
            this.DEFAULT_LAUNCH_OPTIONS = _.merge(this.DEFAULT_LAUNCH_OPTIONS, {
                args: [
                    '--no-sandbox', // required to run without root privileges in docker
                    '--disable-setuid-sandbox', // required to run without root privileges in docker
                    '--remote-debugging-port=9222', // debugging headless chrome
                    '--remote-debugging-address=0.0.0.0' // debugging headless chrome
                ]
            });
        }
        this.launchOptions = _.mergeWith(this.DEFAULT_LAUNCH_OPTIONS, launchOptions, (objValue, srcValue) => {
            if (_.isArray(objValue)) {
                return objValue.concat(srcValue);
            }
        });

        this.__debug = launchOptions.__debug || console.log
        this.__enablePageDebugging = launchOptions.__enablePageDebugging;
        this.__requiresRecaptchaSolver = launchOptions.__requiresRecaptchaSolver;
        this.__requiresStealth = launchOptions.__requiresStealth;
        // When true, swap in rebrowser-puppeteer (a pre-patched fork of puppeteer)
        // for the underlying engine. Closes the Runtime.Enable CDP leak that vanilla
        // puppeteer-extra-stealth does not patch — primary lever for Cloudflare bot mgmt.
        this.__useRebrowser = launchOptions.__useRebrowser;
        this.__isRecaptchaSolverEnabled = false;
        this.__isPuppeteerExtraEnabled = false;
        this.__isStealthEnabled = false;
        this.__waitForSelectorVisible = launchOptions.hasOwnProperty('__waitForSelectorVisible') ? launchOptions.__waitForSelectorVisible : true;
        this.__customUserAgent = launchOptions.__customUserAgent;
        this.__customLoginWaitOptions = launchOptions.__customLoginWaitOptions;
        this.__useDefaultUserAgent = launchOptions.__useDefaultUserAgent;
        this.__downloadPath = launchOptions.__downloadPath;
        this.__proxyUsername = launchOptions.__proxyUsername;
        this.__proxyPassword = launchOptions.__proxyPassword;
        this.baseError = {utility_company_scraper_id: launchOptions.scraperId}
        this.defaultNavigationTimeout = launchOptions.defaultNavigationTimeout || process.env.DEFAULT_NAVIGATION_TIMEOUT_IN_SECONDS * 1000; // 60 seconds,
        this.defaultTimeout = launchOptions.defaultTimeout || process.env.DEFAULT_TIMEOUT_IN_SECONDS * 1000; // 60 seconds,
        this.__postSubmitWaitOptions = launchOptions.__postSubmitWaitOptions || {waitUntil: 'networkidle0'};
        this.__clickUsingEvaluate = launchOptions.__clickUsingEvaluate;
        this.screenshotLog = []
        this.page = null;

        // setTimeout(_ => this.updateScreenshot(), 20000)
    }

    async updateScreenshot() {
        try {
            if (this.page) {
                const clip = { x: 0, y: 0, width: 1280, height: 2400 }
                const buffer = await this.page.screenshot({ fullPage: false, clip });
                if (this.screenshotLog.length > 10) this.screenshotLog.shift()
                this.screenshotLog.push(buffer)
            }
        } catch(e) {
            this.__debug("Failed to save screenshot", e)
        }
        setTimeout(_ => this.updateScreenshot(), 20000)
    }

    async getBrowserInstance() {
        if (!this.browser) {
            this.__debug("Launching the browser with launchOptions: ", JSON.stringify(_.omit(this.launchOptions, "__proxyPassword")));
            if (this.__requiresRecaptchaSolver) {
                puppeteer = await this.enableRecaptchaSolver();
            }
            if (this.__requiresStealth) {
                puppeteer = await this.enableStealth();
            }
            this.browser = await puppeteer.launch(this.launchOptions);
            if (this.__downloadPath) {
                await this._initBrowserDownloadTracking();
            }
        }
        return this.browser;
    }

    // Browser-level download tracking via CDP.
    //
    // Why: `Page.setDownloadBehavior` (the deprecated per-page method previously used
    // in getNewPage) is no longer reliable when puppeteer drives a native Chrome
    // install — downloads silently fall back to the OS default Downloads folder,
    // which is what bit us after switching from bundled chromium-for-testing to
    // native chrome. `Browser.setDownloadBehavior` is the supported successor, and
    // with `eventsEnabled: true` Chrome emits `Browser.downloadWillBegin` /
    // `Browser.downloadProgress` events we can wait on for true completion (no more
    // filesystem polling races on .crdownload files).
    async _initBrowserDownloadTracking() {
        this.__browserCdp = await this.browser.target().createCDPSession();
        // NOTE: this call applies to the DEFAULT browser context only. Incognito
        // contexts created later via createBrowserContext() do NOT inherit it
        // and will fall back to Chrome's default behavior (Save-As prompt under
        // native Chrome). _applyDownloadBehaviorToContext() handles those.
        await this.__browserCdp.send('Browser.setDownloadBehavior', {
            behavior: 'allow',
            downloadPath: this.__downloadPath,
            eventsEnabled: true,
        });
        this.__debug(`[downloads] default-context download behavior set: behavior=allow path=${this.__downloadPath}`);
        this.__pendingDownloads = new Map(); // guid -> { suggestedFilename, state, ... }
        this.__browserCdp.on('Browser.downloadWillBegin', (e) => {
            this.__debug(`[downloads] willBegin: guid=${e.guid} suggestedFilename=${e.suggestedFilename} url=${e.url}`);
            this.__pendingDownloads.set(e.guid, {
                suggestedFilename: e.suggestedFilename,
                url: e.url,
                state: 'inProgress',
            });
        });
        this.__browserCdp.on('Browser.downloadProgress', (e) => {
            const dl = this.__pendingDownloads.get(e.guid);
            if (!dl) return;
            dl.state = e.state;
            dl.totalBytes = e.totalBytes;
            dl.receivedBytes = e.receivedBytes;
            if (e.state !== 'inProgress') {
                this.__debug(`[downloads] progress terminal: guid=${e.guid} state=${e.state} received=${e.receivedBytes}/${e.totalBytes} suggestedFilename=${dl.suggestedFilename}`);
            }
        });
    }

    // Per-incognito-context download wiring.
    //
    // Why: Browser.setDownloadBehavior without a browserContextId binds only to
    // the default browser context. New incognito contexts (created per account
    // in getNewPage) get nothing — under native Chrome this surfaces as a
    // Save-As dialog because Chrome falls back to its default download UX. The
    // bundled chromium-for-testing build masked this by silently saving without
    // a prompt, so this only became visible after the executable switch.
    //
    // Re-uses the existing browser-level CDP session — events emitted for
    // downloads in any context still reach the listeners attached in
    // _initBrowserDownloadTracking, so we don't need a per-context session.
    async _applyDownloadBehaviorToContext(context) {
        if (!this.__browserCdp || !this.__downloadPath) {
            this.__debug(`[downloads] skipping context wiring (cdp=${!!this.__browserCdp} downloadPath=${this.__downloadPath})`);
            return;
        }
        const contextId = context && (context.id || context._id);
        if (!contextId) {
            this.__debug(`[downloads] no contextId on browser context — cannot apply behavior`);
            return;
        }
        try {
            await this.__browserCdp.send('Browser.setDownloadBehavior', {
                behavior: 'allow',
                browserContextId: contextId,
                downloadPath: this.__downloadPath,
                eventsEnabled: true,
            });
            this.__debug(`[downloads] context download behavior set: contextId=${contextId} path=${this.__downloadPath}`);
        } catch (e) {
            this.__debug(`[downloads] failed to set context download behavior: contextId=${contextId} err=${e.message}`);
        }
    }

    // Arm a one-shot listener that resolves with Chrome's suggestedFilename for
    // the next download to begin AND complete after this call. Must be invoked
    // BEFORE the click that triggers the download:
    //
    //   const downloadPromise = browserHelper.expectDownload();
    //   await browserHelper.elementClickUsingEvaluate(downloadLinkSelector);
    //   const fileName = await downloadPromise;
    expectDownload(timeoutMs = 120000) {
        if (!this.__browserCdp) {
            throw new Error('expectDownload requires __downloadPath to be set before launching the browser');
        }
        return new Promise((resolve, reject) => {
            let capturedGuid = null;
            let suggestedFilename = null;
            const onWillBegin = (e) => {
                if (capturedGuid) return; // first download wins
                capturedGuid = e.guid;
                suggestedFilename = e.suggestedFilename;
                this.__debug(`download started: guid=${e.guid} suggestedFilename=${e.suggestedFilename}`);
            };
            const onProgress = (e) => {
                if (e.guid !== capturedGuid) return;
                if (e.state === 'completed') {
                    cleanup();
                    this.__pendingDownloads.delete(capturedGuid);
                    resolve(suggestedFilename);
                } else if (e.state === 'canceled') {
                    cleanup();
                    this.__pendingDownloads.delete(capturedGuid);
                    reject(new Error(`Download canceled: ${suggestedFilename || capturedGuid}`));
                }
            };
            const cleanup = () => {
                this.__browserCdp.off('Browser.downloadWillBegin', onWillBegin);
                this.__browserCdp.off('Browser.downloadProgress', onProgress);
                clearTimeout(timer);
            };
            const timer = setTimeout(() => {
                cleanup();
                reject(new Error(capturedGuid
                    ? `Download did not complete within ${timeoutMs}ms (file=${suggestedFilename})`
                    : `Download did not start within ${timeoutMs}ms`));
            }, timeoutMs);
            this.__browserCdp.on('Browser.downloadWillBegin', onWillBegin);
            this.__browserCdp.on('Browser.downloadProgress', onProgress);
        });
    }

    // Run `triggerFn` (e.g. an anchor.click()) and capture the URL of the next
    // popup tab Chrome opens. Closes the popup immediately so Chrome doesn't
    // get a chance to render or download the PDF inside it.
    //
    // Why this and not a window.open wrapper: many sites trigger popups via
    // dynamically-created `<a target="_blank">` clicks rather than the
    // `window.open()` JS API. Those go straight through Chrome's navigation
    // stack and never touch the JS function, so a JS-side wrapper sees nothing.
    // `browser.on('targetcreated')` is the level above all that — it fires for
    // every new tab/popup Chrome creates regardless of mechanism.
    //
    // The popup target's `url()` reflects CDP TargetInfo.url, which Chrome
    // populates with the destination URL at target-creation time, so we can
    // read it before the popup actually navigates.
    //
    //   const billUrl = await browserHelper.captureNextPopupUrl(
    //       () => downloadAnchor.click()
    //   );
    //   await browserHelper.downloadUrlToFile(billUrl, 'invoice.pdf');
    async captureNextPopupUrl(triggerFn, {timeoutMs = 30000} = {}) {
        const browser = await this.getBrowserInstance();
        const knownIds = new Set(browser.targets().map(t => t._targetId));

        const popupPromise = new Promise((resolve, reject) => {
            let resolved = false;
            const cleanup = () => {
                browser.off('targetcreated', onTargetCreated);
                clearTimeout(timer);
            };
            const timer = setTimeout(() => {
                cleanup();
                if (!resolved) reject(new Error(`No popup URL captured within ${timeoutMs}ms`));
            }, timeoutMs);

            const onTargetCreated = async (target) => {
                if (resolved) return;
                if (target.type() !== 'page') return;
                if (knownIds.has(target._targetId)) return;

                const initialUrl = target.url();
                this.__debug(`[downloads] popup target opened: ${initialUrl || '(empty)'}`);

                // Fast path: target was created with the real URL (window.open(url))
                if (initialUrl && initialUrl !== 'about:blank') {
                    resolved = true;
                    cleanup();
                    try {
                        const p = await target.page();
                        if (p) await p.close();
                    } catch (_) {}
                    resolve(initialUrl);
                    return;
                }

                // Slow path: popup created blank, parent will set location later
                // (ConEdison pattern: `const w = window.open(); w.location = url;`).
                // Attach CDP to the popup and grab the URL from the first
                // Document-type request — fires BEFORE the PDF response arrives,
                // so we can close the popup before Chrome starts a download.
                try {
                    const popupPage = await target.page();
                    if (!popupPage) return;
                    const cdp = await popupPage.target().createCDPSession();
                    await cdp.send('Network.enable');
                    cdp.on('Network.requestWillBeSent', async (e) => {
                        if (resolved) return;
                        if (e.type !== 'Document') return;
                        const reqUrl = e.request && e.request.url;
                        if (!reqUrl || reqUrl === 'about:blank') return;
                        this.__debug(`[downloads] popup nav request: ${reqUrl}`);
                        resolved = true;
                        cleanup();
                        try { await popupPage.close(); } catch (_) {}
                        resolve(reqUrl);
                    });
                } catch (e) {
                    this.__debug(`[downloads] popup hook error: ${e.message}`);
                }
            };
            browser.on('targetcreated', onTargetCreated);
        });

        await triggerFn();
        return popupPromise;
    }

    // Stream a URL to disk via Node's HTTP stack. Follows redirects. Forwards
    // the page's cookies for the URL's origin so cookie-auth URLs work; for
    // SAS-tokened or otherwise self-authed URLs cookies are simply unused.
    //
    // Use with captureNextWindowOpen() to grab a PDF whose URL is exposed via
    // window.open. Avoids Chrome's PDF viewer + download events entirely — we
    // just stream the bytes directly. `filename` is resolved relative to
    // __downloadPath if not absolute.
    async downloadUrlToFile(url, filename, {forwardCookies = true, userAgent} = {}) {
        if (!this.__downloadPath && !path.isAbsolute(filename)) {
            throw new Error('downloadUrlToFile needs __downloadPath set or an absolute filename');
        }
        const filePath = path.isAbsolute(filename) ? filename : path.join(this.__downloadPath, filename);
        let cookieHeader = '';
        if (forwardCookies) {
            const page = await this.getPage();
            const cookies = await page.cookies(url);
            cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ');
        }
        const ua = userAgent || this.__customUserAgent;
        await streamUrlToFile(url, filePath, cookieHeader, ua);
        this.__debug(`[downloads] wrote ${filePath}`);
        return filePath;
    }

    // Rewrite matching responses so Chrome treats them as downloads instead of
    // rendering them in the built-in viewer.
    //
    // Why: under native Chrome, PDFs (Content-Type: application/pdf, no
    // Content-Disposition: attachment) are handed to the built-in PDF viewer
    // and Chrome never fires a download — `expectDownload` would just time out.
    // The `<a download>` attribute trick is ignored cross-origin, and there's
    // no launch flag that disables the viewer reliably without modifying the
    // user's profile preferences. The only durable workaround is to rewrite
    // the response headers on the wire via CDP Fetch domain.
    //
    // Per-page CDP — call after each new page is created (e.g. after login),
    // because each puppeteer page needs its own Fetch.enable session.
    //
    // Pass narrow `urlPatterns` when possible — `'*'` works but pauses every
    // response on the page at the response stage, which adds CDP roundtrips.
    async forceDownloadResponses({urlPatterns = ['*'], mimeTypes = ['application/pdf']} = {}) {
        const page = await this.getPage();
        const pageCdp = await page.target().createCDPSession();
        await pageCdp.send('Fetch.enable', {
            patterns: urlPatterns.map(urlPattern => ({urlPattern, requestStage: 'Response'}))
        });
        this.__debug(`[downloads] forceDownloadResponses armed: urlPatterns=${JSON.stringify(urlPatterns)} mimeTypes=${JSON.stringify(mimeTypes)}`);
        pageCdp.on('Fetch.requestPaused', async (event) => {
            const {requestId, responseHeaders = [], responseStatusCode, responseStatusText, request} = event;
            const url = request && request.url;
            const ctHeader = responseHeaders.find(h => h.name.toLowerCase() === 'content-type');
            const ctValue = ctHeader ? ctHeader.value : '';
            const cdHeader = responseHeaders.find(h => h.name.toLowerCase() === 'content-disposition');
            const cdValue = cdHeader ? cdHeader.value : '(none)';
            const shouldForce = mimeTypes.some(t => ctValue.toLowerCase().includes(t));
            this.__debug(`[downloads] paused: status=${responseStatusCode} phrase="${responseStatusText}" content-type="${ctValue}" content-disposition="${cdValue}" force=${shouldForce} url=${url}`);
            try {
                if (!shouldForce) {
                    await pageCdp.send('Fetch.continueResponse', {requestId});
                    return;
                }
                // Use Fetch.continueResponse with overridden headers rather than
                // Fetch.fulfillRequest. fulfillRequest requires us to re-supply
                // the body AND validates responseCode/responsePhrase strictly —
                // empty responsePhrase paired with a 200 (which is what Chrome
                // gives us for HTTP/2 responses) trips its "Invalid http status
                // code or phrase" check. continueResponse with responseHeaders
                // lets Chrome stream the original body and just swaps headers.
                const newHeaders = responseHeaders
                    .filter(h => h.name.toLowerCase() !== 'content-disposition')
                    .concat([{name: 'Content-Disposition', value: 'attachment'}]);
                // continueResponse requires responseCode alongside responseHeaders
                // when overriding ("Cannot override only status or headers, both
                // should be provided"). responsePhrase is optional and we omit it
                // because it is empty for HTTP/2 responses, which validation rejects.
                await pageCdp.send('Fetch.continueResponse', {
                    requestId,
                    responseCode: responseStatusCode,
                    responseHeaders: newHeaders,
                });
                this.__debug(`[downloads] rewrote Content-Disposition -> attachment for ${url}`);
            } catch (err) {
                this.__debug(`[downloads] continueResponse with rewrite failed: ${err.message} (url=${url} status=${responseStatusCode} phrase="${responseStatusText}" headers=${responseHeaders.length})`);
                try {
                    await pageCdp.send('Fetch.continueResponse', {requestId});
                    this.__debug(`[downloads] fallback plain continueResponse OK for ${url}`);
                } catch (e2) {
                    this.__debug(`[downloads] fallback continueResponse also failed: ${e2.message} (url=${url})`);
                }
            }
        });
        return pageCdp;
    }


    async closeCurrentContext() {
        if (this.page) {
            await this.page.browserContext().close();
            this.page = null;
            this.__debug("closed active context successfully")
        }
    }

    // helpful to get the same user agent for the same username and probably a different user agent for different usernames (to avoid using the same user agent for all users and so reduce chance of detection )
    getUserAgentForUsername(username) {
        const usernameInteger = username.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0);
        const index = usernameInteger % usersAgents.length;
        return usersAgents[index];
    }

    async getNewPage() {
        const browser = await this.getBrowserInstance();
        // puppeteer 22+ (used by rebrowser-puppeteer) renamed createIncognitoBrowserContext to createBrowserContext.
        // Keep both paths so this helper works on either engine.
        const context = await (browser.createBrowserContext
            ? browser.createBrowserContext()
            : browser.createIncognitoBrowserContext());
        // Wire download behavior for THIS context — see _applyDownloadBehaviorToContext.
        // Must happen before the first download in the context. Doing it pre-newPage
        // is safe and removes any race with a page-trigger fired right after open.
        await this._applyDownloadBehaviorToContext(context);
        this.page = await context.newPage();
        if (this.defaultNavigationTimeout) {
            this.page.setDefaultNavigationTimeout(this.defaultNavigationTimeout);
        }
        if (this.defaultTimeout) {
            this.page.setDefaultTimeout(this.defaultTimeout);
        }
        // NOTE: download path is configured via Browser.setDownloadBehavior — for the
        // default context in _initBrowserDownloadTracking() and for this incognito
        // context just above in _applyDownloadBehaviorToContext(). The previous
        // per-page Page.setDownloadBehavior call was dropped because that CDP method is
        // deprecated and silently no-ops on native Chrome under Puppeteer 22+, which is
        // what caused downloads to land in the OS Downloads folder.
        if (this.launchOptions.args && this.launchOptions.args.some((arg) => arg.includes('--proxy-server'))) {
            this.__debug("using proxy..", this.__proxyUsername, "*".repeat(this.__proxyPassword.length));
            await this.page.authenticate({
                username: this.__proxyUsername,
                password: this.__proxyPassword
            });
        }
        return this.page;
    }

    async getPage() { // get the page being used by the browser, or create a new one if none exists
        if (!this.page) {
            this.page = await this.getNewPage();
        }
        return this.page;
    }

    async closeBrowser() {
        if (this.browser) {
            try {
                await this.browser.close();
                this.__debug("browser closed successfully.")
            } catch (e) {
                this.__debug("failed to run closeBrowser as browser might be already closed");
                this.__debug(e)
            }
        }
        this.browser = null;
    }

    async debugCurrentPage(note, page) {
        if (!this.__enablePageDebugging) return;
        if (!this.page && !page) {
            return;
        }
        if (!page) {
            page = this.page;
        }
        // screenshot
        const buffer = await page.screenshot({type: 'jpeg', quality: 20, fullPage: true})
        const screenshot = `data:image/jpeg;base64,${buffer.toString('base64')}`;
        this.__debug(note, "screenshot", screenshot);
        // html
        const html = await page.content();
        this.__debug(note, "html", html);
    }

    async logIn(loginDetails, page) {
        if (!page) {
            page = await this.getPage();
        }

        // some websites check the integrity of the user agent set on the browser and the one generated via fingerprinting (window.navigator etc). So when we face such websites, we use the default user agent provided by puppeteer stealth plugin, which keeps them human like & consistent
        if (!this.__useDefaultUserAgent) {
            const userAgent = this.__customUserAgent || this.getUserAgentForUsername(loginDetails.online_access_username);
            this.__debug(loginDetails.online_access_username, "Logging in with user agent", userAgent);
            await page.setUserAgent(userAgent);
        }
        await page.goto(loginDetails.loginUrl, this.__customLoginWaitOptions);
        if (loginDetails.signInLinkSelector) {
            await randomSleepDuration(this.__debug, 5,10);
            await page.click(loginDetails.signInLinkSelector)
        }
        await randomSleepDuration(this.__debug, 5,10);
        await page.waitForSelector(loginDetails.usernameSelector, {
            visible: true,
            timeout: this.defaultNavigationTimeout
        });

        // possibility to accept and close cookies popup
        if (loginDetails.cookiesAcceptSelector) {
            const cookiesAcceptElement = await page.$(loginDetails.cookiesAcceptSelector);
            if (cookiesAcceptElement !== null && (await this.isElementIsVisible(cookiesAcceptElement))) {
                await this.elementClickUsingEvaluate(loginDetails.cookiesAcceptSelector);
                await randomSleepDuration(this.__debug);
                this.__debug("cookies popup accepted & closed");
            }
        }

        // possibility to remove custom form input attributes
        if (loginDetails.removeCustomAttribute) {
            await page.evaluate((selector, customAttribute) => {
                document.querySelector(selector)?.removeAttribute(customAttribute);
            }, loginDetails.removeCustomAttribute.selector, loginDetails.removeCustomAttribute.attribute);
        }

        await page.type(loginDetails.usernameSelector, loginDetails.online_access_username, {delay: 100});
        await randomSleepDuration(this.__debug);

        // for some companies, username & password are in separate pages, we should handle this as well
        const passwordElement = await page.$(loginDetails.passwordSelector);
        if (!(passwordElement !== null && (await this.isElementIsVisible(passwordElement)))) {
            const UsernameLoginSubmitSelector = Array.isArray(loginDetails.loginButtonSelector) ? loginDetails.loginButtonSelector[0] : loginDetails.loginButtonSelector
            this.__debug("password field does not exist, submitting login form with username only", UsernameLoginSubmitSelector);
            // password element does not exist, so we submit the username and wait for password element to appear
            if (this.__clickUsingEvaluate) {
                await this.elementClickUsingEvaluate(UsernameLoginSubmitSelector);
            } else {
                await page.click(UsernameLoginSubmitSelector)
            }
            this.__debug("submitted username form successfully");
            await randomSleepDuration(this.__debug);
            const selectors = [loginDetails.passwordSelector, loginDetails.badCredentialsSelector];
            if (loginDetails.selectPasswordAuth) {
                selectors.push(loginDetails.selectPasswordAuth);
            }
            await page.waitForSelector(selectors.join(), {
                visible: true,
                timeout: this.defaultNavigationTimeout
            });
            const badCredentialsElement = await page.$(loginDetails.badCredentialsSelector);
            if (badCredentialsElement !== null && (await this.isElementIsVisible(badCredentialsElement))) {
                const errorMessage = await badCredentialsElement.evaluate(element => element.textContent);
                throw new Error("Bad credentials | " + errorMessage);
            }
        }
        if (loginDetails.selectPasswordAuth && (await page.$(loginDetails.selectPasswordAuth))) {
            this.__debug("selectPasswordAuth exists..");
            await page.click(loginDetails.selectPasswordAuth);
            await page.waitForSelector(loginDetails.passwordSelector);
        }

        await page.type(loginDetails.passwordSelector, loginDetails.online_access_password, {delay: 150});
        await randomSleepDuration(this.__debug);
        if (loginDetails.submitDelay) {
            await sleep(loginDetails.submitDelay)
        }
        try {
            const loginButtonSelector = Array.isArray(loginDetails.loginButtonSelector) ? loginDetails.loginButtonSelector[1] : loginDetails.loginButtonSelector;
            await this.submitFormPromise(loginButtonSelector);
            await randomSleepDuration(this.__debug);
        } catch (e) {
            const debugMessage = `Failed to submit login form for ${loginDetails.online_access_username}`
            await this.debugCurrentPage(debugMessage);
            // for bad form entered data like invalid email format and also sometimes for wrong credentials, navigation is not triggered so we must handle these cases as well
            if (e.message.match(/navigation/i)) {
                const badFormEntrieErrors = loginDetails.invalidFormDataEntered ? await page.$(loginDetails.invalidFormDataEntered) : null;
                const badCredentialsElement = loginDetails.badCredentialsSelector ? await page.$(loginDetails.badCredentialsSelector) : null;
                if (await this.isElementIsVisible(badFormEntrieErrors)) {
                    this.__debug((await badFormEntrieErrors.evaluate(element => element.textContent)).trim());
                } else if (await this.isElementIsVisible(badCredentialsElement)) {
                    this.__debug((await badCredentialsElement.evaluate(element => element.textContent)).trim());
                }
            } else {
                this.__debug("Error", e);
                throw new Error(debugMessage);
            }
        }

        // wait for bad credentials selector or successfully logged in selector
        await page.waitForSelector(
            [
                loginDetails.badCredentialsSelector,
                loginDetails.loginSuccessSelector,
                loginDetails.securityQuestionSelector,
                loginDetails.twoFASelector
            ].filter((e) => !!e).join(), {visible: this.__waitForSelectorVisible, timeout: this.defaultNavigationTimeout});

        let badCredentialsElement = loginDetails.badCredentialsSelector ? await page.$(loginDetails.badCredentialsSelector) : null;
        let successfulLoginElement = loginDetails.loginSuccessSelector ? await page.$(loginDetails.loginSuccessSelector) : null;
        let badSecurityQuestionElement = loginDetails.badSecurityQuestionSelector ? await page.$(loginDetails.badSecurityQuestionSelector) : null;
        const securityQuestionElement = loginDetails.securityQuestionSelector ? await page.$(loginDetails.securityQuestionSelector) : null;
        let twoFAElement = loginDetails.twoFASelector ? await page.$(loginDetails.twoFASelector) : null;

        if (securityQuestionElement !== null && (await this.isElementIsVisible(securityQuestionElement))) {
            console.log("I see a security question....")
            await this.handleSecurityQuestion(securityQuestionElement, loginDetails);

            successfulLoginElement = loginDetails.loginSuccessSelector ? await page.$(loginDetails.loginSuccessSelector) : null;
            badSecurityQuestionElement = loginDetails.badSecurityQuestionSelector ? await page.$(loginDetails.badSecurityQuestionSelector) : null;
            badCredentialsElement = loginDetails.badCredentialsSelector ? await page.$(loginDetails.badCredentialsSelector) : null;
            twoFAElement = loginDetails.twoFASelector ? await page.$(loginDetails.twoFASelector) : null;

            // await page.type(loginDetails.passwordSelector, loginDetails.online_access_password, {delay: 150});
            // await page.type(loginDetails.securityQuestionSelector, "Olive")
            // await this.submitFormPromise(loginButtonSelector);
        }
        if (badCredentialsElement !== null && (await this.isElementIsVisible(badCredentialsElement))) {
            const errorMessage = await badCredentialsElement.evaluate(element => element.textContent);

            await saveLoginError( {...this.baseError, online_access_username: loginDetails.online_access_username}, {message: errorMessage})
            throw new Error("Bad credentials | " + errorMessage);
        }

        if (badSecurityQuestionElement !== null && (await this.isElementIsVisible(badSecurityQuestionElement))) {
            const errorMessage = await badSecurityQuestionElement.evaluate(element => element.textContent);
            await saveLoginError({
                ...this.baseError,
                online_access_username: loginDetails.online_access_username
            }, {message: errorMessage})
            throw new Error("Bad SecurityQuestionAnswer | " + errorMessage);
        }

        if (successfulLoginElement !== null && (await this.isElementIsVisible(successfulLoginElement))) {
            return this.__debug(loginDetails.online_access_username, "Successfully logged in");
        }

        if (twoFAElement !== null && (await this.isElementIsVisible(twoFAElement))) {
            const errorMessage = await twoFAElement.evaluate(element => element.textContent);
            throw new Error("Two factor |" + errorMessage);
        }
        throw new Error("Unknown error logging in");
    }

    async handleSecurityQuestion(securityQuestionElement, loginDetails) {

        const securityQuestion = await securityQuestionElement.evaluate(element => element.textContent);
        const question = securityQuestion.trim();
        this.__debug("Security question found:", question);

        let answer;
        if (loginDetails.online_access_security_question_answer) {
            answer = loginDetails.online_access_security_question_answer;
        } else {
            answer = await askQuestion(question);
        }

        await this.page.type(loginDetails.securityQuestionAnswerSelector, answer, {delay: 10});
        await this.page.click(loginDetails.securityQuestionSubmitSelector);
        await this.page.waitForSelector([loginDetails.loginSuccessSelector, loginDetails.badSecurityQuestionSelector].join(), {
            visible: true,
            timeout: this.defaultNavigationTimeout
        })
    }

    async isElementIsVisible(element, page) {
        // Check if the element is visible
        if (!element) return false;
        return await (page || this.page).evaluate(element => {
            return element.offsetWidth > 0 && element.offsetHeight > 0;
        }, element);
    }

    async elementClickUsingEvaluate(selector) {
        await this.page.evaluate((selector) => document.querySelector(selector)?.click(), selector)
    }

    async downloadAccountPDFBill(fullUrl, downloadedFileName, targetBillFileName) {

        this.__debug(`[downloads] downloadAccountPDFBill start: url=${fullUrl} expectFile=${targetBillFileName} fallbackFile=${downloadedFileName} downloadPath=${this.__downloadPath}`);

        // create an anchor and trigger a click on it
        await this.createAnchorAndTriggerAClick(fullUrl, targetBillFileName);

        // wait for download to finish
        // sometimes the downloaded attribute is ignored (different content-disposition header having a different name etc..) so we must check whether one of the files exists
        await waitUntilFilesExist(this.__downloadPath, [downloadedFileName, targetBillFileName]);

        // here at least one of the files must exist
        await ensureFileIsSavedWithCorrectName(this.__downloadPath, targetBillFileName, downloadedFileName);

        this.__debug(`[downloads] downloadAccountPDFBill done: file=${targetBillFileName}`);
    }

    async submitFormPromise(loginButtonSelector) {
        const promises = [
            this.page.waitForNavigation(this.__postSubmitWaitOptions)
        ]
        promises.push(this.__clickUsingEvaluate ? this.elementClickUsingEvaluate(loginButtonSelector) : this.page.click(loginButtonSelector))
        await Promise.all(promises);
    }

    async enableRecaptchaSolver() {
        if (this.__isRecaptchaSolverEnabled) {
            return;
        }
        if (!this.__isPuppeteerExtraEnabled) {
            // Honor __useRebrowser here too: the solver runs BEFORE enableStealth in
            // getBrowserInstance, so if we initialized plain puppeteer-extra now,
            // enableStealth would see __isPuppeteerExtraEnabled === true and skip its
            // rebrowser branch — silently dropping the engine swap. Pick the engine
            // once, here, when the solver is the first to initialize puppeteer-extra.
            if (this.__useRebrowser) {
                const { addExtra } = require('puppeteer-extra');
                puppeteer = addExtra(require('rebrowser-puppeteer'));
                this.__debug("Using rebrowser-puppeteer engine...");
            } else {
                puppeteer = require('puppeteer-extra');
            }
        }
        this.__isPuppeteerExtraEnabled = true;
        if (!process.env.TWO_CAPTCHA_API_KEY) {
            this.__debug("Recaptcha Solver is required but TWO_CAPTCHA_API_KEY env variable is not set! Please configure it");
            return puppeteer;
        }

        const RecaptchaPlugin = require('puppeteer-extra-plugin-recaptcha');
        puppeteer.use(
            RecaptchaPlugin({
                provider: {
                    id: '2captcha',
                    token: process.env.TWO_CAPTCHA_API_KEY
                },
                visualFeedback: true,
                throwOnError: false
            })
        )
        this.__debug("Enabled recaptcha solver...");
        this.__isRecaptchaSolverEnabled = true;
        return puppeteer;
    }

    async enableStealth() {
        if (this.__isStealthEnabled) {
            return;
        }
        this.__isStealthEnabled = true;
        if (!this.__isPuppeteerExtraEnabled) {
            if (this.__useRebrowser) {
                // Wrap rebrowser-puppeteer with puppeteer-extra so the stealth plugin still applies.
                // rebrowser-puppeteer additionally patches the Runtime.Enable CDP leak that vanilla
                // stealth misses — this is what modern Cloudflare bot mgmt keys on.
                const { addExtra } = require('puppeteer-extra');
                puppeteer = addExtra(require('rebrowser-puppeteer'));
                this.__debug("Using rebrowser-puppeteer engine...");
            } else {
                puppeteer = require('puppeteer-extra');
            }
        }
        this.__isPuppeteerExtraEnabled = true;
        const stealthPlugin = require('puppeteer-extra-plugin-stealth');
        puppeteer.use(stealthPlugin());
        this.__debug("Enabled stealth mode...");
        return puppeteer;
    }

    async getElementByTextContent(text, selector = '*') {
        const elements = await this.page.$$(selector);
        for (let i = 0; i < elements.length; i++) {
            const valueHandle = await elements[i].getProperty('innerText');
            const elementText = await valueHandle.jsonValue();
            if (elementText.includes(text)) {
                return elements[i];
            }
        }
        return null
    }

    async downloadHtmlBillAsPdf(invoiceElement, invoiceFinalFileName) {

        // set the viewport to a big enough size so that the whole page will be rendered
        await this.page.setViewport({width: 1920, height: 1080, deviceScaleFactor: 2});

        await sleep(5000)

        // screenshot the bill element and get the content as base64 image
        const invoiceImageBase64 = await invoiceElement.screenshot({encoding: "base64", type: "jpeg", quality: 100});
        const invoiceImageBase64FullUrl = `data:image/jpeg;base64,${invoiceImageBase64}`;
        if (this.__enablePageDebugging) {
            // this base 64 string is viewable in chrome by just copy/pasting it to the address bar
            this.__debug(`Invoice ${invoiceFinalFileName} image ${invoiceImageBase64FullUrl}`);
        }

        // lod the image into the browser
        await this.page.goto(invoiceImageBase64FullUrl, {waitUntil: 'networkidle0'});

        // get the dimensions of the image
        const scrollDimension = await this.page.evaluate(async () => {
            const img = document.querySelector('img');
            if (!img.complete) {
                await new Promise(r => img.addEventListener('load', r, {once: true}));
            }
            try { await img.decode(); } catch (_) {}
            return {
                width: img.naturalWidth,
                height: img.naturalHeight
            }
        })
        if (!scrollDimension.width || !scrollDimension.height) {
            throw new Error(`Invoice image failed to load (got ${scrollDimension.width}x${scrollDimension.height})`);
        }
        await this.page.setViewport({
            width: scrollDimension.width,
            height: scrollDimension.height,
            deviceScaleFactor: 2
        })
        await randomSleepDuration (console.log, 5,10)
        await this.page.pdf({
            path: path.join(this.__downloadPath, invoiceFinalFileName),
            width: scrollDimension.width,
            height: scrollDimension.height,
        });
    }

    async createAnchorAndTriggerAClick(fullUrl, targetBillFileName) {
        this.__debug(`[downloads] createAnchorAndTriggerAClick: url=${fullUrl} downloadAttr=${targetBillFileName}`);
        await this.page.evaluate((targetBillFileName, fullUrl) => {
            let link = document.querySelector("a#ep-pdf-getter");
            if (!link) {
                link = document.createElement("a");
                link.setAttribute('id', 'ep-pdf-getter');
            }
            link.setAttribute("href", fullUrl);
            if (targetBillFileName) {
                link.setAttribute('download', targetBillFileName);
            }
            link.click();
        }, targetBillFileName, fullUrl);
    }

  

    async clickAndBypassProtocolTimeoutErrorIfNeeded(selector) {
        try {
            await this.page.click(selector);
        } catch (e) {
            if (!e.message.includes("Input.dispatchMouseEvent timed out. Increase the 'protocolTimeout'")) {
                throw e;
            }
            this.__debug("Input.dispatchMouseEvent timed out. Increase the 'protocolTimeout' error was thrown and bypassed");
        }
    }

    async closeAboutBlankPages() {
        const pages = await this.page.browser().pages();
        await Promise.all(pages.map(async page => {
            if (page.url() === 'about:blank') {
                await page.close();
            }
        }));
    }
}


module.exports = BrowserHelper
