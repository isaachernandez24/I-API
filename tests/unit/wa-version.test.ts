import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  compareWaVersions,
  fetchLiveWaVersion,
  formatWaVersion,
  getInstalledBaileysVersion,
  isBreakingWaVersionChange,
  isVersionOutdatedCode,
  parseWaVersion
} from '../../src/providers/whatsapp/wa-version.js';

test('parseWaVersion valida cadenas y tuplas correctamente', () => {
  assert.deepEqual(parseWaVersion('2.3000.1058830643'), [2, 3000, 1058830643]);
  assert.deepEqual(parseWaVersion([2, 3000, 1058830643]), [2, 3000, 1058830643]);
  assert.equal(parseWaVersion('1.0.0'), null);
  assert.equal(parseWaVersion('2.3000'), null);
  assert.equal(parseWaVersion('abc'), null);
  assert.equal(parseWaVersion(null), null);
});

test('formatWaVersion y compareWaVersions ordenan versiones correctamente', () => {
  assert.equal(formatWaVersion([2, 3000, 1058830643]), '2.3000.1058830643');
  assert.equal(formatWaVersion(undefined), undefined);
  assert.equal(compareWaVersions('2.3000.1058448691', '2.3000.1058830643'), -1);
  assert.equal(compareWaVersions('2.3000.1058830643', '2.3000.1058830643'), 0);
  assert.equal(compareWaVersions('2.3000.1059000000', '2.3000.1058830643'), 1);
  assert.equal(compareWaVersions('invalida', '2.3000.1058830643'), null);
});

test('isBreakingWaVersionChange ignora compilaciones menores diarias y solo marca cambios major/minor', () => {
  // Compilaciones diarias de Meta (solo cambia el 3er segmento): NO bloquean el envío
  assert.equal(isBreakingWaVersionChange('2.3000.1059376159', '2.3000.1059381131'), false);
  assert.equal(isBreakingWaVersionChange('2.3000.1058830643', '2.3000.1059400149'), false);
  // Cambio de rama minor o major: SÍ es cambio importante
  assert.equal(isBreakingWaVersionChange('2.3000.1059376159', '2.3001.1000000000'), true);
  assert.equal(isBreakingWaVersionChange('2.3000.1059376159', '3.0.1000000000'), true);
  assert.equal(isBreakingWaVersionChange(undefined, '2.3000.1059381131'), false);
});

test('isVersionOutdatedCode detecta 405, 426 y mensajes de cliente desactualizado', () => {
  assert.equal(isVersionOutdatedCode(405), true);
  assert.equal(isVersionOutdatedCode(426), true);
  assert.equal(isVersionOutdatedCode(500, 'Unexpected server response: 405'), true);
  assert.equal(isVersionOutdatedCode(undefined, 'client_outdated'), true);
  assert.equal(isVersionOutdatedCode(401, 'logged out'), false);
  assert.equal(isVersionOutdatedCode(515, 'restart required'), false);
});

test('getInstalledBaileysVersion devuelve la versión real de @whiskeysockets/baileys', () => {
  const version = getInstalledBaileysVersion();
  assert.match(version, /^\d+\.\d+\.\d+/);
});

test('fetchLiveWaVersion prioriza web.whatsapp.com y cae a baileys-github o fallback sin lanzar error', async () => {
  const live = await fetchLiveWaVersion({
    fetchWaWeb: async () => ({ version: [2, 3000, 1058830643], isLatest: true }),
    fetchBaileys: async () => ({ version: [2, 3000, 1058448691], isLatest: true })
  });
  assert.equal(live.source, 'wa-web');
  assert.equal(live.formatted, '2.3000.1058830643');
  assert.equal(live.isLatest, true);

  const githubFallback = await fetchLiveWaVersion({
    fetchWaWeb: async () => ({ version: [2, 3000, 1000000000], isLatest: false }),
    fetchBaileys: async () => ({ version: [2, 3000, 1058448691], isLatest: true })
  });
  assert.equal(githubFallback.source, 'baileys-github');
  assert.equal(githubFallback.formatted, '2.3000.1058448691');
  assert.equal(githubFallback.isLatest, true);

  const safeFallback = await fetchLiveWaVersion({
    fetchWaWeb: async () => {
      throw new Error('network error');
    },
    fetchBaileys: async () => {
      throw new Error('github down');
    }
  });
  assert.equal(safeFallback.source, 'fallback');
  assert.equal(safeFallback.isLatest, false);
  assert.match(safeFallback.formatted, /^2\.3000\.\d+$/);
});
