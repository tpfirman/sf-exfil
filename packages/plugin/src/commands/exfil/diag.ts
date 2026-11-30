import os from 'node:os';
import { SfCommand } from '@salesforce/sf-plugins-core';
import { ENGINE_NAME, nativeModuleInfo, type NativeModuleInfo } from '@sf-exfil/engine';

export type DiagResult = {
  tool: string;
  node: string;
  platform: string;
  arch: string;
  abi: string;
  native: NativeModuleInfo[];
};

export default class Diag extends SfCommand<DiagResult> {
  public static override readonly summary = 'Print a sanitised diagnostics report to paste into a GitHub issue.';
  public static override readonly description =
    'Contains tool, Node and OS versions only. Never includes org data, object names, tokens or file paths.';
  public static override readonly examples = ['<%= config.bin %> <%= command.id %>'];

  public async run(): Promise<DiagResult> {
    await this.parse(Diag);
    const result: DiagResult = {
      tool: `${ENGINE_NAME} (${this.config.name}@${this.config.version})`,
      node: process.version,
      platform: `${os.platform()} ${os.release()}`,
      arch: os.arch(),
      abi: process.versions.modules,
      native: await nativeModuleInfo(),
    };
    const { native, ...rest } = result;
    for (const [k, v] of Object.entries(rest)) this.log(`${k}: ${v}`);
    for (const n of native) this.log(`${n.name}: ${n.ok ? n.version : `FAILED (${n.error})`}`);
    return result;
  }
}
