from playwright.sync_api import sync_playwright
import time
from datetime import datetime
import os

def run(playwright, user, passw):
    browser = playwright.firefox.launch(headless=False)  # Set headless=False if you want to see the browser
    context = browser.new_context(accept_downloads=True)
    page = context.new_page()

    try:
        # Navigate to the login page
        page.goto('https://customerportal.southerncompany.com/User/Login?LDC=2', timeout=60000)
        page.wait_for_selector("#username", timeout=10000)

        # Fill in the username and password, and log in
        page.fill('#username', user)
        page.fill('#inputPassword', passw)

        page.click('#loginbtn')
        time.sleep(80)

        # Navigate to the account list
        page.goto('https://customerportal.southerncompany.com/Account/AccountList', timeout=60000)

        def process_page():
            # Select all rows in the table's body
            rows = page.query_selector_all("#tablescroll tbody tr")

            #first row already checked , so i gotta do this i guess
            account_number_element = rows[0].query_selector("td:nth-child(2) a")
            account_number = account_number_element.inner_text() if account_number_element else "N/A"

            due_date_element = rows[0].query_selector("td:nth-child(6)")
            due_date = due_date_element.inner_text().split('\n')[1] if due_date_element else "N/A"
            date_obj = datetime.strptime(due_date, "%m/%d/%Y")
            new_date_str = datetime.strftime(date_obj, "%Y%m%d")

            # Trigger and handle the download
            with page.expect_download() as download_info:
                page.click('#viewBill')
                download = download_info.value

            # Save the download
            download.save_as(f"pdfs/VirginiaNaturalGas/VirginiaNaturalGas_{account_number}_{new_date_str}.pdf")

            for row in rows[1:]:
                try:
                    # Extract account number
                    account_number_element = row.query_selector("td:nth-child(2) a")
                    account_number = account_number_element.inner_text() if account_number_element else "N/A"

                    # Extract due date
                    due_date_element = row.query_selector("td:nth-child(6)")
                    due_date = due_date_element.inner_text().split('\n')[1] if due_date_element else "N/A"
                    date_obj = datetime.strptime(due_date, "%m/%d/%Y")
                    new_date_str = datetime.strftime(date_obj, "%Y%m%d")

                    print(f"Account Number: {account_number}, Due Date: {new_date_str}")

                    # Find the checkbox within the row and click it
                    checkbox = row.query_selector("input[type='checkbox']")
                    if checkbox:
                        checkbox.click()

                    # Trigger and handle the download
                    with page.expect_download() as download_info:
                        page.click('#viewBill')
                        download = download_info.value

                    # Save the download
                    download.save_as(f"pdfs/VirginiaNaturalGas/VirginiaNaturalGas_{account_number}_{new_date_str}.pdf")
                except:
                    continue
#NEW LOGIC, ALSO WORKS
        selector = 'a[data-swhglnk="true"]'
        page_elements = page.query_selector_all(selector)
        page_texts = [element.inner_text() for element in page_elements]
        page_list = [text for text in page_texts if text.isdigit() and text != '1']
        print(page_list)
        process_page()
        time.sleep(30)
        for pageno in page_list:
            page.goto(f'https://customerportal.southerncompany.com/Account/AccountList?page={pageno}')
            time.sleep(10)
            process_page()
            time.sleep(30)




#OLD LOGIC , WORKS FOR ME
        # while True:
        #     process_page()  # Process the current page
        #     time.sleep(30)

        #     # Find the pagination footer
        #     pagination_footer = page.query_selector("#tablescroll > tfoot > tr > td")
        #     if pagination_footer:
        #         # Find all <a> tags within the footer
        #         links = pagination_footer.query_selector_all("a")

        #         # Find the link with text '>'
        #         next_page_link = None
        #         for link in links:
        #             if link.inner_text() == '>':
        #                 next_page_link = link
        #                 break

        #         # If the next page link is found, click it and wait for the page to load
        #         if next_page_link:
        #             next_page_link.click()
        #             page.wait_for_load_state("networkidle")  # Wait for the next page to load
        #         else:
        #             break  # No more pages, exit the loop
        #     else:
        #         break  # No pagination footer found, exit the loop

    except Exception as e:
        print(f"An error occurred: {e}")
    finally:
        page.click('#login-status')
        time.sleep(10)
        browser.close()

creds = [{"username": os.getenv("VNGAS_USERNAME"), "password": os.getenv("VNGAS_PASSWORD")}]
with sync_playwright() as playwright:
    for cred in creds:
        run(playwright,cred['username'],cred['password'])

