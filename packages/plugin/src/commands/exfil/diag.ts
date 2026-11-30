import os from 'node:os';
import { SfCommand } from '@salesforce/sf-plugins-core';
import { type DiagError, loadLastError, nativeModuleInfo, type NativeModuleInfo } from '@sf-exfil/engine';
import { pluginVersion } from '../../shared/version.js';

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

export default class Diag extends SfCommand<DiagResult> {
  public static override readonly summary = 'Print a sanitised diagnostics report to paste into a GitHub issue.';
  public static override readonly description =
    'Contains tool, Node and OS versions, native module status, and the type and stack frames (file names only) of the last error. Never includes org data, object names, error messages, tokens or paths. Nothing is sent anywhere.';
  public static override readonly examples = ['<%= config.bin %> <%= command.id %>'];

  public async run(): Promise<DiagResult> {
    await this.parse(Diag);
    const lastError = await loadLastError();
    const result: DiagResult = {
      sfExfil: pluginVersion(),
      sfCli: `${this.config.name}@${this.config.version}`,
      node: process.version,
      abi: process.versions.modules,
      os: `${os.platform()} ${os.release()}`,
      arch: os.arch(),
      native: await nativeModuleInfo(),
      ...(lastError ? { lastError } : {}),
    };
    this.log('```');
    this.log(`sf-exfil: ${result.sfExfil}`);
    this.log(`sf CLI:   ${result.sfCli}`);
    this.log(`node:     ${result.node} (ABI ${result.abi})`);
    this.log(`os:       ${result.os} ${result.arch}`);
    for (const n of result.native) this.log(`${n.name.padEnd(9)} ${n.ok ? n.version : `FAILED (${n.error})`}`);
    if (lastError) {
      this.log(`last error: ${lastError.name}${lastError.code ? ` (${lastError.code})` : ''} at ${lastError.at}`);
      for (const f of lastError.stack) this.log(`  ${f}`);
    }
    this.log('```');
    return result;
  }
}
