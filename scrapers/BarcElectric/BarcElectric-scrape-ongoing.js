const SmarthubCoopScraper = require('../SmarthubCoopScraper');
const debug = require('debug')('ep-scraper:barcelectric');

const options = {
    vendor: 'BarcElectric',
    vendorDomain: 'barcelectric',
    utility_company_id: 1120,
    scraperId: 1, // TODO update this
    debug: debug,
    accounts_filter: {dateThreshold: 24}
}

const barcelectric = new SmarthubCoopScraper(options);
barcelectric.main();
