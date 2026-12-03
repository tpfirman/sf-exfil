import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { Flags, SfCommand } from '@salesforce/sf-plugins-core';
import { connectToOrg, listOrgs, stateDir } from '@sf-exfil/engine';
import { createApp } from '../../server/app.js';
import { openWithDesktop, sfLoginWeb } from '../../server/os.js';
import { newToken } from '../../server/security.js';
import { pluginVersion } from '../../shared/version.js';

export type UiResult = { url: string };

export default class Ui extends SfCommand<UiResult> {
  public static override readonly summary = 'Open the sf-exfil web UI in your browser.';
  public static override readonly description =
    'Starts a local server on 127.0.0.1 that only this computer can reach, protected by a one-time session token in the link. Pick an org, choose data and options, and run read-only exports with live progress. Press Ctrl+C to stop.';
  public static override readonly examples = ['<%= config.bin %> <%= command.id %>', '<%= config.bin %> <%= command.id %> --target-org myOrg'];

  public static override readonly flags = {
    'target-org': Flags.string({ char: 'o', summary: 'Org alias or username to preselect.' }),
    port: Flags.integer({ summary: 'Port to listen on (default: a free port).', min: 1024, max: 65535 }),
    open: Flags.boolean({ default: true, allowNo: true, summary: 'Open the link in your browser (--no-open just prints it).' }),
  };

  public async run(): Promise<UiResult> {
    const { flags } = await this.parse(Ui);
    const token = newToken();
    let port = flags.port ?? 0;
    const uiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'ui');
    const { app, runs } = createApp({
      token,
      port: () => port,
      toolVersion: pluginVersion(),
      sfCli: `${this.config.name}@${this.config.version}`,
      home: os.homedir(),
      profilesDir: path.join(stateDir(), 'profiles'),
      uiDir,
      listOrgs: () => listOrgs(),
      connect: (org) => connectToOrg(org),
      login: sfLoginWeb,
      openFolder: (dir) => openWithDesktop(dir),
    });
    await app.listen({ host: '127.0.0.1', port });
    const addr = app.server.address();
    if (addr && typeof addr === 'object') port = addr.port;

    const fragment = new URLSearchParams({ t: token, ...(flags['target-org'] ? { org: flags['target-org'] } : {}) });
    const url = `http://127.0.0.1:${port}/#${fragment.toString()}`;
    this.log(`sf-exfil UI running at ${url}`);
    this.log('Only this computer can reach it. Keep the link private: it contains your session token.');
    this.log('Press Ctrl+C to stop.');
    if (flags.open) await openWithDesktop(url).catch(() => this.warn('Could not open a browser; open the link above.'));

    await new Promise<void>((resolve) => {
      let stopping = false;
      const onSigint = () => {
        if (stopping) process.exit(130);
        stopping = true;
        if (runs.active) {
          this.warn('Pausing the running export… (press Ctrl+C again to quit immediately)');
          runs.pause();
        }
        void runs
          .settled()
          .then(() => app.close())
          .then(() => {
            process.off('SIGINT', onSigint);
            resolve();
          });
      };
      process.on('SIGINT', onSigint);
    });
    return { url: `http://127.0.0.1:${port}/` };
  }
}
