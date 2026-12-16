import { readFileSync } from 'fs';
import path from 'path';
import {
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  WAVersion
} from '@whiskeysockets/baileys';

export type WaVersionSource = 'wa-web' | 'baileys-github' | 'override' | 'fallback';

export interface ResolvedWaVersion {
  version: WAVersion;
  formatted: string;
  source: WaVersionSource;
  isLatest: boolean;
  fetchedAt: string;
}

export interface WaVersionFetchDeps {
  fetchWaWeb?: () => Promise<{ version: WAVersion; isLatest: boolean }>;
  fetchBaileys?: () => Promise<{ version: WAVersion; isLatest: boolean }>;
}

const VERSION_OUTDATED_PATTERNS = [
  /client[_\s-]?outdated/i,
  /version[_\s-]?outdated/i,
  /upgrade\s+required/i,
  /unexpected server response:\s*405/i
];

let cachedBaileysPkgVersion: string | null = null;

/**
 * Lee la versión instalada de @whiskeysockets/baileys una sola vez desde node_modules o package.json.
 */
export function getInstalledBaileysVersion(): string {
  if (cachedBaileysPkgVersion) return cachedBaileysPkgVersion;
  const candidates = [
    path.resolve(process.cwd(), 'node_modules', '@whiskeysockets', 'baileys', 'package.json'),
    path.resolve(__dirname, '..', '..', '..', 'node_modules', '@whiskeysockets', 'baileys', 'package.json')
  ];
  for (const pkgPath of candidates) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
      if (typeof pkg.version === 'string' && pkg.version) {
        cachedBaileysPkgVersion = pkg.version;
        return cachedBaileysPkgVersion;
      }
    } catch {
      // Probar siguiente ruta
    }
  }
  try {
    const rootPkg = JSON.parse(readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    const dep = rootPkg.dependencies?.['@whiskeysockets/baileys'];
    if (typeof dep === 'string' && dep) {
      cachedBaileysPkgVersion = dep.replace(/^[^\d]*/, '') || dep;
      return cachedBaileysPkgVersion;
    }
  } catch {
    // Fallback
  }
  cachedBaileysPkgVersion = 'unknown';
  return cachedBaileysPkgVersion;
}

export function formatWaVersion(version?: WAVersion | null): string | undefined {
  if (!version || version.length !== 3) return undefined;
  return `${version[0]}.${version[1]}.${version[2]}`;
}

export function parseWaVersion(input: unknown): WAVersion | null {
  if (Array.isArray(input) && input.length === 3) {
    const nums = input.map((v) => (typeof v === 'number' ? v : Number(v)));
    if (
      nums.every((n) => Number.isInteger(n) && n >= 0) &&
      nums[0] >= 2 &&
      nums[2] > 0
    ) {
      return [nums[0], nums[1], nums[2]];
    }
    return null;
  }

  if (typeof input === 'string') {
    const trimmed = input.trim();
    const match = trimmed.match(/^(\d+)\.(\d+)\.(\d+)$/);
    if (!match) return null;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    const patch = Number(match[3]);
    if (major >= 2 && minor >= 0 && patch > 0) {
      return [major, minor, patch];
    }
  }

  return null;
}

/**
 * Compara dos versiones WA Web ([major, minor, patch] o "a.b.c").
 * Devuelve -1 si a < b, 0 si iguales, 1 si a > b (o null si alguna es inválida).
 */
export function compareWaVersions(
  a?: WAVersion | string | null,
  b?: WAVersion | string | null
): number | null {
  const va = parseWaVersion(a);
  const vb = parseWaVersion(b);
  if (!va || !vb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (va[i] < vb[i]) return -1;
    if (va[i] > vb[i]) return 1;
  }
  return 0;
}

/**
 * Determina si la diferencia entre versión activa y oficial corresponde a un
 * cambio de rama/protocolo (major o minor, ej. 2.3000.x -> 2.3001.x o 3.x.x).
 * Las compilaciones diarias de Meta solo incrementan el tercer número
 * (client_revision) y NO impiden el envío de mensajes en sesiones conectadas.
 */
export function isBreakingWaVersionChange(
  active?: WAVersion | string | null,
  latest?: WAVersion | string | null
): boolean {
  const va = parseWaVersion(active);
  const vb = parseWaVersion(latest);
  if (!va || !vb) return false;
  if (va[0] < vb[0]) return true;
  if (va[0] === vb[0] && va[1] < vb[1]) return true;
  return false;
}

/**
 * Detecta si un corte de Baileys indica que WhatsApp Web rechazó la versión del cliente.
 * Código 405 (Connection Failure / client outdated) o 426 (Upgrade Required).
 */
export function isVersionOutdatedCode(statusCode?: number, errorMessage?: string): boolean {
  if (statusCode === 405 || statusCode === 426) return true;
  if (errorMessage && VERSION_OUTDATED_PATTERNS.some((re) => re.test(errorMessage))) {
    return true;
  }
  return false;
}

/**
 * Obtiene la versión más reciente de WhatsApp Web en vivo:
 * 1) Directo de web.whatsapp.com/sw.js vía Baileys fetchLatestWaWebVersion (fuente real de Meta).
 * 2) Fallback al repositorio oficial de Baileys (fetchLatestBaileysVersion).
 * 3) Fallback a la tupla embebida si ambas consultas fallan (nunca lanza excepción).
 */
export async function fetchLiveWaVersion(deps: WaVersionFetchDeps = {}): Promise<ResolvedWaVersion> {
  const fetchWaWeb = deps.fetchWaWeb ?? (() => fetchLatestWaWebVersion({}));
  const fetchBaileys = deps.fetchBaileys ?? (() => fetchLatestBaileysVersion({}));
  const nowIso = new Date().toISOString();

  let fallbackVersion: WAVersion | null = null;

  try {
    const waRes = await fetchWaWeb();
    const parsed = parseWaVersion(waRes.version);
    if (parsed) {
      fallbackVersion = parsed;
      if (waRes.isLatest) {
        return {
          version: parsed,
          formatted: formatWaVersion(parsed)!,
          source: 'wa-web',
          isLatest: true,
          fetchedAt: nowIso
        };
      }
    }
  } catch {
    // Continuar con fallback de Baileys GitHub
  }

  try {
    const ghRes = await fetchBaileys();
    const parsed = parseWaVersion(ghRes.version);
    if (parsed) {
      fallbackVersion = parsed;
      if (ghRes.isLatest) {
        return {
          version: parsed,
          formatted: formatWaVersion(parsed)!,
          source: 'baileys-github',
          isLatest: true,
          fetchedAt: nowIso
        };
      }
    }
  } catch {
    // Continuar con fallback embebido
  }

  const finalVersion: WAVersion = fallbackVersion ?? [2, 3000, 1030000000];
  return {
    version: finalVersion,
    formatted: formatWaVersion(finalVersion)!,
    source: 'fallback',
    isLatest: false,
    fetchedAt: nowIso
  };
}
