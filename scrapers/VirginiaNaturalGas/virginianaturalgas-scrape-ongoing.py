from playwright.sync_api import sync_playwright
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

def run(playwright, user, passw):
    print("  → Launching Firefox...")
    browser = playwright.firefox.launch(headless=False)  # Set headless=False if you want to see the browser
    print("  → Firefox launched")
    context = browser.new_context(accept_downloads=True)
    print("  → New browser context created")
    page = context.new_page()
    print("  → New browser page created")
    page.set_default_timeout(60000)

    try:
        page.goto('https://customerportal.southerncompany.com/User/Login?LDC=2', timeout=60000)
        page.wait_for_selector("#username", timeout=10000)

        page.fill('#username', user)
        page.fill('#inputPassword', passw)

        page.click('#loginbtn')
        time.sleep(10)

        # Navigate to the account list
        page.goto('https://customerportal.southerncompany.com/Account/AccountList', timeout=60000)

        def process_page():
            print("Processing page...")
            rows = page.query_selector_all("#tablescroll tbody tr")

            for row in rows:
                print("Doing row")
                try:
                    account_number_element = row.query_selector("td:nth-child(2) a")
                    account_number = account_number_element.inner_text() if account_number_element else "NA"

                    due_date_element = row.query_selector("td:nth-child(6)")
                    due_date = due_date_element.inner_text().split('\n')[1] if due_date_element else "NA"
                    date_obj = datetime.strptime(due_date, "%m/%d/%Y")
                    new_date_str = datetime.strftime(date_obj, "%Y%m%d")

                    print(f"Account Number: {account_number}, Due Date: {new_date_str}")
                    if account_number == "8049664079":
                        print("----------------------FOUND THE ACCOUNT------------------------")
                        print(user)
                        print(account_number)

                    checkbox = row.query_selector("input[type='checkbox']")
                    if checkbox and not checkbox.is_checked():
                        checkbox.click()

                    with page.expect_download() as download_info:
                        page.click('#viewBill')
                        download = download_info.value

                    download.save_as(f"pdfs/VirginiaNaturalGas/VirginiaNaturalGas_{account_number}_{new_date_str}.pdf")
                except:
                    continue

        selector = 'a[data-swhglnk="true"]'
        page_elements = page.query_selector_all(selector)
        page_texts = [element.inner_text() for element in page_elements]
        page_list = [text for text in page_texts if text.isdigit() and text != '1']
        print(page_list)
        process_page()
        print("Page processed...")
        time.sleep(10)
        for pageno in page_list:
            print("going to next page")
            page.goto(f'https://customerportal.southerncompany.com/Account/AccountList?page={pageno}')
            time.sleep(10)
            process_page()
            time.sleep(5)

    except Exception as e:
        print(f"An error occurred: {e}")
        # todo: record error
    finally:
        try:
            page.click('#login-status')
            time.sleep(5)
        except Exception as e:
            print(f"An error occurred during cleanup: {e}")
        finally:
            browser.close()

unique_accounts, acct_nums = get_creds_from_db(336)
unique_accounts = unique_accounts
print(unique_accounts)
creds = [{'username': item[0], 'password': item[1]} for item in unique_accounts if not all(char == '*' for char in item[0]) and not all(char == '*' for char in item[1])]
with sync_playwright() as playwright:
    for cred in creds:
        print(f"Scraping cred {cred['username']}")
        run(playwright,cred['username'],cred['password'])

