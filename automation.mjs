import { chromium } from 'playwright';

const targetUrl = 'http://www.amazon.com/raf-tilbury-psff';
const searchUrl = 'https://www.jobsatamazon.co.uk/app#/jobSearch';
const postcode = 'DA1 2LQ';
const requestedInterval = Number(process.env.CHECK_INTERVAL_SECONDS ?? 30);
const intervalSeconds = Number.isFinite(requestedInterval)
  ? Math.max(30, requestedInterval)
  : 30;
const intervalMs = intervalSeconds * 1000;
const requestedMaxChecks = Number(process.env.MAX_CHECKS);
const maxChecks = Number.isInteger(requestedMaxChecks) && requestedMaxChecks > 0
  ? requestedMaxChecks
  : Infinity;
const noJobsMessage = 'Sorry, there are no jobs available that match your search.';

let stopping = false;

process.on('SIGINT', () => {
  stopping = true;
  console.log('\nStopping after the current check...');
});

async function clickIfVisible(page, buttonName) {
  const button = page.getByRole('button', { name: buttonName, exact: true });
  if (!(await button.isVisible().catch(() => false))) return false;

  await button.click().catch(() => {});
  return true;
}

async function handlePopups(page) {
  const acceptCookies = page.locator('#sp-cc-accept, #onetrust-accept-btn-handler').first();
  await acceptCookies.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
  if (await acceptCookies.isVisible().catch(() => false)) {
    await acceptCookies.click();
    console.log('Accepted all cookies.');
  } else {
    const acceptAll = page.getByRole('button', { name: /accept all/i }).first();
    if (await acceptAll.isVisible().catch(() => false)) {
      await acceptAll.click();
      console.log('Accepted all cookies.');
    }
  }

  const alertHeading = page.getByRole('heading', {
    name: 'Want alerts when jobs are available near you?',
    exact: true,
  });
  await alertHeading.waitFor({ state: 'visible', timeout: 1500 }).catch(() => {});
  if (await alertHeading.isVisible().catch(() => false)) {
    await clickIfVisible(page, 'Close cookie consent card popup');
  }

  await clickIfVisible(page, 'Close guided search');
  await clickIfVisible(page, 'Dismiss announcement');
  await clickIfVisible(page, 'Dismiss');
}

async function selectPostcode(page) {
  const fields = page.locator('input[placeholder="Enter postcode or city"]');
  const deadline = Date.now() + 20000;
  let field = null;

  while (Date.now() < deadline && !field) {
    for (let index = 0; index < await fields.count(); index++) {
      if (await fields.nth(index).isVisible().catch(() => false)) {
        field = fields.nth(index);
        break;
      }
    }
    if (!field) await page.waitForTimeout(250);
  }

  if (!field) {
    const inputs = await page.locator('input').evaluateAll(items => items.map(item => ({
      placeholder: item.placeholder,
      ariaLabel: item.getAttribute('aria-label'),
    })));
    const bodyText = (await page.locator('body').innerText().catch(() => '')).slice(0, 1000);
    throw new Error(`The postcode search field was not found on ${page.url()} (${await page.title()}). Inputs: ${JSON.stringify(inputs)}. Page: ${bodyText}`);
  }

  await field.fill('');
  await field.fill(postcode);
  const suggestion = page.getByRole('option', { name: postcode, exact: true });
  await suggestion.waitFor({ state: 'visible', timeout: 15000 });
  await field.press('Enter');
  if (await suggestion.isVisible().catch(() => false)) await suggestion.click();
  await page.waitForTimeout(2500);
  await handlePopups(page);
}

async function checkForJobs() {
  const browser = await chromium.launch({ headless: false, channel: 'chrome' });

  try {
    const context = await browser.newContext({ locale: 'en-GB' });
    await context.grantPermissions(['geolocation'], {
      origin: 'https://www.jobsatamazon.co.uk',
    });
    const page = await context.newPage();

    page.on('dialog', async dialog => {
      await dialog.dismiss().catch(() => {});
    });

    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await handlePopups(page);
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await handlePopups(page);
    await selectPostcode(page);

    const emptyState = page.getByRole('heading', { name: noJobsMessage, exact: true });
    if (await emptyState.isVisible().catch(() => false)) return { available: false, jobs: [] };

    const jobItems = page.locator(
      'a[href*="jobId="], [data-testid*="job-card"], [class*="jobCard"], [class*="job-card"]',
    );
    const jobs = [];

    for (let index = 0; index < await jobItems.count(); index++) {
      const item = jobItems.nth(index);
      if (!(await item.isVisible().catch(() => false))) continue;

      const title = (await item.innerText().catch(() => '')).trim();
      const href = await item.getAttribute('href').catch(() => null);
      jobs.push({ title: title || 'Job listing', url: href });
    }

    if (jobs.length > 0) return { available: true, jobs };

    throw new Error('The search page showed neither the no-jobs message nor recognizable job listings.');
  } finally {
    await browser.close();
  }
}

function waitForNextCheck() {
  return new Promise(resolve => {
    const onInterrupt = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      process.removeListener('SIGINT', onInterrupt);
      resolve();
    }, intervalMs);
    process.once('SIGINT', onInterrupt);
  });
}

let consecutiveErrors = 0;
let checkNumber = 0;

console.log(`Monitoring ${postcode} every ${intervalSeconds} seconds. Press Ctrl+C to stop.`);

while (!stopping && checkNumber < maxChecks) {
  checkNumber++;

  try {
    const result = await checkForJobs();
    consecutiveErrors = 0;

    if (result.available) {
      console.log(`Jobs found for ${postcode} on check ${checkNumber}:`);
      console.log(JSON.stringify(result.jobs, null, 2));
      break;
    }

    console.log(`Check ${checkNumber}: no jobs found for ${postcode}.`);
  } catch (error) {
    consecutiveErrors++;
    console.error(`Check ${checkNumber} failed: ${error.message}`);
    if (consecutiveErrors >= 3) throw new Error('Stopping after three consecutive failed checks.');
  }

  if (!stopping && checkNumber < maxChecks) {
    console.log(`Closing this browser. Next fresh browser in ${intervalSeconds} seconds.`);
    await waitForNextCheck();
  }
}