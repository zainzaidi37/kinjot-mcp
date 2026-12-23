import { createRequire } from 'node:module';

/**
 * The running version comes from package.json so the CLI, the MCP initialize
 * handshake (`serverInfo.version`) and {@link CLIENT} report the same value.
 * `../package.json` resolves from both `src/version.ts` and built
 * `dist/version.js`, each one directory below the package root. npm ships
 * package.json in global installs too.
 */
export const VERSION: string = (
  createRequire(import.meta.url)('../package.json') as { version: string }
).version;

/**
 * Names this build in every request and inside every sealed part, so a server
 * can tell one version to stop (`docs/contracts/encrypted-space-capture.md` §3).
 */
export const CLIENT = `kinjot/${VERSION}`.slice(0, 64);
