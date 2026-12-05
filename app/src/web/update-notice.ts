import type { UpdateInfo } from './api.ts';

/**
 * The notice of a newer Kansei above the rail's footer. This page is the connected server's, so its update is always
 * that server's, and the pill names the server: the Mac app, which has updates of its own too, mirrors the wording
 * (`UpdateNotice` in `apple/Kansei/Model/Updates.swift`).
 */
export interface UpdateNotice {
  version: string;
  /** What the pill calls the server: its computer's name as it reports it ("studio"), else the address it was opened at, else "server". */
  name: string;
  /** The pill in full, "Update studio · v0.5.2", which a narrow pill shortens. */
  label: string;
  /** What the pill says on hover. */
  help: string;
}

/**
 * Where the version whose notice was dismissed is kept. It says whose update it was, as the Mac app's keys do; a
 * browser keeps it per address, so each server has its own.
 */
export const DISMISSED_UPDATE_KEY = 'kansei.dismissedUpdate.server';

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

/**
 * The notice to show, or null when the server is up to date or this version's notice was dismissed. `address` is the
 * host this page was opened at: what the owner calls the server, as an environment's name is in the native app. It only
 * stands in for a server that reports no name.
 */
export function updateNotice(update: UpdateInfo | null, machine: string, address: string, dismissed: string | null): UpdateNotice | null {
  const version = update?.available ? update.latest : null;
  if (!version || version === dismissed) return null;
  const named = machine.trim() || (LOOPBACK.includes(address) ? '' : address.trim());
  const place = named || 'the server';
  const name = named || 'server';
  return {
    version, name,
    label: `Update ${name} · v${version}`,
    help: `Kansei v${version} is available for ${place}. Update the Kansei app on ${named || 'its Mac'}.`,
  };
}
