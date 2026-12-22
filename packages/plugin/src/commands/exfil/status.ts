import { Flags, SfCommand } from '@salesforce/sf-plugins-core';
import { inspectResume, type ResumeSummary } from '@sf-exfil/engine';

export type StatusJson = { found: boolean; export?: ResumeSummary };

export default class Status extends SfCommand<StatusJson> {
  public static override readonly summary = 'Show the interrupted or partial export in an output folder, if there is one.';
  public static override readonly description =
    'Reads the folder\'s journal (.sf-exfil/run.db) without changing it or contacting Salesforce. A finished export leaves no journal. Continue an export with "sf exfil run --resume <folder>".';
  public static override readonly examples = ['<%= config.bin %> <%= command.id %> --output-dir ~/sf-exfil/prod'];

  public static override readonly flags = {
    'output-dir': Flags.directory({ char: 'd', required: true, exists: true, summary: 'The export\'s output folder.' }),
  };

  public async run(): Promise<StatusJson> {
    const { flags } = await this.parse(Status);
    const dir = flags['output-dir'];
    const found = inspectResume(dir);
    if (!found) {
      this.log(`No interrupted or partial export in ${dir}.`);
      return { found: false };
    }
    const o = found.objects;
    const what = found.status === 'partial' ? 'finished with errors' : found.status === 'paused' ? 'paused' : 'interrupted';
    this.log(`Export ${what}, started ${found.startedAt}${found.finishedAt ? `, finished ${found.finishedAt}` : ''}.`);
    this.log(`  Org:      ${found.orgId}`);
    this.log(`  Output:   ${found.config.writer}, ${found.config.baseName}${found.config.encrypt ? ' (encrypted)' : ''}`);
    this.log(`  Objects:  ${o.done} done, ${o.failed} failed, ${o.pending} to do (of ${o.total})`);
    if (found.files.done || found.files.failed) this.log(`  Files:    ${found.files.done} downloaded, ${found.files.failed} failed`);
    if (found.retryUntil) this.log(`  Retry what failed by re-running before ${found.retryUntil}; after that it starts over.`);
    this.log(`\nContinue it: sf exfil run --resume ${dir}`);
    return { found: true, export: found };
  }
}
