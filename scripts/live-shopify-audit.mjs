#!/usr/bin/env node

import { chromium } from 'playwright';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const reportsDir = path.join(projectRoot, 'reports');
const screenshotsDir = path.join(reportsDir, 'screenshots');
const templatePath = path.join(projectRoot, 'templates', 'report.html');

const targetUrl = normalizeHttpUrl(process.env.TARGET_URL || 'https://espacecollective.com/');
const maxPages = readIntEnv('MAX_PAGES', 8, 1, 40);
const timeoutMs = readIntEnv('TIMEOUT_MS', 45000, 5000, 120000);
const waitBetweenPagesMs = readIntEnv('WAIT_BETWEEN_PAGES_MS', 750, 0, 5000);
const headless = process.env.HEADLESS !== 'false';

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  printUsage();
  process.exit(0);
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SKIPPED_PATH_PATTERNS = [
  /\/admin(?:\/|$)/i,
  /\/account(?:\/|$)/i,
  /\/cart(?:\/|$|\?)/i,
  /\/checkout(?:\/|$)/i,
  /\/checkouts(?:\/|$)/i,
  /\/challenge(?:\/|$)/i,
  /\/password(?:\/|$)/i,
  /\/orders(?:\/|$)/i,
  /\/wallets(?:\/|$)/i,
  /\/apps(?:\/|$)/i
];

const MUTATION_PATH_PATTERNS = [
  /\/cart\/add/i,
  /\/cart\/change/i,
  /\/cart\/clear/i,
  /\/cart\/update/i,
  /\/checkout/i,
  /\/checkouts/i,
  /\/account/i,
  /\/admin/i,
  /\/orders/i,
  /\/wallets/i
];

