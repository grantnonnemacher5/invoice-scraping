from playwright.sync_api import sync_playwright
import time
import time
import os
import sys
import shutil
from datetime import datetime
script_dir = os.path.dirname(__file__)  # Gets the directory where the script is located
parent_dir = os.path.dirname(script_dir)  # Gets the parent directory (scrapers)
grandparent_dir = os.path.dirname(parent_dir)  # Gets the grandparent directory (invoice-scraping)
helpers_dir = os.path.join(grandparent_dir, 'helpers')  # Path to the helpers directory
sys.path.append(helpers_dir)
from get_creds_from_db import get_creds_from_db
def run(playwright, user, passw):
    browser = playwright.chromium.launch(headless=False)  # Set headless=False if you want to see the browser
    context = browser.new_context()

    # Set default timeout for the browser context (in milliseconds)
    context.set_default_timeout(100000)  # 30 seconds

    page = context.new_page()
    page = browser.new_page()

    # Navigate to the login page
    page.goto('https://my.xcelenergy.com/MyAccount/XE_Login')
    time.sleep(30)
    page.wait_for_selector("#gigya-loginID-18682410354408050")
    # Fill in the username and password
    page.fill('#gigya-loginID-18682410354408050', user)
    page.fill('#gigya-password-77105095086979630', passw)

    # Click the login button
    page.click('#gigya-login-form > div:nth-child(1) > div.gigya-composite-control.gigya-composite-control-submit.sign-in-btn > input')
    time.sleep(5)
    # Wait for navigation after the login (if necessary)
    page.wait_for_load_state('networkidle')
    page.goto('https://my.xcelenergy.com/MyAccount/s/profile/billing-accounts-view')
    page.wait_for_load_state('networkidle')

    time.sleep(5)

    page.wait_for_selector('table')

    # Extracting account numbers
    account_rows = page.query_selector_all("tbody tr")
    account_numbas = []
    for row in account_rows:
        account_number = row.query_selector("td[data-col-key-value='accountNumber-text-2']").inner_text()
        account_numbas.append(account_number)
        print(f"Account Number: {account_number}")

    for account in account_numbas:
        account_rows = page.query_selector_all("tbody tr")
        for row in account_rows:
            if row.query_selector("td[data-col-key-value='accountNumber-text-2']").inner_text() == account:
                # Click the radio button in the same row
                row.query_selector(".slds-radio_faux").click()

                # Assuming navigation to a new page happens, wait for it
                page.wait_for_load_state('networkidle')
                time.sleep(10)
                page.goto('https://my.xcelenergy.com/MyAccount/s/billing-and-payment')
                time.sleep(15)

                tr_elements = page.query_selector_all('tr')
                found = False
                # Iterate through each tr element
                for tr in tr_elements:

                    # Select all th and td elements within this tr
                    cell_elements = tr.query_selector_all('th, td')

                    # Check the inner text of each cell element
                    for cell in cell_elements:
                        if 'Download PDF' in cell.inner_text():
                            print("'Download PDF' found!")

                            date_element = tr.query_selector('th[data-label="Date"] lightning-formatted-date-time')
                            date_text = date_element.inner_text() if date_element else 'Date not found'
                            date_object = datetime.strptime(date_text, '%b %d, %Y')
                            formatted_date = date_object.strftime('%Y%m%d')

                            cell_text = cell.inner_text()
                            invonumber = cell_text.split(',')[1].strip()

                            submit_button = cell.query_selector('button[type="button"]')  # pdf download button

                            if submit_button:
                                with page.expect_download() as download_info:
                                    submit_button.click()

                                download = download_info.value

                                # Save the download to a specific path
                                download_path = 'pdfs/XcelEnergy'
                                new_filename = f'XcelEnergy_{account}_{formatted_date}_{invonumber}.pdf'
                                filepath = download.path()
                                new_path = os.path.join(download_path, new_filename)
                                shutil.move(filepath, new_path)
                                print(f"Download saved to: {new_path}")
                                time.sleep(20)
                                found = True
                                print("Submit button clicked.")
                                break
                            else:
                                print("No submit button found in the cell.")
                                break
                    if found:
                        break
                if not found:
                    print("'Download PDF' not found.")

                # Navigate back to the original page
                page.goto("https://my.xcelenergy.com/MyAccount/s/profile/billing-accounts-view")
                time.sleep(15)
                break


    browser.close()

unique_accounts, acct_nums = get_creds_from_db(4)
print(unique_accounts)
creds = [{'username': item[0], 'password': item[1]} for item in unique_accounts if not all(char == '*' for char in item[0]) and not all(char == '*' for char in item[1])]
print(creds[8:-1])
creds = creds[8:-1]
# creds = [{"username": os.getenv("EP_XCEL_USERNAME"), "password": os.getenv("EP_XCEL_PASSWORD")}]
with sync_playwright() as playwright:
    for cred in creds:
        print(cred)
        run(playwright,cred['username'],cred['password'])


