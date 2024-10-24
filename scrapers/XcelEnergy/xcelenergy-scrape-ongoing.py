from playwright.sync_api import sync_playwright
import time
import time
import os
import sys
import shutil
from datetime import datetime
helpers_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(__file__))), 'helpers')
sys.path.append(helpers_dir)
from get_creds_from_db import get_creds_from_db

def expand_account_rows(page):
    display_more_button_selector = "button[Name='Display More']:not([disabled])"
    for i in range(1,5):
        if page.is_visible(display_more_button_selector):
            print("clicking button")
            page.click(display_more_button_selector)

def run(playwright, user, passw):
    browser = playwright.chromium.launch(headless=False)  # Set headless=False if you want to see the browser
    context = browser.new_context()

    # Set default timeout for the browser context (in milliseconds)
    context.set_default_timeout(100000)  # 30 seconds

    page = context.new_page()
    page = browser.new_page()

    try:
        # Navigate to the login page
        page.goto('https://my.xcelenergy.com/MyAccount/XE_Login')
        time.sleep(10)
        page.wait_for_selector("#gigya-loginID-18682410354408050")
        # Fill in the username and password
        page.fill('#gigya-loginID-18682410354408050', user)
        page.fill('#gigya-password-77105095086979630', passw)

        # Click the login button
        page.click('#gigya-login-form > div:nth-child(1) > div.gigya-composite-control.gigya-composite-control-submit.sign-in-btn > input')
        time.sleep(3)
        # Wait for navigation after the login (if necessary)
        page.wait_for_load_state('networkidle')
        page.goto('https://my.xcelenergy.com/MyAccount/s/profile/billing-accounts-view')
        page.wait_for_load_state('networkidle')

        time.sleep(3)

        page.wait_for_selector('table')

        # Extracting account numbers
        # click the extend button if available
        expand_account_rows(page)
        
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
                    page.wait_for_load_state('networkidle', timeout=120000)  # Extended timeout to 120 seconds
                    time.sleep(2)
                    page.goto('https://my.xcelenergy.com/MyAccount/s/billing-and-payment')
                    print("Waiting for network idle..")
                    page.wait_for_selector("button[value='Statements']")
                    page.click("button[value='Statements']")
                    # End of  Selection
                    time.sleep(2)

                    tr_elements = page.query_selector_all('c-ma-bill-history-statements tr')
                    print("tr_elements")
                    print(tr_elements)
                    found = False
                    # Iterate through each tr element
                    for tr in tr_elements:

                        # Select all th and td elements within this tr
                        cell_elements = tr.query_selector_all('th, td')
                        cell_elements_html = [cell.inner_html() for cell in cell_elements]
                        print("cell_elements HTML")
                        for html in cell_elements_html:
                            print(html)
                        # Check the inner text of each cell element
                        for cell in cell_elements:
                            button_element = cell.query_selector("button[name='pdfLink']")
                            if button_element:
                                print("'Download PDF' found!")

                                date_element = tr.query_selector('th[data-label="Date"] lightning-formatted-date-time')
                                date_text = date_element.inner_text() if date_element else 'Date not found'
                                date_object = datetime.strptime(date_text, '%b %d, %Y')
                                formatted_date = date_object.strftime('%Y%m%d')

                                cell_text = cell.inner_text()
                                invonumber = cell_text.split(',')[1].strip()

                                submit_button = cell.query_selector('button[type="button"]')  # pdf download button

                                if submit_button:
                                    print("Clicking submit button...")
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
                                    time.sleep(3)
                                    found = True
                                    print("Submit button clicked.")
                                    
                                else:
                                    print("No submit button found in the cell.")
                                    

                    if not found:
                        print("'Download PDF' not found.")

                    # Navigate back to the original page
                    page.goto("https://my.xcelenergy.com/MyAccount/s/profile/billing-accounts-view")
                    page.wait_for_load_state('networkidle')
                    time.sleep(2)
                    expand_account_rows(page)
                    break
    except Exception as e:
        print(f"An error occurred: {e}")
        # todo: record error
    finally:
        print("Attempting to close the browser...")
        if browser:
            try:
                browser.close()
                print("Browser closed successfully.")
            except Exception as e:
                print(f"Failed to close the browser: {e}")


unique_accounts, acct_nums = get_creds_from_db(4)
print(unique_accounts)
creds = [{'username': item[0], 'password': item[1]} for item in unique_accounts if not all(char == '*' for char in item[0]) and not all(char == '*' for char in item[1])]
creds = creds[1:-1]

with sync_playwright() as playwright:
    for cred in creds:
        try:
            print(cred)
            run(playwright, cred['username'], cred['password'])
        except Exception as e:
            print(f"An error occurred while processing {cred['username']}: {e}")
            continue  # Go to the next credential in case of an error