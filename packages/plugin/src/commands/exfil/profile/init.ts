import { access, writeFile } from 'node:fs/promises';
import { Flags, SfCommand } from '@salesforce/sf-plugins-core';
import { exampleProfile, type Profile } from '@sf-exfil/engine';

export default class ProfileInit extends SfCommand<{ path: string; profile: Profile }> {
  public static override readonly summary = 'Write a starter export profile you can edit and pass to "sf exfil run --profile".';
  public static override readonly examples = ['<%= config.bin %> <%= command.id %> --target-org prod --output-file prod.json'];

  public static override readonly flags = {
    'target-org': Flags.string({ char: 'o', summary: 'Org alias or username to put in the profile.' }),
    'output-file': Flags.file({ char: 'f', default: 'sf-exfil-profile.json', summary: 'Where to write the profile.' }),
    force: Flags.boolean({ summary: 'Overwrite an existing file.' }),
  };

  public async run(): Promise<{ path: string; profile: Profile }> {
    const { flags } = await this.parse(ProfileInit);
    const file = flags['output-file'];
    if (!flags.force) {
      const exists = await access(file).then(
        () => true,
        () => false,
      );
      if (exists) throw new Error(`${file} already exists (use --force to overwrite).`);
    }
    const profile = exampleProfile(flags['target-org']);
    await writeFile(file, `${JSON.stringify(profile, null, 2)}\n`);
    this.logSuccess(`Wrote ${file}. Edit it, then run: sf exfil run --profile ${file}`);
    return { path: file, profile };
  }
}