async function main() {
  await mkdir(screenshotsDir, { recursive: true });

  const startedAt = new Date();
  const blockedRequests = [];
  const discoveredUrls = new Set();
  const visitedUrls = new Set();
  const queue = [targetUrl.href];
  let activePageUrl = targetUrl.href;

  const browser = await chromium.launch({ headless });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    deviceScaleFactor: 1,
    locale: 'en-CA',
    userAgent: [
      'Mozilla/5.0',
      '(Macintosh; Intel Mac OS X 10_15_7)',
      'AppleWebKit/537.36',
      '(KHTML, like Gecko)',
      'Chrome/126.0.0.0',
      'Safari/537.36',
      'SafeReadOnlyShopifyAudit/1.0'
    ].join(' ')
  });

  context.setDefaultNavigationTimeout(timeoutMs);
  context.setDefaultTimeout(timeoutMs);

  await context.route('**/*', async (route) => {
    const request = route.request();
    const method = request.method().toUpperCase();
    const url = request.url();

    if (!SAFE_METHODS.has(method) || isMutationUrl(url)) {
      blockedRequests.push({
        pageUrl: activePageUrl,
        method,
        url: redactUrl(url),
        resourceType: request.resourceType(),
        reason: !SAFE_METHODS.has(method) ? 'non-read method blocked' : 'risky commerce path blocked'
      });
      await route.abort('blockedbyclient');
      return;
    }

    await route.continue();
  });

  const pages = [];

  while (queue.length > 0 && pages.length < maxPages) {
    const url = queue.shift();
    if (!url || visitedUrls.has(url) || shouldSkipUrl(url)) {
      continue;
    }

    visitedUrls.add(url);
    activePageUrl = url;

    console.log(`[${pages.length + 1}/${maxPages}] Auditing ${url}`);
    const pageResult = await auditPage(context, url, pages.length + 1);
    pages.push(pageResult);

    for (const link of pageResult.discoveredLinks) {
      if (!visitedUrls.has(link) && !discoveredUrls.has(link) && !shouldSkipUrl(link)) {
        discoveredUrls.add(link);
        queue.push(link);
      }
    }

    sortQueue(queue);

    if (waitBetweenPagesMs > 0 && pages.length < maxPages) {
      await sleep(waitBetweenPagesMs);
    }
  }

  await browser.close();

  const finishedAt = new Date();
  const result = {
    meta: {
      targetUrl: targetUrl.href,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      maxPages,
      headless,
      safeMode: true,
      generatedBy: 'Playwright safe read-only Shopify audit',
      safetyPolicy: [
        'Blocks POST, PUT, PATCH, and DELETE requests.',
        'Skips checkout, account, admin, cart mutation, and challenge paths.',
        'Does not submit forms, log in, add to cart, or start checkout.',
        'Uses a small crawl limit and waits between pages.'
      ],
      nodeVersion: process.version
    },
    summary: summarizeRun(pages, blockedRequests),
    blockedRequests,
    pages
  };

  await writeFile(path.join(reportsDir, 'results.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  await writeReportHtml(result);

  printConsoleSummary(result);
}

async function auditPage(context, url, index) {
  const page = await context.newPage();
  const consoleMessages = [];
  const pageErrors = [];
  const failedRequests = [];

  page.on('console', (message) => {
    const type = message.type();
    if (['error', 'warning'].includes(type)) {
      consoleMessages.push({
        type,
        text: limitText(message.text(), 600),
        location: message.location()
      });
    }
  });

  page.on('pageerror', (error) => {
    pageErrors.push(limitText(error.message || String(error), 600));
  });

  page.on('requestfailed', (request) => {
    const method = request.method().toUpperCase();
    const failedUrl = request.url();
    if (!SAFE_METHODS.has(method) || isMutationUrl(failedUrl)) {
      return;
    }

    failedRequests.push({
      method,
      url: redactUrl(failedUrl),
      resourceType: request.resourceType(),
      errorText: request.failure()?.errorText || 'request failed'
    });
  });

  await page.addInitScript(() => {
    window.__liveAuditVitals = {
      lcp: null,
      cls: 0,
      longTasks: []
    };

    try {
      new PerformanceObserver((entryList) => {
        const entries = entryList.getEntries();
        const latest = entries[entries.length - 1];
        if (latest) {
          window.__liveAuditVitals.lcp = Math.round(latest.startTime);
        }
      }).observe({ type: 'largest-contentful-paint', buffered: true });
    } catch {
      // Browser does not expose LCP in this context.
    }

    try {
      new PerformanceObserver((entryList) => {
        for (const entry of entryList.getEntries()) {
          if (!entry.hadRecentInput) {
            window.__liveAuditVitals.cls += entry.value;
          }
        }
      }).observe({ type: 'layout-shift', buffered: true });
    } catch {
      // Browser does not expose CLS in this context.
    }

    try {
      new PerformanceObserver((entryList) => {
        window.__liveAuditVitals.longTasks = entryList.getEntries().slice(-10).map((entry) => ({
          startTime: Math.round(entry.startTime),
          duration: Math.round(entry.duration)
        }));
      }).observe({ type: 'longtask', buffered: true });
    } catch {
      // Browser does not expose long tasks in this context.
    }
  });

  const result = {
    index,
    url,
    finalUrl: url,
    status: null,
    statusText: 'not loaded',
    title: '',
    pageType: 'unknown',
    screenshot: null,
    checks: [],
    consoleMessages,
    pageErrors,
    failedRequests,
    discoveredLinks: [],
    metrics: {},
    dom: {},
    score: 0
  };

  try {
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    result.status = response?.status() ?? null;
    result.statusText = response?.statusText() ?? 'no response';
    result.finalUrl = page.url();

    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(800);

    const domData = await collectDomData(page);
    result.title = domData.title;
    result.pageType = classifyPage(result.finalUrl, domData);
    result.dom = domData;
    result.metrics = await collectMetrics(page);
    result.discoveredLinks = domData.links
      .map((href) => normalizeCrawlUrl(href))
      .filter(Boolean)
      .filter((href) => !shouldSkipUrl(href))
      .slice(0, 80);

    const screenshotFile = `${String(index).padStart(2, '0')}-${slugifyPath(result.finalUrl)}.png`;
    await page.screenshot({
      path: path.join(screenshotsDir, screenshotFile),
      fullPage: false,
      animations: 'disabled'
    });
    result.screenshot = `screenshots/${screenshotFile}`;
  } catch (error) {
    result.pageErrors.push(limitText(error.message || String(error), 800));
  } finally {
    result.checks = buildChecks(result);
    result.score = scoreChecks(result.checks);
    await page.close();
  }

  return result;
}

async function collectDomData(page) {
  return page.evaluate(() => {
    const text = (value) => (value || '').replace(/\s+/g, ' ').trim();
    const attr = (selector, name) => document.querySelector(selector)?.getAttribute(name)?.trim() || '';
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const absoluteUrl = (value) => {
      try {
        return new URL(value, document.location.href).href;
      } catch {
        return '';
      }
    };
    const labelFor = (input) => {
      if (input.id && document.querySelector(`label[for="${CSS.escape(input.id)}"]`)) {
        return true;
      }
      if (input.closest('label')) {
        return true;
      }
      if (input.getAttribute('aria-label') || input.getAttribute('aria-labelledby')) {
        return true;
      }
      return false;
    };
    const buttonText = (element) => text(element.innerText || element.value || element.getAttribute('aria-label'));
    const jsonLd = Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
      .map((node) => {
        try {
          return JSON.parse(node.textContent || '{}');
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    const flattenJsonLd = (input) => {
      const output = [];
      const visit = (value) => {
        if (!value || typeof value !== 'object') {
          return;
        }
        if (Array.isArray(value)) {
          value.forEach(visit);
          return;
        }
        output.push(value);
        if (value['@graph']) {
          visit(value['@graph']);
        }
      };
      visit(input);
      return output;
    };
    const structuredItems = jsonLd.flatMap(flattenJsonLd);
    const productSchema = structuredItems.find((item) => {
      const type = item['@type'];
      return Array.isArray(type) ? type.includes('Product') : type === 'Product';
    });
    const organizationSchema = structuredItems.find((item) => {
      const type = item['@type'];
      return Array.isArray(type) ? type.includes('Organization') : type === 'Organization';
    });
    const breadcrumbSchema = structuredItems.find((item) => {
      const type = item['@type'];
      return Array.isArray(type) ? type.includes('BreadcrumbList') : type === 'BreadcrumbList';
    });
    const images = Array.from(document.images)
      .filter(visible)
      .map((image) => ({
        src: absoluteUrl(image.currentSrc || image.src),
        alt: image.getAttribute('alt') || '',
        width: Math.round(image.getBoundingClientRect().width),
        height: Math.round(image.getBoundingClientRect().height)
      }));
    const actionableInputs = Array.from(document.querySelectorAll('input, select, textarea'))
      .filter((input) => !['hidden', 'submit', 'button', 'image', 'reset'].includes((input.getAttribute('type') || '').toLowerCase()));
    const forms = Array.from(document.forms).map((form) => ({
      action: absoluteUrl(form.getAttribute('action') || document.location.href),
      method: (form.getAttribute('method') || 'GET').toUpperCase(),
      inputCount: form.querySelectorAll('input, select, textarea').length,
      hasPassword: Boolean(form.querySelector('input[type="password"]')),
      submitLabels: Array.from(form.querySelectorAll('button, input[type="submit"]')).map(buttonText).filter(Boolean).slice(0, 5)
    }));
    const anchors = Array.from(document.querySelectorAll('a[href]'))
      .map((anchor) => absoluteUrl(anchor.getAttribute('href')))
      .filter(Boolean);
    const addToCartControls = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]'))
      .map((element) => ({
        text: buttonText(element),
        disabled: Boolean(element.disabled || element.getAttribute('aria-disabled') === 'true')
      }))
      .filter((button) => /add\s*to\s*(cart|bag)|ajouter|panier|cart|bag/i.test(button.text));

    return {
      url: document.location.href,
      title: text(document.title),
      lang: document.documentElement.lang || '',
      h1: Array.from(document.querySelectorAll('h1')).map((node) => text(node.innerText)).filter(Boolean),
      headings: Array.from(document.querySelectorAll('h1,h2,h3')).map((node) => ({
        level: Number(node.tagName.slice(1)),
        text: text(node.innerText).slice(0, 140)
      })).filter((heading) => heading.text),
      metaDescription: attr('meta[name="description"]', 'content'),
      canonical: attr('link[rel="canonical"]', 'href'),
      robots: attr('meta[name="robots"]', 'content'),
      viewport: attr('meta[name="viewport"]', 'content'),
      links: Array.from(new Set(anchors)),
      images: {
        total: images.length,
        missingAlt: images.filter((image) => !image.alt.trim()).length,
        samplesMissingAlt: images.filter((image) => !image.alt.trim()).slice(0, 6)
      },
      forms: {
        total: forms.length,
        items: forms,
        inputsMissingLabels: actionableInputs.filter((input) => !labelFor(input)).length
      },
      shopify: {
        hasWindowShopify: Boolean(window.Shopify),
        cdnAssets: Array.from(document.querySelectorAll('script[src], link[href]'))
          .map((node) => node.getAttribute('src') || node.getAttribute('href') || '')
          .filter((value) => value.includes('cdn.shopify.com')).length
      },
      commerce: {
        addToCartControls,
        productLinks: anchors.filter((href) => href.includes('/products/')).length,
        collectionLinks: anchors.filter((href) => href.includes('/collections/')).length,
        hasProductSchema: Boolean(productSchema),
        productName: text(productSchema?.name || ''),
        productOffers: Boolean(productSchema?.offers),
        hasOrganizationSchema: Boolean(organizationSchema),
        hasBreadcrumbSchema: Boolean(breadcrumbSchema),
        visiblePriceSignal: /(\$|CAD|USD|EUR|GBP|€|£)\s?\d|\d[\d,.]*\s?(CAD|USD|EUR|GBP|€|£)/i.test(document.body.innerText || '')
      }
    };
  });
}

async function collectMetrics(page) {
  return page.evaluate(() => {
    const navigation = performance.getEntriesByType('navigation')[0];
    const resources = performance.getEntriesByType('resource');
    const byType = {};
    let totalTransferSize = 0;

    for (const resource of resources) {
      byType[resource.initiatorType] = (byType[resource.initiatorType] || 0) + 1;
      totalTransferSize += resource.transferSize || 0;
    }

    const slowestResources = resources
      .map((resource) => ({
        name: resource.name,
        type: resource.initiatorType,
        duration: Math.round(resource.duration),
        transferSize: resource.transferSize || 0
      }))
      .sort((a, b) => b.duration - a.duration)
      .slice(0, 8);

    return {
      domContentLoadedMs: navigation ? Math.round(navigation.domContentLoadedEventEnd) : null,
      loadEventMs: navigation ? Math.round(navigation.loadEventEnd) : null,
      responseEndMs: navigation ? Math.round(navigation.responseEnd) : null,
      resourceCount: resources.length,
      totalTransferKb: Math.round(totalTransferSize / 1024),
      resourcesByType: byType,
      slowestResources,
      vitals: {
        lcpMs: window.__liveAuditVitals?.lcp ?? null,
        cls: Number((window.__liveAuditVitals?.cls ?? 0).toFixed(4)),
        longTasks: window.__liveAuditVitals?.longTasks ?? []
      }
    };
  });
}

function buildChecks(pageResult) {
  const checks = [];
  const dom = pageResult.dom || {};
  const metrics = pageResult.metrics || {};

  addCheck(checks, {
    name: 'HTTP response',
    status: pageResult.status && pageResult.status < 400 ? 'pass' : 'fail',
    detail: pageResult.status ? `${pageResult.status} ${pageResult.statusText}` : pageResult.statusText
  });

  addCheck(checks, {
    name: 'Page title',
    status: dom.title && dom.title.length <= 65 ? 'pass' : dom.title ? 'warn' : 'fail',
    detail: dom.title ? `${dom.title.length} characters` : 'Missing title'
  });

  addCheck(checks, {
    name: 'Meta description',
    status: dom.metaDescription ? 'pass' : 'warn',
    detail: dom.metaDescription ? `${dom.metaDescription.length} characters` : 'Missing meta description'
  });

  addCheck(checks, {
    name: 'H1 structure',
    status: dom.h1?.length === 1 ? 'pass' : dom.h1?.length ? 'warn' : 'fail',
    detail: `${dom.h1?.length || 0} H1 element(s)`
  });

  addCheck(checks, {
    name: 'Canonical URL',
    status: dom.canonical ? 'pass' : 'warn',
    detail: dom.canonical || 'Missing canonical link'
  });

  addCheck(checks, {
    name: 'Language attribute',
    status: dom.lang ? 'pass' : 'warn',
    detail: dom.lang || 'Missing html lang attribute'
  });

  addCheck(checks, {
    name: 'Console and runtime errors',
    status: pageResult.pageErrors.length === 0 && pageResult.consoleMessages.filter((item) => item.type === 'error').length === 0 ? 'pass' : 'warn',
    detail: `${pageResult.pageErrors.length} page error(s), ${pageResult.consoleMessages.length} console warning/error(s)`
  });

  addCheck(checks, {
    name: 'Failed safe requests',
    status: pageResult.failedRequests.length === 0 ? 'pass' : 'warn',
    detail: `${pageResult.failedRequests.length} failed GET/HEAD/OPTIONS request(s)`
  });

  addCheck(checks, {
    name: 'Image alt coverage',
    status: dom.images?.missingAlt === 0 ? 'pass' : dom.images?.missingAlt <= 3 ? 'warn' : 'fail',
    detail: `${dom.images?.missingAlt ?? 0} of ${dom.images?.total ?? 0} visible image(s) missing alt text`
  });

  addCheck(checks, {
    name: 'Form labels',
    status: dom.forms?.inputsMissingLabels === 0 ? 'pass' : 'warn',
    detail: `${dom.forms?.inputsMissingLabels ?? 0} input(s) missing labels; forms were detected but not submitted`
  });

  addCheck(checks, {
    name: 'Performance budget',
    status: metrics.totalTransferKb && metrics.totalTransferKb > 5000 ? 'warn' : 'pass',
    detail: `${metrics.totalTransferKb ?? 0} KB transferred across ${metrics.resourceCount ?? 0} resource(s)`
  });

  if (pageResult.pageType === 'product') {
    addCheck(checks, {
      name: 'Product page signals',
      status: dom.commerce?.hasProductSchema && dom.commerce?.visiblePriceSignal ? 'pass' : 'warn',
      detail: [
        dom.commerce?.hasProductSchema ? 'Product schema found' : 'Product schema missing',
        dom.commerce?.visiblePriceSignal ? 'price signal found' : 'price signal not found',
        `${dom.commerce?.addToCartControls?.length ?? 0} cart control(s) detected but not clicked`
      ].join('; ')
    });
  }

  if (pageResult.pageType === 'collection') {
    addCheck(checks, {
      name: 'Collection page signals',
      status: dom.commerce?.productLinks > 0 ? 'pass' : 'warn',
      detail: `${dom.commerce?.productLinks ?? 0} product link(s) detected`
    });
  }

  return checks;
}

function addCheck(checks, check) {
  checks.push({
    name: check.name,
    status: check.status,
    detail: limitText(check.detail || '', 500)
  });
}

function scoreChecks(checks) {
  const penalty = checks.reduce((total, check) => {
    if (check.status === 'fail') {
      return total + 15;
    }
    if (check.status === 'warn') {
      return total + 5;
    }
    return total;
  }, 0);
  return Math.max(0, 100 - penalty);
}

function summarizeRun(pages, blockedRequests) {
  const allChecks = pages.flatMap((page) => page.checks);
  const counts = {
    pass: allChecks.filter((check) => check.status === 'pass').length,
    warn: allChecks.filter((check) => check.status === 'warn').length,
    fail: allChecks.filter((check) => check.status === 'fail').length
  };
  const averageScore = pages.length
    ? Math.round(pages.reduce((total, page) => total + page.score, 0) / pages.length)
    : 0;

  return {
    pagesTested: pages.length,
    averageScore,
    checks: counts,
    blockedMutationRequests: blockedRequests.length,
    pageTypes: pages.reduce((accumulator, page) => {
      accumulator[page.pageType] = (accumulator[page.pageType] || 0) + 1;
      return accumulator;
    }, {})
  };
}

async function writeReportHtml(result) {
  const template = await readFile(templatePath, 'utf8');
  const html = template.replace(
    'window.__AUDIT_DATA__ = "__AUDIT_DATA_PLACEHOLDER__";',
    `window.__AUDIT_DATA__ = ${safeJsonForHtml(result)};`
  );
  await writeFile(path.join(reportsDir, 'index.html'), html, 'utf8');
}

function printConsoleSummary(result) {
  const reportPath = path.join(reportsDir, 'index.html');
  console.log(`\nSafe Shopify audit complete`);
  console.log(`Target: ${result.meta.targetUrl}`);
  console.log(`Pages tested: ${result.summary.pagesTested}`);
  console.log(`Average score: ${result.summary.averageScore}`);
  console.log(`Checks: ${result.summary.checks.pass} pass, ${result.summary.checks.warn} warn, ${result.summary.checks.fail} fail`);
  console.log(`Blocked non-read/risky requests: ${result.summary.blockedMutationRequests}`);
  console.log(`Report: ${reportPath}\n`);
}

function printUsage() {
  console.log(`
Usage:
  pnpm run audit

Environment variables:
  TARGET_URL="https://espacecollective.com/"  Site to audit
  MAX_PAGES=8                                Maximum same-origin pages to visit
  HEADLESS=false                             Show the browser while auditing
  TIMEOUT_MS=45000                           Per-page navigation timeout
  WAIT_BETWEEN_PAGES_MS=750                  Delay between pages

Safety:
  Blocks POST, PUT, PATCH, and DELETE.
  Skips checkout, account, admin, cart mutation, and challenge paths.
  Does not submit forms, add to cart, log in, or start checkout.
`);
}

function normalizeHttpUrl(value) {
  const parsed = new URL(value);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`TARGET_URL must be http or https: ${value}`);
  }
  parsed.hash = '';
  return parsed;
}

function normalizeCrawlUrl(value) {
  try {
    const parsed = new URL(value, targetUrl.href);
    if (parsed.origin !== targetUrl.origin) {
      return null;
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return null;
    }
    parsed.hash = '';
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (/^(utm_|fbclid|gclid|mc_|_pos|_sid|_ss|variant)/i.test(key)) {
        parsed.searchParams.delete(key);
      }
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function shouldSkipUrl(value) {
  const parsed = normalizeCrawlUrl(value);
  if (!parsed) {
    return true;
  }
  const url = new URL(parsed);
  if (url.origin !== targetUrl.origin) {
    return true;
  }
  if (/\.(?:jpg|jpeg|png|gif|webp|svg|pdf|zip|mp4|mov|avi|css|js|json|xml)(?:$|\?)/i.test(url.pathname)) {
    return true;
  }
  return SKIPPED_PATH_PATTERNS.some((pattern) => pattern.test(url.pathname));
}

function isMutationUrl(value) {
  try {
    const url = new URL(value);
    return MUTATION_PATH_PATTERNS.some((pattern) => pattern.test(url.pathname));
  } catch {
    return true;
  }
}

function classifyPage(url, dom) {
  const pathname = new URL(url).pathname;
  if (pathname === '/' || pathname === '') {
    return 'home';
  }
  if (pathname.includes('/products/') || dom.commerce?.hasProductSchema) {
    return 'product';
  }
  if (pathname.includes('/collections/')) {
    return 'collection';
  }
  if (pathname.includes('/blogs/') || pathname.includes('/news/')) {
    return 'content';
  }
  if (pathname.includes('/pages/')) {
    return 'page';
  }
  if (pathname.includes('/search')) {
    return 'search';
  }
  return 'page';
}

function sortQueue(queue) {
  queue.sort((left, right) => urlPriority(left) - urlPriority(right) || left.length - right.length);
}

function urlPriority(value) {
  const pathname = new URL(value).pathname;
  if (pathname === '/' || pathname === '') return 0;
  if (pathname.includes('/collections/')) return 1;
  if (pathname.includes('/products/')) return 2;
  if (pathname.includes('/pages/')) return 3;
  if (pathname.includes('/blogs/')) return 4;
  if (pathname.includes('/search')) return 5;
  return 9;
}

function slugifyPath(value) {
  const url = new URL(value);
  const base = `${url.pathname}${url.search}`.replace(/^\/$/, 'home');
  const slug = base
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return slug || 'home';
}

function readIntEnv(name, fallback, min, max) {
  const value = Number.parseInt(process.env[name] || '', 10);
  if (Number.isNaN(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

function limitText(value, maxLength) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}...` : text;
}

function redactUrl(value) {
  try {
    const url = new URL(value);
    for (const key of Array.from(url.searchParams.keys())) {
      if (/token|key|secret|password|email|phone|customer|address/i.test(key)) {
        url.searchParams.set(key, '[redacted]');
      }
    }
    return url.href;
  } catch {
    return String(value);
  }
}

function safeJsonForHtml(data) {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
