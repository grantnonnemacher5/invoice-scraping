# CityOfSiouxCity scraper notes

## Portal
- Type: **Click2GovCXP** (note the trailing P — *not* the same as CX).
- Entry: https://wood-egov.aspgov.com/Click2GovCXP/index.html
- Login link is in the upper-right; the scraper accepts `a[href*="logonuser.html"]`, `a[title="Login"]`, or `a#loginLink` to stay resilient.

## Built from the CityOfAmes template
The CXP login form has the same flavour of image captcha, the same focus-stealing autofocus, and the same optional email-2FA interstitial as Click2GovCX. So this scraper is a near-clone of CityOfAmes with the portal URL, utility_company_id, 2FA sender filter, and debug tag swapped.

All the deep logic (2captcha submit/poll loop, `fillLoginFormNative` native-setter form fill, `handleTwoFactorIfPresent`, per-segment `normalizeAcctNum`, `scrapeAccount` with single-page PDF download) is copy-for-copy the Ames behaviour. See `scrapers/CityOfAmes/CityOfAmes_notes.md` for the definitive explanation of each of those building blocks — this file only documents what's different.

## What's different from Ames
- **Portal URL**: `https://wood-egov.aspgov.com/Click2GovCXP/index.html` (vs. `ames-egov.aspgov.com/Click2GovCX/...`).
- **Utility company id**: `CITY_OF_SIOUX_CITY_UTILITY_COMPANY_ID = 179`.
- **Debug namespace**: `ep-scraper:cityofsiouxcity`.
- **2FA sender filter**: currently `@siouxcitylandfill.com,@sioux-city.org,@siouxcity` — all three are guesses. Narrow this to the actual From address on the first real 2FA run (grep the inbox JSON for the verification email).
- **scraperId**: placeholder `0`. The old file had `16` which was a copy/paste from StLouis; leaving that wrong will commit errors to `utility_company_scraper_id`. Fill in the real id before the first production run.

## Account formats
From `Click2Gov_account_data.csv` (utility_company_id = 179):
- `74020-18945`
- `74020-1003068`
- `40170-1011974`
- `40170-1000198`

All four are already unpadded, so `normalizeAcctNum` is a no-op on them. It stays in place in case the portal ever surfaces padded versions — this way we'd still match without a code change.

## Multi-sender 2FA filter
Unlike Ames, `pollInboxForTwoFactorCode` here splits `twoFactorSenderFilter` on commas so we can probe multiple candidate sender domains in parallel. Once the real sender is confirmed, tighten the filter to a single entry — keeping the comma list adds false-positive risk (e.g. a marketing email from `@siouxcity` would match).

## Quick smoke test (headful)
```
DEBUG=ep-scraper:* node scrapers/CityOfSiouxCity/CityOfSiouxCity-scrape-ongoing.js
```
Creds are pulled via `getAccounts(179, ...)` — the CSV shows all four accounts are on `utilities@energyprint.com` / `EnergyPrint1`, which is already in the DB.

## Still TODO
- Fill in real `scraperId` (currently `0`).
- Confirm 2FA sender filter on first run and narrow to a single domain.
- Confirm the portal's "Select Account" and "view latest bill" selectors work as-is on the CXP template; the selector strings are deliberately loose (two alternatives each, joined by a comma) so a minor template drift shouldn't break them. If a real run lands on a page where the loose selectors miss, tighten them here.
