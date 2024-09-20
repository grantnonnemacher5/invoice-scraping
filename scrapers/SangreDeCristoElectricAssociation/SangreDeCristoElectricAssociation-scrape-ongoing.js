const SmarthubCoopScraper = require('../SmarthubCoopScraper');
const debug = require('debug')('ep-scraper:sangredecristoelectricassociation');

const options = {
    vendor: 'SangreDeCristoElectricAssociation',
    vendorDomain: 'myelectric',
    utility_company_id: 1117,
    scraperId: 1, // TODO update this
    debug: debug
}

const SangreDeCristoElectricAssociation = new SmarthubCoopScraper(options);
SangreDeCristoElectricAssociation.main();
