require("dotenv").config({path: '/sessions/keen-modest-ritchie/mnt/ScraperBuilder/invoice-scraping/.env'});
const debug = console.log;
const path = require('path');
const fs = require('fs').promises;
const puppeteer = require('puppeteer');

const LOGIN_URL = 'https://www.carrollecc.com/';
const BILLING_URL = 'https://myaccount.carrollecc.com/onlineportal/Billing-Payments';
const VIEW_BILL_URL = 'https://myaccount.carrollecc.com/onlineportal/DesktopModules/Customizations/ViewMyBill/ViewPdfBills.aspx?idx=0';

// Test with 2 accounts
const TEST_ACCOUNTS = ['6027165-001', '6027165-006'];
const USERNAME = '6027165005';
const PASSWORD = 'clearwater';
const DOWNLOAD_PATH = '/tmp/ccec_test_pdfs';

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function main() {
    await fs.mkdir(DOWNLOAD_PATH, { recursive: true });
    
    const browser = await puppeteer.launch({ headless: false, defaultViewport: { width: 1920, height: 1000 } });
    const context = await browser.createIncognitoBrowserContext();
    
    try {
        // Login
        debug('=== Logging in ===');
        const loginPage = await context.newPage();
        await loginPage.goto(LOGIN_URL, { waitUntil: 'networkidle2' });
        
        await loginPage.evaluate((u) => { document.getElementById('textUserName').value = u; }, USERNAME);
        await loginPage.evaluate((p) => { document.getElementById('textPassword').value = p; }, PASSWORD);
        
        const newPagePromise = new Promise(resolve => context.once('targetcreated', t => resolve(t.page())));
        await loginPage.evaluate(() => document.querySelector('form').submit());
        
        const portalPage = await newPagePromise;
        await portalPage.waitForSelector('#idviewall', { visible: true, timeout: 30000 });
        debug('Login OK - portal ready');
        
        // Navigate to billing
        await portalPage.goto(BILLING_URL, { waitUntil: 'networkidle2' });
        await sleep(2000);
        
        for (const acctNum of TEST_ACCOUNTS) {
            debug(`\n=== Account: ${acctNum} ===`);
            
            // Switch account
            await portalPage.evaluate((acct) => linksel(acct), acctNum);
            await portalPage.waitForFunction(
                (acct) => { const btn = document.getElementById('idviewall'); return btn && btn.textContent.includes(acct); },
                { timeout: 20000 }, acctNum
            );
            await sleep(2000);
            debug(`Switched to ${acctNum}`);
            
            // Get bill date
            const raw = await portalPage.evaluate(() => {
                const btns = Array.from(document.querySelectorAll('.toggle-heading'));
                const billBtn = btns.find(b => b.textContent.includes('Bill:'));
                return billBtn ? billBtn.textContent.trim() : null;
            });
            debug('Raw bill text:', raw);
            const match = raw?.match(/(\d{2})\/(\d{2})\/(\d{2})/);
            const billDate = match ? `20${match[3]}${match[1]}${match[2]}` : 'UNKNOWN';
            debug('Bill date:', billDate);
            
            // Open bill page & capture PDF URL
            const billPage = await context.newPage();
            let pdfUrl = null;
            const pdfPromise = new Promise((resolve, reject) => {
                const t = setTimeout(() => reject(new Error('PDF URL timeout')), 30000);
                billPage.on('request', req => {
                    if (req.url().includes('/PDFTEMP/') && req.url().endsWith('.pdf')) {
                        clearTimeout(t);
                        pdfUrl = req.url();
                        resolve(pdfUrl);
                    }
                });
            });
            
            await billPage.goto(VIEW_BILL_URL, { waitUntil: 'domcontentloaded' });
            await pdfPromise;
            debug('PDF URL captured:', pdfUrl.slice(-60));
            
            // Fetch PDF
            const base64 = await billPage.evaluate(async (url) => {
                const res = await fetch(url, { credentials: 'include' });
                const ab = await res.arrayBuffer();
                const bytes = new Uint8Array(ab);
                let binary = '';
                for (let i = 0; i < bytes.length; i += 8192)
                    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
                return btoa(binary);
            }, pdfUrl);
            
            const buffer = Buffer.from(base64, 'base64');
            const fileName = `CCEC_${acctNum}_${billDate}.pdf`;
            await fs.writeFile(path.join(DOWNLOAD_PATH, fileName), buffer);
            debug(`SAVED: ${fileName} (${buffer.length} bytes)`);
            
            await billPage.close();
            await sleep(2000);
        }
        
        debug('\n=== All accounts done ===');
        await fs.readdir(DOWNLOAD_PATH).then(files => debug('Files:', files));
        
    } finally {
        await browser.close();
    }
}

main().catch(e => { console.error('ERROR:', e); process.exit(1); });
