# Specify the base Docker image. You can read more about
# the available images at https://crawlee.dev/docs/guides/docker-images
# You can also use any other image from Docker Hub.
FROM apify/actor-node-puppeteer-chrome:16-21.7.0

# Copy just package.json and package-lock.json
# to speed up the build using Docker layer cache.
RUN pwd
COPY --chown=myuser package*.json ./

# Install NPM packages, skip optional and development dependencies to
# keep the image small. Avoid logging too much and print the dependency
# tree for debugging
RUN npm --quiet set progress=false \
    && npm install --omit=dev --omit=optional \
    # && echo "Installed NPM packages:" \
    # && (npm list --omit=dev --all || true) \
    && echo "Node.js version:" \
    && node --version \
    && echo "NPM version:" \
    && npm --version \
    && rm -r ~/.npm

# Next, copy the remaining files and directories with the source code.
# Since we do this after NPM install, quick build will be really fast
# for most source file changes.
COPY --chown=myuser . ./

EXPOSE 9222

# Run the image. If you know you won't need headful browsers,
# you can remove the XVFB start script for a micro perf gain.
# for whatever reason, xvfb (headless: true) does not allow remote chrome debugging in Remote Target
# to debug headless chrome, set headless to false in puppeteer.launch() method (in this case, you can remove xvfb sc)

# to run this scraper with docker & headless false, uncomment the following line and remove the command from the docker-compose.yml file
# CMD ./start_xvfb_and_run_cmd.sh && npm run start:centerpointenergy
