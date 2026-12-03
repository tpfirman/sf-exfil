import os from 'node:os';
import { type DiagError, loadLastError, nativeModuleInfo, type NativeModuleInfo } from '@sf-exfil/engine';
import { pluginVersion } from './version.js';

export type DiagResult = {
  sfExfil: string;
  sfCli: string;
  node: string;
  abi: string;
  os: string;
  arch: string;
  native: NativeModuleInfo[];
  lastError?: DiagError;
};

/** Versions and the sanitised last error only: no org data, messages, tokens or paths. */
export async function collectDiag(sfCli: string): Promise<DiagResult> {
  const lastError = await loadLastError();
  return {
    sfExfil: pluginVersion(),
    sfCli,
    node: process.version,
    abi: process.versions.modules,
    os: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    native: await nativeModuleInfo(),
    ...(lastError ? { lastError } : {}),
  };
}

/** The report as Markdown, ready to paste into a GitHub issue. */
export function formatDiag(r: DiagResult): string[] {
  const lines = [
    '```',
    `sf-exfil: ${r.sfExfil}`,
    `sf CLI:   ${r.sfCli}`,
    `node:     ${r.node} (ABI ${r.abi})`,
    `os:       ${r.os} ${r.arch}`,
    ...r.native.map((n) => `${n.name.padEnd(9)} ${n.ok ? n.version : `FAILED (${n.error})`}`),
  ];
  if (r.lastError) {
    lines.push(`last error: ${r.lastError.name}${r.lastError.code ? ` (${r.lastError.code})` : ''} at ${r.lastError.at}`);
    for (const f of r.lastError.stack) lines.push(`  ${f}`);
  }
  lines.push('```');
  return lines;
}
