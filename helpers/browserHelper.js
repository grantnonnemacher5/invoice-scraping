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

class BrowserHelper {

    DEFAULT_LAUNCH_OPTIONS = {
        headless: true,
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

        setTimeout(_ => this.updateScreenshot(), 20000)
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
        }
        return this.browser;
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
        const context = await browser.createIncognitoBrowserContext();
        this.page = await context.newPage();
        if (this.defaultNavigationTimeout) {
            this.page.setDefaultNavigationTimeout(this.defaultNavigationTimeout);
        }
        if (this.defaultTimeout) {
            this.page.setDefaultTimeout(this.defaultTimeout);
        }
        if (this.__downloadPath) {
            await this.page._client().send("Page.setDownloadBehavior", {
                behavior: "allow",
                downloadPath: this.__downloadPath,
            })
        }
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

        // create an anchor and trigger a click on it
        await this.createAnchorAndTriggerAClick(fullUrl, targetBillFileName);

        // wait for download to finish
        // sometimes the downloaded attribute is ignored (different content-disposition header having a different name etc..) so we must check whether one of the files exists
        await waitUntilFilesExist(this.__downloadPath, [downloadedFileName, targetBillFileName]);



        // here at least one of the files must exist
        await ensureFileIsSavedWithCorrectName(this.__downloadPath, targetBillFileName, downloadedFileName);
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
            puppeteer = require('puppeteer-extra');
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
            puppeteer = require('puppeteer-extra');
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
        const scrollDimension = await this.page.evaluate(() => {
            return {
                width: document.querySelector('img').width,
                height: document.querySelector('img').height
            }
        })
        // set the viewport to the same size as the image to get rid of the left & right background being added to the final pdf
        await this.page.setViewport({
            width: scrollDimension.width,
            height: scrollDimension.height,
            deviceScaleFactor: 2
        })
        await randomSleepDuration (console.log, 5,10)
        // save the page as pdf with the same size as the image so we will have a single page pdf, without page breaks
        await this.page.pdf({
            path: path.join(this.__downloadPath, invoiceFinalFileName),
            width: scrollDimension.width,
            height: scrollDimension.height,
        });
    }

    async createAnchorAndTriggerAClick(fullUrl, targetBillFileName) {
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
