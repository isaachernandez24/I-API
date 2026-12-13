import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  disconnectAction,
  disconnectReasonName,
  MAX_BACKOFF_MS,
  reconnectDelayMs
} from '../../src/providers/whatsapp/disconnect-policy.js';

type PostgresAuthModule = typeof import('../../src/providers/whatsapp/postgres.auth.js');
let enqueueTenantWrite: PostgresAuthModule['enqueueTenantWrite'];

before(async () => {
  process.env.ADMIN_MASTER_KEY ??= 'clave_de_pruebas_unitarias_de_mas_de_32_caracteres';
  ({ enqueueTenantWrite } = await import('../../src/providers/whatsapp/postgres.auth.js'));
});

test('solo el cierre desde el teléfono (401) borra la sesión', () => {
  assert.equal(disconnectAction(401), 'cerrar-sesion');
});

test('sesión dañada (500) y desajuste multidispositivo (411) reconectan con las credenciales guardadas', () => {
  assert.equal(disconnectAction(500), 'reconectar');
  assert.equal(disconnectAction(411), 'reconectar');
});

test('número restringido (403) y sesión en otro lugar (440) no reintentan', () => {
  assert.equal(disconnectAction(403), 'detener');
  assert.equal(disconnectAction(440), 'detener');
});

test('515 reinicia y los cortes de red o sin código reconectan', () => {
  assert.equal(disconnectAction(515), 'reiniciar');
  for (const code of [408, 428, 503, undefined, 999]) assert.equal(disconnectAction(code), 'reconectar', String(code));
});

test('el motivo del cierre se describe para el registro', () => {
  assert.equal(disconnectReasonName(500), 'sesión dañada');
  assert.equal(disconnectReasonName(405), 'versión de WhatsApp Web desactualizada');
  assert.equal(disconnectAction(405), 'reconectar');
  assert.equal(disconnectReasonName(undefined), 'sin código');
  assert.equal(disconnectReasonName(999), 'desconocido');
});

test('reconnectDelayMs crece exponencialmente y se topa en 5 minutos sin desbordar', () => {
  assert.equal(reconnectDelayMs(1), 4_000);
  assert.equal(reconnectDelayMs(2), 8_000);
  assert.equal(reconnectDelayMs(3), 16_000);
  assert.equal(reconnectDelayMs(7), 256_000);
  assert.equal(reconnectDelayMs(8), MAX_BACKOFF_MS);
  assert.equal(reconnectDelayMs(50), MAX_BACKOFF_MS);
});

test('enqueueTenantWrite serializa escrituras concurrentes del mismo tenant en orden estricto', async () => {
  const order: string[] = [];
  const p1 = enqueueTenantWrite('tenant-serial', async () => {
    await new Promise((r) => setTimeout(r, 35));
    order.push('first');
  });
  const p2 = enqueueTenantWrite('tenant-serial', async () => {
    order.push('second');
  });
  const p3 = enqueueTenantWrite('tenant-serial', async () => {
    order.push('third');
  });
  await Promise.all([p1, p2, p3]);
  assert.deepEqual(order, ['first', 'second', 'third']);
});

test('enqueueTenantWrite aisla errores sin provocar unhandledRejection ni bloquear escrituras posteriores', async () => {
  let unhandled = false;
  const onUnhandled = () => {
    unhandled = true;
  };
  process.on('unhandledRejection', onUnhandled);

  try {
    const failed = enqueueTenantWrite('tenant-err', async () => {
      throw new Error('fallo simulado');
    });
    const next = enqueueTenantWrite('tenant-err', async () => 'ok');

    await assert.rejects(failed, /fallo simulado/);
    assert.equal(await next, 'ok');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled, false);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
