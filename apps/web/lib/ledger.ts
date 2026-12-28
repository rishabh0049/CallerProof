import path from 'node:path';
import { FileLedger, type Ledger, PostgresLedger } from 'callerproof/ledger';
import { headers } from 'next/headers';
import { allowedHosts, isAllowedHost, isAuthorized } from './security';

const store = globalThis as { callerproofLedger?: Ledger };

function open(): Ledger {
  if (process.env.DATABASE_URL) return new PostgresLedger(process.env.DATABASE_URL);
  // npm sets INIT_CWD to where the command was typed, not the workspace folder.
  const base = process.env.INIT_CWD ?? process.cwd();
  const directory = process.env.CALLERPROOF_LEDGER_DIR ?? '.callerproof';
  return new FileLedger(path.resolve(/* turbopackIgnore: true */ base, directory));
}

/**
 * The only way a page reaches data. Access is checked again here, so that a
 * mistake in routing configuration cannot expose the ledger on its own.
 */
export async function ledger(): Promise<Ledger> {
  const request = await headers();
  const hosts = allowedHosts(process.env.CALLERPROOF_DASHBOARD_HOSTS);
  if (
    !isAllowedHost(request.get('host'), hosts) ||
    !isAuthorized(request.get('authorization'), process.env.CALLERPROOF_DASHBOARD_TOKEN)
  ) {
    throw new Error('[ledger] Request refused');
  }
  store.callerproofLedger ??= open();
  return store.callerproofLedger;
}
