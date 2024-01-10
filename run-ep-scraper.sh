#!/bin/bash

cp env.template .env
mkdir -p pdfs && chmod 777 pdfs
mkdir -p node_modules && chmod 777 node_modules

docker-compose build ep-scraper

docker-compose up
