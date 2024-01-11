const fs = require('fs');
const fsPromise = fs.promises;
const path = require('path');

function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

async function randomSleepDuration(debug, min = 5, max = 15) {
    const sleepDuration = Math.floor(Math.random() * (max - min + 1)) + min;
    debug("sleeping for", sleepDuration, "second");
    await sleep(sleepDuration * 1000);
}

async function ensureFolderExists(folder) {
    try {
        await fsPromise.access(path.join('pdfs', folder));
    } catch (error) {
        await fsPromise.mkdir(path.join('pdfs', folder), {recursive: true});
    }
    return path.join(path.join(getAppRootDir(), 'pdfs', folder))
}

function getCompanyNameFromFile(filename) {
    const filenameWithoutExtension = path.basename(filename, path.extname(filename));
    return filenameWithoutExtension.split('-')[0];
}

function getAppRootDir() {
    let currentDir = __dirname;
    while (!fs.existsSync(path.join(currentDir, 'package.json'))) {
        currentDir = path.join(currentDir, '..')
    }
    return currentDir
}

async function renameFile(directory, oldName, newName) {
    await fsPromise.rename(path.join(directory, oldName), path.join(directory, newName));
}

async function filesExist(directory, filesNames) {
    const files = await fsPromise.readdir(directory);
    const fileExists = files.some(file => filesNames.includes(file));
    if (!fileExists) {
        throw new Error(`None of the files ${filesNames} exists yet in ${directory}`);
    }

}

module.exports = {
    sleep,
    randomSleepDuration,
    ensureFolderExists,
    getCompanyNameFromFile,
    filesExist,
    renameFile
}
