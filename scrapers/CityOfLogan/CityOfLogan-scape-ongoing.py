from playwright.sync_api import sync_playwright
from playwright.async_api import TimeoutError as PlaywrightTimeoutError
import time
from datetime import datetime
import os
import sys
script_dir = os.path.dirname(__file__) 
parent_dir = os.path.dirname(script_dir) 
grandparent_dir = os.path.dirname(parent_dir) 
helpers_dir = os.path.join(grandparent_dir, 'helpers')
sys.path.append(helpers_dir)
from get_creds_from_db import get_creds_from_db

def remove_last_slash(text):
    # Find the last occurrence of '/'
    slash_index = text.rfind('/')
    # If '/' is found, slice the string up to the last '/'
    if slash_index != -1:
        return text[:slash_index]
    # If '/' is not found, return the original string
    return text

def download_pdf(page ,url, download_path):
    # Navigate to the URL
    print("url")
    print(url)
    page.goto(url, timeout=120000)

    page.wait_for_load_state("networkidle")

    api_request_context = page.context.request

    response = api_request_context.get(url)

    body = response.body()

    with open(download_path, 'wb') as f:  # Use a binary file mode ('wb') to write the response as binary data
        f.write(body)
        print("Downloaded File:")
        print(download_path)

    # # Save the download
    # download.save_as(download_path)
    time.sleep(5)
    return

selectors = {
  # Login is now handled via account.municipalonlinepayments.com (new identity service as of early 2026)
  "loginUrl": "https://cityofloganut.municipalonlinepayments.com/cityofloganut/login?returnUrl=%2Fcityofloganut%2Futilities",
  "emailField": "#Email",
  "passwordField": "#Password",
  "submitButton": "[type='submit']",
  # Modal that appears on the site announcing the new identity service - must be dismissed
  "modalProceedLink": "a[href*='/cityofloganut/login'][href*='returnUrl']",
}

def dismiss_modal_if_present(page):
    """Dismiss the 'new identity service' announcement modal if it appears."""
    try:
        page.wait_for_selector(selectors["modalProceedLink"], timeout=5000)
        page.click(selectors["modalProceedLink"])
        # After clicking, we'll be redirected; wait for utilities page to load
        page.wait_for_selector("div.card-list", timeout=30000)
    except Exception:
        pass  # Modal not present, or already dismissed

