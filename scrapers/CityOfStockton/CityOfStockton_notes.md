# CityOfStockton scraper notes

## Portal
- Type: **Click2GovCX** (same family as CityOfStLouis / CityOfAmes).
- Entry: https://egov.stocktonca.gov/Click2GovCX/index.html
- Login link is in the upper-right; scraper accepts `a[href*="logonuser.html"]`, `a[title="Login"]`, or `a#loginLink`.

## Built from the CityOfAmes template
Click2GovCX may or may not include an image captcha depending on the city's configuration. To stay resilient, this scraper carries the full Ames toolkit — captcha solver, focus-proof form fill, email-2FA handler, and per-segment `normalizeAcctNum` — but `getCaptchaSolution` short-circuits to `null` when no captcha element is on the page, so the code path is inert on a captcha-free portal.

See `scrapers/CityOfAmes/CityOfAmes_notes.md` for the canonical writeup of each building block. This file only documents what's specific to Stockton.

## What's different from Ames
- **Portal URL**: `https://egov.stocktonca.gov/Click2GovCX/index.html`.
- **Utility company id**: `CITY_OF_STOCKTON_UTILITY_COMPANY_ID = 1880`.
- **Debug namespace**: `ep-scraper:cityofstockton`.
- **2FA sender filter**: `@stocktonca.gov,@stockton,stocktonca` — all placeholders, narrow on first real run.
- **scraperId**: placeholder `0`. Fill in the real id before first production run.

## Account formats
From `Click2Gov_account_data.csv` (utility_company_id = 1880):
- `000298331-000245126`
- `000277587-000212524`

Both are padded with leading zeros per segment. `normalizeAcctNum` strips those out before comparison, so the match still works if the portal shows either padded or unpadded versions.

## Captcha behaviour
The Ames captcha code path is present but guarded. At runtime:
1. `doLoginWithCaptcha` first waits for `document.readyState === 'complete'` and for any captcha image to finish decoding (or times out and continues).
2. `getCaptchaSolution` looks for `img[src*="captcha" i], img[alt*="captcha" i], img[id*="captcha" i]`. If none exist, it returns `null` without calling 2captcha.
3. `fillLoginFormNative` only writes into the captcha input if we actually got a solution — a `null` solution means the captcha input is left alone (or absent).

So if Stockton's live form has no captcha, the scraper quietly skips that whole branch. If the template ever adds one, the flow "just works" provided `TWO_CAPTCHA_API_KEY` is in `.env`.

## Quick smoke test (headful)
```
DEBUG=ep-scraper:* node scrapers/CityOfStockton/CityOfStockton-scrape-ongoing.js
```
Creds come from `getAccounts(1880, ...)` — the CSV shows both accounts on `utilities@energyprint.com` / `EnergyPrint1`, which is already in the DB.

## Still TODO
- Fill in real `scraperId` (currently `0`).
- Confirm 2FA sender filter on first run (if Stockton ever presents the 2FA challenge).
- Verify the two account numbers surface on the portal after login — if a different username owns them now, update `Click2Gov_account_data.csv`.
