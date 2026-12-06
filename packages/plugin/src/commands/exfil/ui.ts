import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { Flags, SfCommand } from '@salesforce/sf-plugins-core';
import { connectToOrg, listOrgs, stateDir } from '@sf-exfil/engine';
import { createApp } from '../../server/app.js';
import { openWithDesktop, sfLoginWeb } from '../../server/os.js';
import { newToken } from '../../server/security.js';
import { SessionTokens } from '../../server/sessions.js';
import { pluginVersion } from '../../shared/version.js';

export type UiResult = { url: string };

export default class Ui extends SfCommand<UiResult> {
  public static override readonly summary = 'Open the sf-exfil web UI in your browser.';
  public static override readonly description =
    'Starts a local server on 127.0.0.1 that only this computer can reach, protected by a private link that is exchanged for a session token when the page opens. Pick an org, choose data and options, and run read-only exports with live progress. Press Ctrl+C to stop.';
  public static override readonly examples = ['<%= config.bin %> <%= command.id %>', '<%= config.bin %> <%= command.id %> --target-org myOrg'];

  public static override readonly flags = {
    'target-org': Flags.string({ char: 'o', summary: 'Org alias or username to preselect.' }),
    port: Flags.integer({ summary: 'Port to listen on (default: a free port).', min: 1024, max: 65535 }),
    open: Flags.boolean({ default: true, allowNo: true, summary: 'Open the link in your browser (--no-open just prints it).' }),
  };

  public async run(): Promise<UiResult> {
    const { flags } = await this.parse(Ui);
    // Two launch tokens: the opener's link ends up in process command lines (visible to other local
    // users), so it works once; the printed link stays in this terminal and can be reused.
    const openerToken = flags.open ? newToken() : undefined;
    const printedToken = newToken();
    let port = flags.port ?? 0;
    const uiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'ui');
    const { app, runs } = createApp({
      tokens: new SessionTokens({ printed: printedToken, ...(openerToken ? { opener: openerToken } : {}) }),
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

    const link = (t: string) => {
      const fragment = new URLSearchParams({ t, ...(flags['target-org'] ? { org: flags['target-org'] } : {}) });
      return `http://127.0.0.1:${port}/#${fragment.toString()}`;
    };
    this.log(`sf-exfil UI running at ${link(printedToken)}`);
    this.log('Only this computer can reach it. Keep the link private: it opens a session.');
    if (flags.open) this.log('If you close the browser tab, open the link above to come back.');
    this.log('Press Ctrl+C to stop.');
    if (openerToken) await openWithDesktop(link(openerToken)).catch(() => this.warn('Could not open a browser; open the link above.'));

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
