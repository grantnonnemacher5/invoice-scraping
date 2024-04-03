#!/bin/bash

cp env.template .env
mkdir -p pdfs && chmod 777 pdfs
mkdir -p node_modules && chmod 777 node_modules

docker-compose build ep-scraper
# required to have an interactive shell, useful for entering security questions answer or 2FA codes
docker-compose up -d && docker attach invoice-scraping_ep-scraper_1
