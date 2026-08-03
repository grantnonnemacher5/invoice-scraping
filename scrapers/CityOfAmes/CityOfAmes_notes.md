# CityOfAmes scraper notes

## Portal
- Type: **Click2GovCX** (same family as `CityOfStLouis`, *not* CXP).
- Entry: https://ames-egov.aspgov.com/Click2GovCX/index.html
- Login link is in the upper-right; the scraper accepts `a[href*="logonuser.html"]`, `a[title="Login"]`, or `a#loginLink` to stay resilient.

## Login captcha
- The login form carries a **primitive image captcha** (warped letters + digits).
- Solved via **2captcha /in.php?method=base64**:
  1. Element screenshot of the captcha `<img>` (base64 PNG).
  2. POST to `https://2captcha.com/in.php` with `method=base64`.
  3. Poll `https://2captcha.com/res.php` every 5s, up to 90s.
  4. The answer + username + password are all written to the DOM in a single `page.evaluate` using `HTMLInputElement.prototype.value`'s native setter (see `fillLoginFormNative`). See the **focus-stealing** note below for why we don't use `page.type()`.
- Requires `TWO_CAPTCHA_API_KEY` in `.env`.
- If the key is missing, the scraper falls back to a **headful manual pause**: it waits on stdin so you can type the captcha yourself, click login, then press Enter in the terminal.

### Focus-stealing on the login form (fixed)
The captcha `<input>` has `autofocus` and takes `document.activeElement` while the image is still decoding. A naïve `page.type(emailSelector, ...)` races with that autofocus and keystrokes end up interleaving into the captcha input. The fix:
1. Wait for `document.readyState === 'complete'` **and** for the captcha image's `naturalWidth > 0`.
2. Solve the captcha first, then call `fillLoginFormNative` which sets all three fields via `Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v)` and dispatches `input`/`change` events.
3. `document.activeElement.blur()` before the click submit so the form's pattern validators don't clobber anything.

### Selectors
The scraper uses deliberately loose selectors:
- captcha image: `img[src*="captcha" i], img[alt*="captcha" i], img[id*="captcha" i]`
- captcha input: `input[name*="captcha" i], input[id*="captcha" i]`

If either returns `null`, the login proceeds as if there's no captcha (and likely fails). Tighten these in `loginDetails.captchaImageSelector` / `captchaInputSelector` once the live page is inspected.

## Optional email 2FA (handled automatically)
Click2Gov sometimes injects a second challenge screen after login: a 6-digit code emailed to the account-on-file. Detection + handling:
- Detection: `input[name="email.validationKey"]` present on page after credential submit.
- **We do NOT use `a[href*="logoffuser.html?"]` as a login-success marker** — the 2FA page also renders that anchor in its header, which would false-positive. Success is instead confirmed by waiting for `a[title="Select Account"]` to appear on the post-login landing page.
- Code retrieval (`pollInboxForTwoFactorCode`):
  - Reads `inbox-utilities_energyprint_com.json` at the ScraperBuilder root (three levels up from the scraper file). The inbox JSON is populated by the external mail poller described in `instruction.md`.
  - Polls every 6 s, up to 120 s.
  - Filters by sender containing `@cityofames.org` and `receivedDateTime >= now - 30s` (small grace for clock drift).
  - Parses the first `\b\d{6}\b` from `subject + bodyText`.
  - Tolerates mid-write JSON reads (catches parse errors and retries).
- Submission: fills the code via the same native-setter pattern, checks `#bypassMultifactor` if present, and clicks `#submitButton`. If the challenge form remains on screen after the submit, we throw with the text of `.alert.alert-danger`.
- Change the inbox filename / sender filter in `loginDetails.twoFactorInboxFile` / `twoFactorSenderFilter` if the mailbox changes.

## Account selection with leading zeros
- Account source is the DB: `getAccounts(CITY_OF_AMES_UTILITY_COMPANY_ID, {dateThreshold: 28})`.
- We iterate `uniqueAccounts` and for each login we filter the portal's account table against that login's own `account.acct_nums` (per-login, **not** the global flat `acctNums`).
- `normalizeAcctNum` strips leading zeros **per hyphen-separated segment** (trimmed whitespace included). Examples:
  - `000000507-000000616` → `507-616`
  - `000000507-000041856` → `507-41856`
  - `0000` → `0`
  A plain `.replace(/^0+/, '')` would leave the second segment padded, which is why we `.split('-')` first.
- Match is equality on the normalized values plus a double-`endsWith` for extra forgiveness.

## Latest bill + PDF
- After opening an account's detail page we click the "view your last bill by clicking **here**" link in the inline paragraph. On the Ames template the anchor has `title="latest bill"` AND `href` into `/Click2GovCX/billingdetail.html`, so the combined selector `a[title="latest bill"], p a[href*="billingdetail.html"]` works without modification.
- Bill date is parsed by scanning `#contentPanel` (and any `.labelRow`/`.dataRow` descendants) for `Bill Date: MM/DD/YYYY` and formatted as `YYYYMMDD` for the filename. Ames renders this inline in the content panel (no `.labelRow` wrappers on this template) so the panel-text fallback path is the one that fires.
- PDF is saved via `browserHelper.downloadHtmlBillAsPdf(invoiceElement, ...)`. That helper screenshots the element and writes a **single-page PDF** sized to the screenshot — no page breaks, preserves the portal's rendered formatting.
- Final filename: `CityOfAmes_{acctNum}_{YYYYMMDD}.pdf` under `pdfs/CityOfAmes/`.

## Still TODO (fill in before production run)
- `customPuppeteerLaunchOptions.scraperId` — currently `0`, placeholder.
- `CITY_OF_AMES_UTILITY_COMPANY_ID` is set to `751`; confirm that's correct for `utility_accounts.utility_company_id` in the DB.

## Quick smoke test (headful)
```
# from the invoice-scraping root
DEBUG=ep-scraper:* node scrapers/CityOfAmes/CityOfAmes-scrape-ongoing.js
```
Provided creds for initial testing: `utilities@energyprint.com` / `EnergyPrint1` — these live in the DB already, so the scraper will find them via `getAccounts()` once the utility_company_id is set.
