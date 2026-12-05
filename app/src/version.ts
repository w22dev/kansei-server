import pkg from '../package.json' with { type: 'json' };

declare const KANSEI_VERSION: string | undefined;
/** Kansei's version, from app/package.json (or overridden at compile time via KANSEI_VERSION for prerelease builds). */
export const VERSION: string = typeof KANSEI_VERSION === 'string' && KANSEI_VERSION ? KANSEI_VERSION : pkg.version;

declare const KANSEI_BUILD: string | undefined;
/**
 * What this server was built from, when it is the one packed into the Mac app (`scripts/build-server.sh` sets it).
 * The app compares it with its own copy to tell that the running server is from an older version of the app.
 */
export const BUILD: string | null = typeof KANSEI_BUILD === 'string' ? KANSEI_BUILD : null;
