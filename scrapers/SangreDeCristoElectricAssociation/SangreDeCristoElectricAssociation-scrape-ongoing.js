const SmarthubCoopScraper = require('../SmarthubCoopScraper');
const debug = require('debug')('ep-scraper:sangredecristoelectricassociation');

const options = {
    vendor: 'SangreDeCristoElectricAssociation',
    vendorDomain: 'myelectric',
    utility_company_id: 1117,
    scraperId: 1, // TODO update this
    debug: debug,
    accounts_filter: {dateThreshold: 1}
}

const SangreDeCristoElectricAssociation = new SmarthubCoopScraper(options);
SangreDeCristoElectricAssociation.main();
