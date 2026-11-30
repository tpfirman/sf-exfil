import { Flags, SfCommand } from '@salesforce/sf-plugins-core';
import { checkPermissions, connectWithOrg, type DiscoveredObject, discover, isExportable, readLimits, remainingPct, saveLastError } from '@sf-exfil/engine';

export type ObjectsListJson = { objects: DiscoveredObject[]; warnings: string[]; apiRemainingPct?: number };

export default class ObjectsList extends SfCommand<ObjectsListJson> {
  public static override readonly summary = 'List the objects sf-exfil can export from an org, with record counts.';
  public static override readonly description =
    'Shows how each object is classified (standard, custom, managed, history, system) and whether "All business data" selects it. Costs a few API calls.';
  public static override readonly examples = ['<%= config.bin %> <%= command.id %> -o prod', '<%= config.bin %> <%= command.id %> -o prod --all --json'];

  public static override readonly flags = {
    'target-org': Flags.requiredOrg({ char: 'o' }),
    all: Flags.boolean({ summary: 'Also show system, unsupported, Big and External objects.' }),
    category: Flags.string({
      multiple: true,
      options: ['standard', 'custom', 'managed', 'history', 'system', 'bigObject', 'external', 'unsupported'],
      summary: 'Only these categories.',
    }),
  };

  public async run(): Promise<ObjectsListJson> {
    const { flags } = await this.parse(ObjectsList);
    try {
      const { conn, info } = await connectWithOrg(flags['target-org']);
      const [objects, perms, limits] = await Promise.all([
        discover(conn),
        checkPermissions(conn).catch(() => undefined),
        readLimits(conn).catch(() => undefined),
      ]);
      const shown = objects.filter((o) => (flags.category ? flags.category.includes(o.category) : flags.all || (isExportable(o) && o.category !== 'system')));
      this.table({
        data: shown.map((o) => ({
          name: o.name,
          category: o.category,
          namespace: o.namespace ?? '',
          records: o.approxCount ?? '',
          business: o.businessDefault ? 'yes' : '',
          note: o.note ?? '',
        })),
        columns: ['name', 'category', 'namespace', 'records', 'business', 'note'],
      });
      const warnings = perms?.warnings ?? [];
      for (const w of warnings) this.warn(w);
      const pct = remainingPct(limits?.DailyApiRequests);
      this.log(
        `\n${shown.length} of ${objects.length} objects shown (org ${info.orgId}, API v${info.apiVersion}).` +
          (pct !== undefined ? ` Daily API calls remaining: ${Math.round(pct)}%.` : ''),
      );
      return { objects: shown, warnings, ...(pct !== undefined ? { apiRemainingPct: pct } : {}) };
    } catch (e) {
      await saveLastError(e);
      throw e;
    }
  }
}
