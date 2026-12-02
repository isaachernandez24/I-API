import {
  AuthenticationCreds,
  AuthenticationState,
  BufferJSON,
  initAuthCreds,
  proto,
  SignalDataTypeMap
} from '@whiskeysockets/baileys';
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { encryptPayload, decryptPayload } from '../../utils/crypto.js';

// Cola FIFO por tenant para serializar escrituras de credenciales y llaves Signal.
// Evita que ráfagas paralelas de `creds.update` / `keys.set` se pisen en PostgreSQL
// y corrompan el ratchet Signal (causa principal de errores "Bad MAC" y cierres 500/401).
const writeQueues = new Map<string, Promise<unknown>>();

export function enqueueTenantWrite<T>(tenantId: string, task: () => Promise<T>): Promise<T> {
  const previous = writeQueues.get(tenantId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  const tracked = next.finally(() => {
    if (writeQueues.get(tenantId) === tracked) {
      writeQueues.delete(tenantId);
    }
  });
  writeQueues.set(tenantId, tracked);
  return next;
}

// Reemplazo transaccional de useMultiFileAuthState sobre PostgreSQL (Cifrado AES-256-GCM para evitar robo de sesiones)
export async function usePostgresAuthState(tenantId: string): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
  clearSession: () => Promise<void>;
}> {
  const serialize = (data: unknown) => JSON.parse(JSON.stringify(data, BufferJSON.replacer));

  const writeData = async (keyId: string, data: unknown) => {
    const serialized = serialize(data);
    const encrypted = encryptPayload(serialized);

    await prisma.sessionCreds.upsert({
      where: {
        tenantId_channel_keyId: { tenantId, channel: 'WHATSAPP', keyId }
      },
      create: { tenantId, channel: 'WHATSAPP', keyId, data: encrypted as unknown as Prisma.InputJsonValue },
      update: { data: encrypted as unknown as Prisma.InputJsonValue }
    });
  };

  const readData = async (keyId: string) => {
    const row = await prisma.sessionCreds.findUnique({
      where: {
        tenantId_channel_keyId: { tenantId, channel: 'WHATSAPP', keyId }
      }
    });
    if (!row || !row.data) return null;
    const decrypted = decryptPayload(row.data);
    return JSON.parse(JSON.stringify(decrypted), BufferJSON.reviver);
  };

  const creds: AuthenticationCreds = (await readData('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const data: { [id: string]: SignalDataTypeMap[T] } = {};
          if (ids.length === 0) return data;

          const fullKeyIds = ids.map((id) => `${type}-${id}`);
          const rows = await prisma.sessionCreds.findMany({
            where: {
              tenantId,
              channel: 'WHATSAPP',
              keyId: { in: fullKeyIds }
            }
          });

          const rowMap = new Map(rows.map((r) => [r.keyId, r.data]));
          for (const id of ids) {
            const rawData = rowMap.get(`${type}-${id}`);
            if (!rawData) continue;
            const decrypted = decryptPayload(rawData);
            let value = JSON.parse(JSON.stringify(decrypted), BufferJSON.reviver);
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value;
          }
          return data;
        },
        set: async (data) => {
          // Capturamos una instantánea serializada antes de encolar para preservar el orden exacto
          const operationsPayload: Array<{ keyId: string; encrypted: ReturnType<typeof encryptPayload> | null }> = [];
          for (const category in data) {
            const catKey = category as keyof SignalDataTypeMap;
            const categoryData = data[catKey];
            if (!categoryData) continue;

            for (const id in categoryData) {
              const value = categoryData[id];
              const keyId = `${category}-${id}`;
              if (value) {
                const serialized = serialize(value);
                operationsPayload.push({ keyId, encrypted: encryptPayload(serialized) });
              } else {
                operationsPayload.push({ keyId, encrypted: null });
              }
            }
          }

          if (operationsPayload.length === 0) return;

          await enqueueTenantWrite(tenantId, async () => {
            const operations: Prisma.PrismaPromise<unknown>[] = operationsPayload.map((op) =>
              op.encrypted
                ? prisma.sessionCreds.upsert({
                    where: {
                      tenantId_channel_keyId: { tenantId, channel: 'WHATSAPP', keyId: op.keyId }
                    },
                    create: {
                      tenantId,
                      channel: 'WHATSAPP',
                      keyId: op.keyId,
                      data: op.encrypted as unknown as Prisma.InputJsonValue
                    },
                    update: { data: op.encrypted as unknown as Prisma.InputJsonValue }
                  })
                : prisma.sessionCreds.deleteMany({
                    where: { tenantId, channel: 'WHATSAPP', keyId: op.keyId }
                  })
            );
            await prisma.$transaction(operations);
          });
        }
      }
    },
    saveCreds: () => {
      // Tomar snapshot síncrono del estado actual de creds antes de encolar el upsert
      const snapshot = serialize(creds);
      return enqueueTenantWrite(tenantId, async () => {
        const encrypted = encryptPayload(snapshot);
        await prisma.sessionCreds.upsert({
          where: {
            tenantId_channel_keyId: { tenantId, channel: 'WHATSAPP', keyId: 'creds' }
          },
          create: { tenantId, channel: 'WHATSAPP', keyId: 'creds', data: encrypted as unknown as Prisma.InputJsonValue },
          update: { data: encrypted as unknown as Prisma.InputJsonValue }
        });
      });
    },
    clearSession: () =>
      enqueueTenantWrite(tenantId, async () => {
        await prisma.sessionCreds.deleteMany({
          where: { tenantId, channel: 'WHATSAPP' }
        });
      })
  };
}
