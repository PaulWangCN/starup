/**
 * StarUp 2.6 浏览器验收证据：使用本机已安装的 Chrome / Edge（无头模式）+ Chrome DevTools Protocol 采集
 * 真实页面截图、控制台错误、运行时异常、网络失败与 4xx/5xx 响应，作为验收单的只读证据。
 *
 * 无头浏览器与 CDP 的底层能力集中在 ./cdpBrowser（可被其它需要浏览器抓取的模块复用）；
 * 本文件只负责验收证据的 URL 校验、持久化、截图读取与摘要。
 * 浏览器不可用时返回清晰错误，不影响任务本身；证据截图保存在数据目录 evidence/<taskId>/ 下，不写入工作区仓库。
 */
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { BadRequestError } from './types';
import { capturePageWithBrowser } from './cdpBrowser';
import type { BrowserNetworkFailure } from './cdpBrowser';

export { findBrowserExecutable } from './cdpBrowser';
export { capturePageWithBrowser };
export type { BrowserCaptureResult, BrowserNetworkFailure } from './cdpBrowser';

export interface BrowserEvidence {
  id: string;
  taskId: string;
  stepId: string | null;
  url: string;
  finalUrl: string;
  title: string;
  status: 'passed' | 'failed';
  screenshotFile: string | null;
  consoleErrors: string[];
  networkFailures: BrowserNetworkFailure[];
  error: string | null;
  createdAt: number;
}

export interface BrowserEvidenceRepository {
  insertBrowserEvidence(evidence: BrowserEvidence): void;
  listBrowserEvidenceByTask(taskId: string): BrowserEvidence[];
  getBrowserEvidence(id: string): BrowserEvidence | null;
}

export interface CaptureBrowserEvidenceInput {
  taskId: string;
  stepId?: string | null;
  url: string;
  waitMs?: number;
  fullPage?: boolean;
  timeoutMs?: number;
}

const MAX_TEXT_CHARS = 600;

export function validateEvidenceUrl(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) throw new BadRequestError('缺少要验收的页面地址 url');
  if (text.length > 2048) throw new BadRequestError('页面地址过长（最多 2048 字符）');
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new BadRequestError('页面地址不是合法 URL，请包含 http:// 或 https://');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BadRequestError('浏览器验收只支持 http/https 地址');
  }
  return parsed.toString();
}

function clipText(v: unknown, max = MAX_TEXT_CHARS): string {
  const t = String(v ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function publicEvidencePath(taskId: string, id: string): string {
  return `evidence/${taskId}/${id}.png`;
}

/** 采集并持久化一条浏览器证据；截图文件保存在数据目录，元数据写入仓库。 */
export async function captureBrowserEvidence(
  repo: BrowserEvidenceRepository,
  dataDir: string,
  input: CaptureBrowserEvidenceInput
): Promise<BrowserEvidence> {
  const url = validateEvidenceUrl(input.url);
  if (!input.taskId) throw new BadRequestError('缺少任务 ID');
  const id = `be-${randomUUID()}`;
  const createdAt = Date.now();
  let title = '';
  let finalUrl = url;
  let screenshotFile: string | null = null;
  let consoleErrors: string[] = [];
  let networkFailures: BrowserNetworkFailure[] = [];
  let error: string | null = null;

  try {
    const result = await capturePageWithBrowser(url, { waitMs: input.waitMs, fullPage: input.fullPage, timeoutMs: input.timeoutMs });
    title = result.title;
    finalUrl = result.finalUrl;
    consoleErrors = result.consoleErrors;
    networkFailures = result.networkFailures;
    const rel = publicEvidencePath(input.taskId, id);
    const abs = path.join(dataDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, result.screenshotPng);
    screenshotFile = rel;
  } catch (e: any) {
    error = clipText(e?.message || e || '浏览器证据采集失败', 1200);
  }

  const failed = !!error || consoleErrors.length > 0 || networkFailures.length > 0;
  const evidence: BrowserEvidence = {
    id,
    taskId: input.taskId,
    stepId: input.stepId ?? null,
    url,
    finalUrl,
    title,
    status: failed ? 'failed' : 'passed',
    screenshotFile,
    consoleErrors,
    networkFailures,
    error,
    createdAt,
  };
  repo.insertBrowserEvidence(evidence);
  return evidence;
}

export function readEvidenceScreenshot(dataDir: string, evidence: BrowserEvidence | null | undefined): Buffer | null {
  if (!evidence?.screenshotFile) return null;
  // 截图路径只允许落在数据目录 evidence/ 下，且必须等于该证据自己的固定路径，杜绝目录穿越与跨任务读取。
  const evidenceRoot = path.resolve(dataDir, 'evidence');
  const expected = path.resolve(evidenceRoot, evidence.taskId, `${evidence.id}.png`);
  const abs = path.resolve(dataDir, evidence.screenshotFile);
  if (abs !== expected || !abs.startsWith(evidenceRoot + path.sep)) return null;
  try {
    return fs.readFileSync(abs);
  } catch {
    return null;
  }
}

/** 验收单/界面使用的简短证据摘要。 */
export function evidenceSummary(evidence: BrowserEvidence): string {
  if (evidence.status === 'passed') return `页面 ${evidence.title || evidence.finalUrl} 加载正常，无控制台错误与网络失败`;
  const parts: string[] = [];
  if (evidence.error) parts.push(`采集失败：${evidence.error}`);
  if (evidence.consoleErrors.length) parts.push(`${evidence.consoleErrors.length} 个控制台/运行时错误`);
  if (evidence.networkFailures.length) parts.push(`${evidence.networkFailures.length} 个网络失败或 4xx/5xx 响应`);
  return parts.join('；') || '页面验收存在问题';
}
