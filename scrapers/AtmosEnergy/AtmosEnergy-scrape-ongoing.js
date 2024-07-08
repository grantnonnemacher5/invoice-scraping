require("dotenv").config()
const fs = require('fs').promises;
const {formatDateToYYYYMMDD} = require("../../helpers/dateHelpers")
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const {sleep, getAccounts} = require("../../helpers/scraperHelpers")

const {deleteFileIfExists, waitUntilFilesExist} = require("../../helpers/scraperHelpers")
const puppeteer = require('puppeteer');
const { saveLoginError, savePuppeteerError } = require("../../helpers/errorHelpers");

const SUMMARY_ACCOUNTS = ["fr5300"]

async function main() {
    try {

    
    console.log("starting to scrape Atmos Energy")

    const {uniqueAccounts, acctNums} = await getAccounts(44)
    
    console.log(acctNums)
    
    for (let i in uniqueAccounts) {
        await deleteFileIfExists("pdfs/my.pdf")
        let account = uniqueAccounts[i]
        let {online_access_username, online_access_password, acct_num} = account
        const baseError = {
            utility_company_scraper_id: 3,
            online_access_username,
        }
        
        console.log("Starting to scrape login: ", online_access_username)

        const browser = await puppeteer.launch({ 
            headless: false,
            defaultViewport: null,
            userDataDir: `${process.cwd()}\\chrome-data-dir`,
            args: ['--profile=Default --user-agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36"']
        });
        try {

            console.log("Starting to scrape login: ", online_access_username)


            const page = await browser.newPage();

            page.setDefaultTimeout(120000)
                
            await page.goto('https://www.atmosenergy.com/accountcenter/logon/login.html')
            await page.waitForSelector("#username")


            await page.type('#username', online_access_username); 
            await page.type('#password', online_access_password); 
            const navigationPromise = page.waitForNavigation();

            console.log("logging in...")
            await page.click('#authenticate_button_Login')
            await navigationPromise;
            let accountLinks;
            try {
                await navigationPromise;
                
                console.log("looking for accountLinks...")
                accountLinks = await page.$$eval("a.btnCommon.btnCompact", anchors => {
                    return [...new Set(anchors.map(anchor => anchor.href).filter(href => /singleAccount/.test(href)))];
                });
            } catch(e) {
                await saveLoginError(baseError, e)
            }

            accountLinks = accountLinks.filter(link => acctNums.find(num => link.includes(num)))

            console.log(accountLinks)

            if (!accountLinks.length) {
                accountLinks.push(page.url())
            }

            for (let i = 0 ; i < accountLinks.length ; i++) {
                const billLinkTitle = 'View All Bills'; 
                
                accountLink = accountLinks[i]
                const params = new URLSearchParams(new URL(accountLink).search);
                const acctNum = params.get('accountNumber');

                console.log("Navigating to account page: ", acctNum)
                let accountNavigationPromise = page.waitForNavigation({timeout: 300000});
                await page.goto(accountLink)
                await accountNavigationPromise;
                let billNavigationPromise = page.waitForNavigation({timeout: 300000})
                await page.click(`a[title="${billLinkTitle}"]`)
                await billNavigationPromise;
                
                const pdfLinks = await page.$$(".viewPdf a");
                if (acctNums.includes(acctNum) || !acctNum) {
                    console.log("Looking for bill ", acctNum)
                    if (pdfLinks[0]) {
                        console.log("Bill link found, downloading bill... ", acctNum)
                        const dueDate = await page.evaluate(() => {
                            const aTag = document.querySelector('.viewPdf a');
                            if (aTag) {
                                const firstTd = aTag.closest('tr').children[0];
                                return firstTd.textContent;
                            }
                        });

                        await sleep(2000)
                        await pdfLinks[0].click()
                        await sleep(5000)
                        try {
                            await waitUntilFilesExist("pdfs/", ["my.pdf"], undefined, 60000)
                            const newFileName = `pdfs/AtmosEnergy/AtmosEnergy-${SUMMARY_ACCOUNTS.includes(online_access_username) ? online_access_username : (acctNum || acct_num || online_access_username)}-${formatDateToYYYYMMDD(dueDate)}.pdf`
                            await fs.rename("pdfs/my.pdf", newFileName)
                        } catch(e) {
                            console.log("file not found for ", acctNum)
                        }
                    }
                }

                await sleep(4000)
            }
            const logoutPromise = page.waitForNavigation({timeout: 300000});
            page.click(".logoutBtn a")
            console.log("logging out...")
            await logoutPromise;
            await sleep(5000)
        } catch(e) {
            console.log("Error scraping account,", account)
            await savePuppeteerError(baseError, e)
        } finally {
            console.log("closing browser... ")
            await browser.close();

        }
    }

    process.exit()
    } catch(e) {
        console.log(e)
    }
}



main()
