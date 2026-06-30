#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const reportsDir = path.join(projectRoot, 'reports');

const reportBranch = process.env.REPORT_BRANCH || 'reports';
const remoteName = 'report-remote';
const remoteUrl = resolveRemoteUrl();
const sourceCommit = git(['rev-parse', '--short=12', 'HEAD'], { cwd: projectRoot, optional: true }) || 'unknown';
const sourceBranch = git(['branch', '--show-current'], { cwd: projectRoot, optional: true }) || process.env.GITHUB_REF_NAME || 'unknown';
const commitMessage = process.env.REPORT_COMMIT_MESSAGE || `Update audit report from ${sourceCommit}`;

await assertReportExists();

const tempDir = await mkdtemp(path.join(os.tmpdir(), 'audit-report-branch-'));

try {
  await cp(reportsDir, tempDir, { recursive: true });
  await writeFile(path.join(tempDir, '.nojekyll'), '', 'utf8');
  await writeFile(path.join(tempDir, 'report-metadata.json'), `${JSON.stringify(await buildMetadata(), null, 2)}\n`, 'utf8');

  git(['init'], { cwd: tempDir });
  git(['checkout', '-B', reportBranch], { cwd: tempDir });
  git(['config', 'user.name', process.env.GIT_AUTHOR_NAME || 'github-actions[bot]'], { cwd: tempDir });
  git(['config', 'user.email', process.env.GIT_AUTHOR_EMAIL || '41898282+github-actions[bot]@users.noreply.github.com'], { cwd: tempDir });
  git(['add', '-A'], { cwd: tempDir });
  git(['commit', '-m', commitMessage], { cwd: tempDir });
  git(['remote', 'add', remoteName, remoteUrl], { cwd: tempDir });
  git(['push', '--force', remoteName, `HEAD:${reportBranch}`], { cwd: tempDir });

  console.log(`Published ${reportsDir} to ${reportBranch} branch.`);
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

async function assertReportExists() {
  const indexPath = path.join(reportsDir, 'index.html');
  const resultsPath = path.join(reportsDir, 'results.json');

  if (!existsSync(indexPath) || !existsSync(resultsPath)) {
    throw new Error('Missing reports/index.html or reports/results.json. Run pnpm run audit first.');
  }

  const reportStats = await stat(indexPath);
  if (!reportStats.isFile()) {
    throw new Error('reports/index.html is not a file.');
  }
}

async function buildMetadata() {
  const resultPath = path.join(reportsDir, 'results.json');
  let audit = {};

  try {
    audit = JSON.parse(await readFile(resultPath, 'utf8'));
  } catch {
    audit = {};
  }

  return {
    publishedAt: new Date().toISOString(),
    reportBranch,
    sourceBranch,
    sourceCommit,
    targetUrl: audit.meta?.targetUrl || process.env.TARGET_URL || null,
    pagesTested: audit.summary?.pagesTested ?? null,
    averageScore: audit.summary?.averageScore ?? null,
    runId: process.env.GITHUB_RUN_ID || null,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT || null,
    workflow: process.env.GITHUB_WORKFLOW || null
  };
}

function resolveRemoteUrl() {
  if (process.env.REPORT_REMOTE_URL) {
    return process.env.REPORT_REMOTE_URL;
  }

  if (process.env.GITHUB_TOKEN && process.env.GITHUB_REPOSITORY) {
    return `https://x-access-token:${process.env.GITHUB_TOKEN}@github.com/${process.env.GITHUB_REPOSITORY}.git`;
  }

  return projectRoot;
}

function git(args, options = {}) {
  try {
    return execFileSync('git', args, {
      cwd: options.cwd,
      encoding: 'utf8',
      stdio: options.optional ? ['ignore', 'pipe', 'ignore'] : ['ignore', 'pipe', 'inherit']
    }).trim();
  } catch (error) {
    if (options.optional) {
      return '';
    }
    throw error;
  }
}