def run(playwright, user, passw):
    browser = playwright.chromium.launch(headless=False)  # Set headless=False if you want to see the browser
    context = browser.new_context(accept_downloads=True)
    page = context.new_page()
    page.set_default_timeout(60000)

    try:
        # Navigate directly to the login URL (bypasses the modal on the main page).
        # This redirects to account.municipalonlinepayments.com — the new identity service.
        page.goto(selectors["loginUrl"], timeout=60000)
        page.wait_for_selector(selectors["emailField"], timeout=30000)

        # Fill in the username and password, and log in
        page.fill(selectors["emailField"], user)
        page.fill(selectors["passwordField"], passw)

        # Submit button selector updated for new login page on account.municipalonlinepayments.com
        page.click(selectors["submitButton"])
        time.sleep(10)

        page.goto('https://cityofloganut.municipalonlinepayments.com/cityofloganut/utilities', timeout=180000)
        # Dismiss the new identity service announcement modal if it appears
        dismiss_modal_if_present(page)
        page.wait_for_selector("div.card-list")

        # Extract account numbers and corresponding view bill links
        accounts = page.query_selector_all("div.card-list.show-desktop")
        print("Looking at card list")
        account_details = []
        # page.click('body > div > div.container-fluid > div > div > form > div:nth-child(4) > button')
        # page.wait_for_load_state('networkidle', timeout=30000)  # Replace time.sleep with reliable wait

        # page.goto('https://cityofloganut.municipalonlinepayments.com/cityofloganut/utilities', timeout=30000)
        # page.wait_for_selector('div.card-list', timeout=30000)

        # Extract account numbers and corresponding download URLs
        accounts = page.query_selector_all('div.card-list.show-desktop')
        print(f"Found {len(accounts)} accounts in card list")
        account_details = []
        page2 = context.new_page()

        for i in range(0, len(accounts)):
            print(f"Scraping account {i} of {len(accounts)}")
        # for i in range(1):
            try:
                # Requery accounts to ensure fresh handles after navigation
                accounts = page.query_selector_all('div.card-list.show-desktop')
                if i >= len(accounts):
                    print(f"Account index {i} out of range after requerying")
                    break
                account = accounts[i]

                # Extract account number
                account_number_element = account.query_selector('.forge-typography--heading2')
                if account_number_element:
                    account_number = account_number_element.inner_text()
                    print(f"Processing account number: {account_number}")
                else:
                    print(f"Account number element not found for index {i}")
                    continue

                # Click the forge-button to reveal the download URL
                forge_button = account.query_selector('forge-button')
                if forge_button:
                    print("Clicking button")
                    time.sleep(5)
                    forge_button.click()
                    print("Clicked, waiting for bill link")
                    time.sleep(25)
                    try:
                        page.wait_for_selector('a[href*="/cityofloganut/utilities/accounts/bill"]', timeout=30000)
                        print("I see the bill link")
                    except Exception as e:
                        print(f"Failed to find bill link for account at index {i}: {e}")
                        continue
                    
                else:
                    print(f"Forge button not found for account at index {i}")
                    continue

                # Extract the download URL (view bill link)
                view_bill_link_element = page.query_selector('a[href*="/cityofloganut/utilities/accounts/bill"]')
                print("I see the bill download link element")
                if view_bill_link_element:
                    view_bill_link = view_bill_link_element.get_attribute('href')
                    print(f"Download URL: {view_bill_link}")
                else:
                    print(f"Download URL not found for account at index {i}")
                    continue

                account_details.append({
                    'account_number': account_number,
                    'download_url': view_bill_link  # Corrected variable name; treated as download URL
                })
                bill_date = '20' + view_bill_link.split('-')[-1].split(".pdf")[0] # strip query string
                pdf_download_path = f"pdfs/CityOfLogan/CityOfLogan_{account_number}_{bill_date}.pdf"
                download_pdf(page2,f'https://cityofloganut.municipalonlinepayments.com{view_bill_link}', pdf_download_path)

            finally:
                max_retries = 3
                retry_delay = 5  # seconds
                for attempt in range(max_retries):
                    try:
                        # Navigate back to the utilities page for the next account
                        time.sleep(10)
                        page.goto('https://cityofloganut.municipalonlinepayments.com/cityofloganut/utilities', timeout=60000)
                        dismiss_modal_if_present(page)
                        page.wait_for_selector('div.card-list', timeout=60000)
                        break  # Success, exit retry loop
                    except PlaywrightTimeoutError as e:
                        if attempt == max_retries - 1:
                            print(f"Failed to navigate to utilities page after {max_retries} attempts")
                            raise  # Re-raise the last exception if all retries fail
                        print(f"Attempt {attempt + 1} failed, retrying in {retry_delay} seconds...")
                        time.sleep(retry_delay)
                        retry_delay *= 2  # Exponential backoff

        
        # loop thru all accs
        # for detail in account_details:

        #     #this logic will fail in 76 years
        #     bill_date = '20' + detail['download_url'].split('-')[-1].split(".pdf")[0] # strip query string
        #     print(bill_date)

        #     #first we get string without last path using that func i made
        #     # url_minus_date = remove_last_slash(detail['download_url'])
        #     # url_to_pdf = url_minus_date.replace('viewbill','bill') + '-' + bill_date + '.pdf'
        #     pdf_download_path = f"pdfs/CityOfLogan/CityOfLogan_{detail["account_number"]}_{bill_date}.pdf"
        #     # print(page2)
        #     download_pdf(page2,f'https://cityofloganut.municipalonlinepayments.com{detail['download_url']}', pdf_download_path)

    except Exception as e:
        print(f"An error occurred: {e}")
        # todo: record error
    finally:
        browser.close()

unique_accounts, acct_nums = get_creds_from_db(1438)
unique_accounts= unique_accounts
print(unique_accounts)
print(acct_nums)
creds = [{'username': item[0], 'password': item[1]} for item in unique_accounts if not all(char == '*' for char in item[0]) and not all(char == '*' for char in item[1])]

with sync_playwright() as playwright:
    for cred in creds:
        print(creds)
        run(playwright,cred['username'],cred['password'])