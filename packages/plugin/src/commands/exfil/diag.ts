import { SfCommand } from '@salesforce/sf-plugins-core';
import { collectDiag, type DiagResult, formatDiag } from '../../shared/diag.js';

export type { DiagResult } from '../../shared/diag.js';

export default class Diag extends SfCommand<DiagResult> {
  public static override readonly summary = 'Print a sanitised diagnostics report to paste into a GitHub issue.';
  public static override readonly description =
    'Contains tool, Node and OS versions, native module status, and the type and stack frames (file names only) of the last error. Never includes org data, object names, error messages, tokens or paths. Nothing is sent anywhere.';
  public static override readonly examples = ['<%= config.bin %> <%= command.id %>'];

  public async run(): Promise<DiagResult> {
    await this.parse(Diag);
    const result = await collectDiag(`${this.config.name}@${this.config.version}`);
    for (const line of formatDiag(result)) this.log(line);
    return result;
  }
}
