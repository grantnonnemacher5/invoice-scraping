const SmarthubCoopScraper = require('../SmarthubCoopScraper');
const debug = require('debug')('ep-scraper:coserv');

const options = {
    vendor: 'CoServ', //  BarcElectric
    vendorDomain: 'coserv', // barcelectric
    utility_company_id: 674, // 1120
    scraperId: 9, // TODO update this
    debug: debug
}

const coservScraper = new SmarthubCoopScraper(options);
coservScraper.main();
