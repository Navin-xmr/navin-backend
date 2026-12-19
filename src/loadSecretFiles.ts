import { readFileSync } from 'node:fs';

/**
 * `<NAME>_FILE` support for secrets (#1003): when `NAME` is unset and
 * `NAME_FILE` points at a file (Docker/Kubernetes secret mount, secret-manager
 * sidecar), the file's trimmed contents become `NAME`. The value is never
 * logged and the path error does not echo file contents.
 */
const FILE_BACKED_SECRETS = ['STELLAR_SECRET_KEY'] as const;

export function loadSecretFiles(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of FILE_BACKED_SECRETS) {
    const path = env[`${name}_FILE`];
    if (!path || env[name]) continue;
    try {
      const value = readFileSync(path, 'utf8').trim();
      if (value) env[name] = value;
    } catch {
      throw new Error(`${name}_FILE is set but the file at ${path} could not be read`);
    }
  }
}

loadSecretFiles();
