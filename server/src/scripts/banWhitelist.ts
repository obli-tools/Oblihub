import '../env';
import { db } from '../db';
import { banWhitelistService } from '../services/banWhitelist.service';
import { canonicalIpEntry } from '../services/aiKeys/ipEntries';

/**
 * Host-side CLI for the global ban whitelist (for an operator on the host over SSH, e.g. locked
 * out by a ban). Same code path as PUT /api/bans/whitelist: validation, lifting of the bans it
 * covers (Obliguard delete-through), nginx ban_map rewrite + reload.
 *
 *   docker exec <server container> node dist/src/scripts/banWhitelist.js list
 *   docker exec <server container> node dist/src/scripts/banWhitelist.js add <ip|cidr> [note…]
 *   docker exec <server container> node dist/src/scripts/banWhitelist.js remove <ip|cidr>
 *
 * The running server picks the change up within 10 s (cache).
 */
const USAGE = 'usage: banWhitelist.js list | add <ip|cidr> [note…] | remove <ip|cidr>';

async function main(): Promise<number> {
  const [cmd, target, ...rest] = process.argv.slice(2);
  const current = await banWhitelistService.list();

  if (cmd === 'list' || !cmd) {
    if (!current.length) console.log('(whitelist empty)');
    for (const e of current) console.log(`${e.entry}${e.note ? `\t${e.note}` : ''}`);
    return cmd ? 0 : 1;
  }

  if (cmd !== 'add' && cmd !== 'remove') { console.error(USAGE); return 2; }
  const entry = target ? canonicalIpEntry(target) : null;
  if (!entry) { console.error(`invalid address or CIDR range: ${target ?? '(missing)'}\n${USAGE}`); return 2; }

  if (cmd === 'add') {
    if (current.some((e) => e.entry === entry)) { console.log(`${entry} is already whitelisted`); return 0; }
    const note = (rest.join(' ').trim() || 'Added from the host (CLI)');
    const res = await banWhitelistService.replace([...current, { entry, note }]);
    console.log(`${entry} whitelisted (${res.entries.length} entries)${res.lifted ? `, ${res.lifted} active ban(s) lifted` : ''}`);
    return 0;
  }

  if (!current.some((e) => e.entry === entry)) { console.log(`${entry} is not in the whitelist`); return 0; }
  const res = await banWhitelistService.replace(current.filter((e) => e.entry !== entry));
  console.log(`${entry} removed (${res.entries.length} entries left)`);
  return 0;
}

main()
  .then(async (code) => {
    // Let the fire-and-forget Obliguard delete-through of lifted bans finish before exiting.
    await new Promise((r) => setTimeout(r, 3000));
    await db.destroy().catch(() => {});
    process.exit(code);
  })
  .catch(async (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    await db.destroy().catch(() => {});
    process.exit(1);
  });
