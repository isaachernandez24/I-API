import makeWASocket, {
  Browsers,
  DisconnectReason,
  makeCacheableSignalKeyStore,
  WASocket,
  WAVersion
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { env } from '../../config/env.js';
import { prisma } from '../../config/prisma.js';
import { IMessageProvider, SendMessageOptions } from '../provider.interface.js';
import { enqueueTenantWrite, usePostgresAuthState } from './postgres.auth.js';
import {
  ALERT_AFTER_RECONNECT_ATTEMPTS,
  disconnectAction,
  disconnectReasonName,
  reconnectDelayMs
} from './disconnect-policy.js';
import {
  fetchLiveWaVersion,
  formatWaVersion,
  getInstalledBaileysVersion,
  isBreakingWaVersionChange,
  isVersionOutdatedCode,
  ResolvedWaVersion,
  WaVersionSource
} from './wa-version.js';
import { telegramAdapter } from '../telegram/telegram.adapter.js';
import { formatMessageContent } from '../../utils/message-format.js';
import { fetchSafeMedia } from '../../utils/safe-url.js';
import { dispatchWebhook } from '../../utils/webhook.js';

interface InstanceSession {
  socket: WASocket;
  status: 'CONNECTING' | 'QR_READY' | 'CONNECTED' | 'DISCONNECTED';
  qrBase64?: string;
  pairingCode?: string;
  phoneNumber?: string;
  waVersion?: WAVersion;
  versionSource?: WaVersionSource;
  versionUpdatedAt?: string;
  versionOutdated: boolean;
  lastDisconnectCode?: number;
  lastDisconnectReason?: string;
  reconnectAttempts: number;
  reconnectAlertSent: boolean;
  reconnectTimer?: NodeJS.Timeout;
}

const logger = pino({ level: 'silent' }) as unknown as NonNullable<
  Parameters<typeof makeWASocket>[0]['logger']
>;

const VERSION_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutos

const randomInt = (min: number, max: number): number =>
  Math.floor(Math.random() * (max - min + 1)) + min;

type ConnectResult = { status: string; qrBase64?: string; pairingCode?: string };

export interface RefreshVersionResult {
  status: string;
  reconnected: boolean;
  previousVersion?: string;
  waVersion: string;
  latestWaVersion: string;
  versionSource: WaVersionSource;
  baileysVersion: string;
  versionUpdatedAt: string;
}

// Motor de WhatsApp Multi-Instancia con reconexión resiliente, keep-alive y soporte QR / Pairing Code
export class WhatsAppAdapter implements IMessageProvider {
  private sessions = new Map<string, InstanceSession>();
  // Conexiones en curso por proyecto: las peticiones simultáneas comparten la misma en lugar de abrir otro socket
  private connecting = new Map<string, Promise<ConnectResult>>();
  private shuttingDown = false;
  private cachedVersion: { resolved: ResolvedWaVersion; fetchedAtMs: number } | null = null;
  private versionOverride: WAVersion | null = null;

  /**
   * Consulta la última versión viva de WhatsApp Web (web.whatsapp.com/sw.js -> fallback Baileys GitHub).
   * Con caché de 30 min para detectar actualizaciones sin saturar a Meta y fallback seguro ante caídas de red.
   */
  async resolveWaVersion(forceRefresh = false): Promise<ResolvedWaVersion> {
    if (this.versionOverride && !forceRefresh) {
      return {
        version: this.versionOverride,
        formatted: formatWaVersion(this.versionOverride)!,
        source: 'override',
        isLatest: true,
        fetchedAt: new Date().toISOString()
      };
    }

    if (
      !forceRefresh &&
      this.cachedVersion &&
      Date.now() - this.cachedVersion.fetchedAtMs < VERSION_CACHE_TTL_MS
    ) {
      return this.cachedVersion.resolved;
    }

    const resolved = await fetchLiveWaVersion();
    if (resolved.isLatest || !this.cachedVersion) {
      this.cachedVersion = { resolved, fetchedAtMs: Date.now() };
      return resolved;
    }

    console.warn(
      '[WhatsApp] No se pudo consultar la última versión viva de WA Web; usando caché previa:',
      this.cachedVersion.resolved.formatted
    );
    return this.cachedVersion.resolved;
  }

  /**
   * Metadatos rápidos y sin bloqueo para /health.
   */
  getHealthMeta(): { baileysVersion: string; waVersion?: string; activeSessions: number } {
    const activeTuple = this.versionOverride ?? this.cachedVersion?.resolved.version;
    return {
      baileysVersion: getInstalledBaileysVersion(),
      waVersion: formatWaVersion(activeTuple),
      activeSessions: this.sessions.size
    };
  }

  // Inicia o recupera una sesión de WhatsApp para un proyecto (Tenant) sin duplicar sockets
  connectInstance(tenantId: string, phoneForPairingCode?: string, forceNewSocket = false): Promise<ConnectResult> {
    if (this.shuttingDown) {
      return Promise.resolve({ status: 'DISCONNECTED' });
    }

    const pending = this.connecting.get(tenantId);
    if (pending && !forceNewSocket) {
      return pending;
    }

    const attempt = this.openConnection(tenantId, phoneForPairingCode, forceNewSocket).finally(() => {
      if (this.connecting.get(tenantId) === attempt) this.connecting.delete(tenantId);
    });
    this.connecting.set(tenantId, attempt);
    return attempt;
  }

  // Desvincula el número: cierra la sesión en WhatsApp (el teléfono lo quita de "Dispositivos vinculados")
  // y borra las credenciales guardadas. La próxima conexión pedirá un QR nuevo.
  async logout(tenantId: string): Promise<{ status: string }> {
    const session = this.sessions.get(tenantId);
    this.connecting.delete(tenantId);
    this.sessions.delete(tenantId);

    if (session) {
      if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
      session.socket.ev.removeAllListeners('connection.update');
      session.socket.ev.removeAllListeners('creds.update');
      session.socket.ev.removeAllListeners('messages.upsert');
      session.socket.ev.removeAllListeners('messages.update');
      if (session.status === 'CONNECTED') {
        try {
          await session.socket.logout();
        } catch (err) {
          console.error(`[WhatsApp:${tenantId}] Error cerrando sesión en WhatsApp:`, err);
        }
      }
      try {
        session.socket.end(undefined);
      } catch {
        // Ignorar errores al cerrar
      }
    }

    await enqueueTenantWrite(tenantId, async () => {
      await prisma.sessionCreds.deleteMany({ where: { tenantId, channel: 'WHATSAPP' } });
    });
    console.log(`[WhatsApp:${tenantId}] Sesión desvinculada y credenciales eliminadas`);
    return { status: 'DISCONNECTED' };
  }

  // Cierra todos los sockets sin cerrar sesión en WhatsApp (las credenciales siguen en PostgreSQL)
  shutdown(): void {
    this.shuttingDown = true;
    for (const session of this.sessions.values()) {
      if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
      try {
        session.socket.ev.removeAllListeners('connection.update');
        session.socket.end(undefined);
      } catch {
        // Ignorar errores al cerrar
      }
    }
    this.sessions.clear();
  }

  private async openConnection(
    tenantId: string,
    phoneForPairingCode?: string,
    forceNewSocket = false
  ): Promise<ConnectResult> {
    const existing = this.sessions.get(tenantId);

    if (!forceNewSocket && existing && existing.status !== 'DISCONNECTED') {
      if (existing.status === 'CONNECTED') {
        return { status: 'CONNECTED' };
      }

      if (phoneForPairingCode && !existing.pairingCode && existing.status === 'QR_READY') {
        try {
          const cleanPhone = phoneForPairingCode.replace(/\D/g, '');
          existing.pairingCode = await existing.socket.requestPairingCode(cleanPhone);
        } catch (err) {
          console.error(`[WhatsApp:${tenantId}] Error generando Pairing Code:`, err);
        }
      }

      return {
        status: existing.status,
        qrBase64: existing.qrBase64,
        pairingCode: existing.pairingCode
      };
    }

    // Si había un socket anterior, cerrarlo limpiamente antes de crear uno nuevo
    if (existing) {
      if (existing.reconnectTimer) clearTimeout(existing.reconnectTimer);
      try {
        existing.socket.ev.removeAllListeners('connection.update');
        existing.socket.ev.removeAllListeners('creds.update');
        existing.socket.ev.removeAllListeners('messages.upsert');
        existing.socket.ev.removeAllListeners('messages.update');
        existing.socket.end(undefined);
      } catch {
        // Ignorar errores al cerrar socket obsoleto
      }
    }

    const { state, saveCreds, clearSession } = await usePostgresAuthState(tenantId);
    const resolvedVersion = await this.resolveWaVersion();
    const version = resolvedVersion.version;

    const sock = makeWASocket({
      version,
      logger,
      printQRInTerminal: false,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger)
      },
      // Identificador estándar de Baileys (un nombre/versión inventados aceleran cierres 401/403)
      browser: Browsers.ubuntu('Chrome'),
      keepAliveIntervalMs: 25_000,
      connectTimeoutMs: 60_000,
      defaultQueryTimeoutMs: 60_000,
      retryRequestDelayMs: 500,
      emitOwnEvents: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      shouldIgnoreJid: (jid) => jid.endsWith('@broadcast') || jid.endsWith('@g.us'),
      getMessage: async () => undefined,
      cachedGroupMetadata: async () => undefined
    });

    const instanceState: InstanceSession = {
      socket: sock,
      status: 'CONNECTING',
      phoneNumber: existing?.phoneNumber,
      waVersion: version,
      versionSource: resolvedVersion.source,
      versionUpdatedAt: new Date().toISOString(),
      versionOutdated: existing?.versionOutdated ?? false,
      lastDisconnectCode: existing?.lastDisconnectCode,
      lastDisconnectReason: existing?.lastDisconnectReason,
      reconnectAttempts: existing?.reconnectAttempts || 0,
      reconnectAlertSent: existing?.reconnectAlertSent || false
    };
    this.sessions.set(tenantId, instanceState);

    const isCurrentSession = () => this.sessions.get(tenantId) === instanceState && !this.shuttingDown;

    sock.ev.on('creds.update', () => {
      if (!isCurrentSession()) return;
      saveCreds().catch((err) => {
        console.error(`[WhatsApp:${tenantId}] Error guardando credenciales:`, err);
      });
    });

    // Escucha de mensajes entrantes con webhook y auto-lectura opcional
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (!isCurrentSession() || type !== 'notify') return;
      for (const msg of messages) {
        if (!msg.key.fromMe && msg.key.remoteJid && msg.key.remoteJid !== 'status@broadcast') {
          const text =
            msg.message?.conversation ||
            msg.message?.extendedTextMessage?.text ||
            msg.message?.imageMessage?.caption ||
            msg.message?.documentMessage?.caption ||
            '';

          const keyExt = msg.key as typeof msg.key & { remoteJidAlt?: string };
          dispatchWebhook({
            event: 'message.received',
            tenantId,
            timestamp: new Date().toISOString(),
            data: {
              externalId: msg.key.id,
              from: keyExt.remoteJidAlt || msg.key.remoteJid,
              pushName: msg.pushName,
              text,
              messageTimestamp: msg.messageTimestamp
            }
          }).catch(() => {});

          if (env.autoReadMessages) {
            const readDelayMs = randomInt(3000, 8000);
            setTimeout(async () => {
              if (!isCurrentSession()) return;
              try {
                await sock.readMessages([msg.key]);
              } catch {
                // Ignorar si el socket se cerró durante la espera
              }
            }, readDelayMs);
          }
        }
      }
    });

    // Escucha de actualizaciones de estado (entrega, lectura, fallo)
    sock.ev.on('messages.update', async (updates) => {
      if (!isCurrentSession()) return;
      for (const update of updates) {
        if (!update.key.remoteJid || update.key.remoteJid === 'status@broadcast') continue;
        const statusMap: Record<number, string> = {
          0: 'FAILED',
          2: 'SERVER_ACK',
          3: 'DELIVERED',
          4: 'READ',
          5: 'PLAYED'
        };
        const statusName =
          typeof update.update.status === 'number' ? statusMap[update.update.status] : undefined;
        if (statusName) {
          dispatchWebhook({
            event: 'message.status',
            tenantId,
            timestamp: new Date().toISOString(),
            data: {
              externalId: update.key.id,
              recipient: update.key.remoteJid,
              fromMe: update.key.fromMe,
              status: statusName
            }
          }).catch(() => {});
        }
      }
    });

    // Promesa para capturar el primer QR o Pairing Code sin bloquear indefinidamente
    return new Promise((resolve) => {
      let resolved = false;
      const finish = (data: { status: string; qrBase64?: string; pairingCode?: string }) => {
        if (!resolved) {
          resolved = true;
          resolve(data);
        }
      };

      sock.ev.on('connection.update', async (update) => {
        // Ignorar eventos tardíos de sockets obsoletos ya reemplazados
        if (!isCurrentSession()) return;

        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          instanceState.status = 'QR_READY';
          instanceState.qrBase64 = await QRCode.toDataURL(qr);

          if (phoneForPairingCode && !state.creds.registered) {
            try {
              const cleanPhone = phoneForPairingCode.replace(/\D/g, '');
              instanceState.pairingCode = await sock.requestPairingCode(cleanPhone);
            } catch (err) {
              console.error(`[WhatsApp:${tenantId}] Error generando Pairing Code:`, err);
            }
          }

          finish({
            status: 'QR_READY',
            qrBase64: instanceState.qrBase64,
            pairingCode: instanceState.pairingCode
          });
        }

        if (connection === 'open') {
          instanceState.status = 'CONNECTED';
          instanceState.qrBase64 = undefined;
          instanceState.pairingCode = undefined;
          instanceState.reconnectAttempts = 0;
          instanceState.reconnectAlertSent = false;
          instanceState.versionOutdated = false;
          instanceState.lastDisconnectCode = undefined;
          instanceState.lastDisconnectReason = undefined;
          instanceState.versionUpdatedAt = new Date().toISOString();
          instanceState.phoneNumber = sock.user?.id.split(':')[0];
          console.log(
            `[WhatsApp:${tenantId}] Sesión CONECTADA (${instanceState.phoneNumber}, WA Web ${formatWaVersion(instanceState.waVersion) ?? '-'})`
          );
          finish({ status: 'CONNECTED' });
        }

        if (connection === 'close') {
          const disconnectErr = lastDisconnect?.error as
            | { output?: { statusCode?: number; payload?: unknown }; data?: unknown; message?: string }
            | undefined;
          const statusCode = disconnectErr?.output?.statusCode;
          const action = disconnectAction(statusCode);
          const reasonLabel = disconnectReasonName(statusCode);
          instanceState.lastDisconnectCode = statusCode;
          instanceState.lastDisconnectReason = reasonLabel;

          // Si WhatsApp Web rechaza la versión del cliente (405/426), invalidar caché para tomar la nueva en la reconexión
          if (isVersionOutdatedCode(statusCode, disconnectErr?.message)) {
            instanceState.versionOutdated = true;
            this.cachedVersion = null;
            this.versionOverride = null;
            console.warn(
              `[WhatsApp:${tenantId}] WhatsApp Web rechazó la versión ${formatWaVersion(instanceState.waVersion) ?? '-'} (code ${statusCode ?? '-'}). Caché invalidada para actualizar al reconectar.`
            );
          }

          let extraData = '';
          if (disconnectErr?.data !== undefined) {
            try {
              extraData = ` | data=${JSON.stringify(disconnectErr.data)}`;
            } catch {
              extraData = ` | data=${String(disconnectErr.data)}`;
            }
          }
          // Todo cierre queda en el registro con código, motivo y detalle de Baileys
          console.warn(
            `[WhatsApp:${tenantId}] Conexión cerrada (code: ${statusCode ?? '-'}, ${reasonLabel}, registered=${Boolean(state.creds.registered)}): ${action}${
              disconnectErr?.message ? ` | ${disconnectErr.message}` : ''
            }${extraData}`
          );

          // 1. El teléfono quitó el dispositivo (401) -> las credenciales ya no sirven: limpiar y alertar
          if (action === 'cerrar-sesion') {
            instanceState.status = 'DISCONNECTED';
            this.sessions.delete(tenantId);
            await clearSession();
            console.warn(`[WhatsApp:${tenantId}] Credenciales eliminadas: hay que vincular el número de nuevo`);
            if (state.creds.registered) {
              await telegramAdapter.sendAdminAlert(
                `⚠️ [I-API] Sesión de WhatsApp (${tenantId}) cerrada desde el teléfono (code: ${statusCode}). Requiere revinculación.`
              );
            }
            finish({ status: 'DISCONNECTED' });
            return;
          }

          // 2. Número restringido (403) o sesión reemplazada en otro lugar (440) -> NO reconectar en bucle
          if (action === 'detener') {
            instanceState.status = 'DISCONNECTED';
            await telegramAdapter.sendAdminAlert(
              `🚨 [I-API] Reconexión detenida para proyecto ${tenantId} (code: ${statusCode} - ${
                statusCode === DisconnectReason.forbidden ? 'Forbidden/Restringido' : 'Connection Replaced'
              }).`
            );
            finish({ status: 'DISCONNECTED' });
            return;
          }

          // 3. Reinicio requerido por WhatsApp tras emparejar (515) -> reconexión inmediata
          if (action === 'reiniciar') {
            instanceState.status = 'CONNECTING';
            console.log(`[WhatsApp:${tenantId}] Reinicio requerido tras vinculación (515), reconectando...`);
            instanceState.reconnectTimer = setTimeout(() => {
              if (!isCurrentSession()) return;
              this.connectInstance(tenantId, undefined, true).catch((e) =>
                console.error(`[WhatsApp:${tenantId}] Fallo en reconexión 515:`, e)
              );
            }, 1000);
            return;
          }

          // 4. Cualquier otro corte (red, 408, 428, 500, 411, 503...) -> pasar a CONNECTING y reintentar
          // con backoff exponencial hasta tope de 5 min. Nunca rendirse para siempre mientras las
          // credenciales sigan en PostgreSQL (solo avisar una vez al llegar a 12 intentos).
          instanceState.status = 'CONNECTING';
          instanceState.reconnectAttempts += 1;

          if (
            instanceState.reconnectAttempts >= ALERT_AFTER_RECONNECT_ATTEMPTS &&
            !instanceState.reconnectAlertSent
          ) {
            instanceState.reconnectAlertSent = true;
            console.warn(
              `[WhatsApp:${tenantId}] ${instanceState.reconnectAttempts} intentos fallidos seguidos (último code: ${statusCode ?? '-'}); continuará reintentando cada 5 min.`
            );
            await telegramAdapter.sendAdminAlert(
              `⚠️ [I-API] ${instanceState.reconnectAttempts} intentos de reconexión fallidos para ${tenantId} (último code: ${statusCode}). Seguirá reintentando cada 5 min sin borrar las credenciales.`
            );
          }

          const backoffMs = reconnectDelayMs(instanceState.reconnectAttempts);
          console.log(
            `[WhatsApp:${tenantId}] Reconectando en ${Math.round(backoffMs / 1000)}s (intento ${instanceState.reconnectAttempts}, code: ${statusCode ?? '-'})...`
          );

          instanceState.reconnectTimer = setTimeout(() => {
            if (!isCurrentSession()) return;
            this.connectInstance(tenantId, undefined, true).catch((e) =>
              console.error(`[WhatsApp:${tenantId}] Fallo en reconexión:`, e)
            );
          }, backoffMs);
        }
      });

      setTimeout(() => {
        finish({
          status: instanceState.status,
          qrBase64: instanceState.qrBase64,
          pairingCode: instanceState.pairingCode
        });
      }, 6000);
    });
  }

  // Restaura automáticamente todas las sesiones guardadas en PostgreSQL al arrancar
  async restoreAllSessions(): Promise<void> {
    // Calentar caché de versión de WhatsApp Web antes de abrir los sockets
    await this.resolveWaVersion().catch(() => {});

    const savedTenants = await prisma.sessionCreds.findMany({
      where: { channel: 'WHATSAPP', keyId: 'creds' },
      select: { tenantId: true }
    });

    for (const { tenantId } of savedTenants) {
      console.log(`[WhatsApp] Restaurando sesión persistida para tenant: ${tenantId}`);
      this.connectInstance(tenantId).catch((err) =>
        console.error(`[WhatsApp:${tenantId}] Error restaurando sesión:`, err)
      );
    }
  }

  private buildVersionDetails(session?: InstanceSession): Record<string, unknown> {
    const activeFmt = formatWaVersion(session?.waVersion);
    const latestFmt = this.cachedVersion?.resolved.formatted;
    // Solo marcar desactualizada si WhatsApp rechazó la sesión (405/426) o cambió major/minor de protocolo
    const versionOutdated = Boolean(
      session?.versionOutdated || isBreakingWaVersionChange(activeFmt, latestFmt)
    );

    return {
      waVersion: activeFmt,
      latestWaVersion: latestFmt,
      versionSource: session?.versionSource ?? this.cachedVersion?.resolved.source,
      baileysVersion: getInstalledBaileysVersion(),
      versionOutdated,
      versionUpdatedAt: session?.versionUpdatedAt,
      lastDisconnectCode: session?.lastDisconnectCode,
      lastDisconnectReason: session?.lastDisconnectReason
    };
  }

  async getStatus(tenantId: string): Promise<{ status: string; details?: Record<string, unknown> }> {
    if (!this.cachedVersion) {
      void this.resolveWaVersion().catch(() => {});
    }

    const session = this.sessions.get(tenantId);
    if (!session) {
      // Auto-recuperación: si hay credenciales en BD pero no sesión en memoria, iniciar reconexión
      if (!this.shuttingDown && !this.connecting.has(tenantId)) {
        const hasCreds = await prisma.sessionCreds.findUnique({
          where: { tenantId_channel_keyId: { tenantId, channel: 'WHATSAPP', keyId: 'creds' } },
          select: { keyId: true }
        });
        if (hasCreds) {
          this.connectInstance(tenantId).catch((err) =>
            console.error(`[WhatsApp:${tenantId}] Error en auto-recuperación:`, err)
          );
          return { status: 'CONNECTING', details: this.buildVersionDetails() };
        }
      }
      return { status: 'DISCONNECTED', details: this.buildVersionDetails() };
    }
    return {
      status: session.status,
      details: {
        phoneNumber: session.phoneNumber,
        qrBase64: session.qrBase64,
        pairingCode: session.pairingCode,
        ...this.buildVersionDetails(session)
      }
    };
  }

  /**
   * Devuelve el estado detallado de versión de WhatsApp Web para un tenant,
   * consultando opcionalmente la versión oficial en vivo.
   */
  async getVersionInfo(tenantId: string, forceRefresh = false): Promise<Record<string, unknown>> {
    const latest = await this.resolveWaVersion(forceRefresh);
    const session = this.sessions.get(tenantId);
    const activeFmt = formatWaVersion(session?.waVersion);
    const versionOutdated = Boolean(
      session?.versionOutdated || isBreakingWaVersionChange(activeFmt, latest.formatted)
    );

    return {
      status: session?.status ?? 'DISCONNECTED',
      phoneNumber: session?.phoneNumber,
      waVersion: activeFmt,
      latestWaVersion: latest.formatted,
      versionSource: latest.source,
      baileysVersion: getInstalledBaileysVersion(),
      versionOutdated,
      versionUpdatedAt: session?.versionUpdatedAt,
      lastDisconnectCode: session?.lastDisconnectCode,
      lastDisconnectReason: session?.lastDisconnectReason,
      checkedAt: latest.fetchedAt
    };
  }

  /**
   * Actualiza la versión de WhatsApp Web sin borrar credenciales ni exigir nuevo QR:
   * invalida caché, obtiene la última versión (o aplica la solicitada) y reconecta limpiamente.
   */
  async refreshVersion(
    tenantId: string,
    requestedVersion?: WAVersion | null
  ): Promise<RefreshVersionResult> {
    const existing = this.sessions.get(tenantId);
    const previousVersion = formatWaVersion(existing?.waVersion);

    this.cachedVersion = null;
    let resolved: ResolvedWaVersion;
    if (requestedVersion) {
      this.versionOverride = requestedVersion;
      resolved = {
        version: requestedVersion,
        formatted: formatWaVersion(requestedVersion)!,
        source: 'override',
        isLatest: true,
        fetchedAt: new Date().toISOString()
      };
      this.cachedVersion = { resolved, fetchedAtMs: Date.now() };
    } else {
      this.versionOverride = null;
      resolved = await this.resolveWaVersion(true);
    }

    const hasCreds = existing
      ? true
      : Boolean(
          await prisma.sessionCreds.findUnique({
            where: { tenantId_channel_keyId: { tenantId, channel: 'WHATSAPP', keyId: 'creds' } },
            select: { keyId: true }
          })
        );

    let finalStatus = existing?.status ?? 'DISCONNECTED';
    if (hasCreds && !this.shuttingDown) {
      const result = await this.connectInstance(tenantId, undefined, true);
      finalStatus = result.status as InstanceSession['status'];
    }

    return {
      status: finalStatus,
      reconnected: hasCreds && !this.shuttingDown,
      previousVersion,
      waVersion: resolved.formatted,
      latestWaVersion: resolved.formatted,
      versionSource: resolved.source,
      baileysVersion: getInstalledBaileysVersion(),
      versionUpdatedAt: new Date().toISOString()
    };
  }

  /**
   * Actualiza la versión de WhatsApp Web para todos los proyectos activos en este servidor I-API.
   */
  async refreshAllVersions(requestedVersion?: WAVersion | null): Promise<{
    waVersion: string;
    versionSource: WaVersionSource;
    baileysVersion: string;
    refreshedCount: number;
    tenants: Array<{ tenantId: string; status: string; previousVersion?: string }>;
  }> {
    this.cachedVersion = null;
    let resolved: ResolvedWaVersion;
    if (requestedVersion) {
      this.versionOverride = requestedVersion;
      resolved = {
        version: requestedVersion,
        formatted: formatWaVersion(requestedVersion)!,
        source: 'override',
        isLatest: true,
        fetchedAt: new Date().toISOString()
      };
      this.cachedVersion = { resolved, fetchedAtMs: Date.now() };
    } else {
      this.versionOverride = null;
      resolved = await this.resolveWaVersion(true);
    }

    const savedTenants = await prisma.sessionCreds.findMany({
      where: { channel: 'WHATSAPP', keyId: 'creds' },
      select: { tenantId: true }
    });
    const allIds = new Set<string>([
      ...this.sessions.keys(),
      ...savedTenants.map((t) => t.tenantId)
    ]);

    const tenants: Array<{ tenantId: string; status: string; previousVersion?: string }> = [];
    for (const tenantId of allIds) {
      const previousVersion = formatWaVersion(this.sessions.get(tenantId)?.waVersion);
      try {
        const res = await this.connectInstance(tenantId, undefined, true);
        tenants.push({ tenantId, status: res.status, previousVersion });
      } catch (err) {
        console.error(`[WhatsApp:${tenantId}] Error refrescando versión:`, err);
        tenants.push({ tenantId, status: 'ERROR', previousVersion });
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    return {
      waVersion: resolved.formatted,
      versionSource: resolved.source,
      baileysVersion: getInstalledBaileysVersion(),
      refreshedCount: tenants.length,
      tenants
    };
  }

  // Descarga el archivo indicado en mediaUrl justo antes de enviarlo (validación anti-SSRF en ese momento)
  private async downloadMedia(mediaUrl?: string): Promise<Buffer> {
    if (!mediaUrl) throw new Error('INVALID_MEDIA_URL: el mensaje no tiene mediaBase64 ni mediaUrl');
    if (!env.allowMediaUrl) throw new Error('INVALID_MEDIA_URL: mediaUrl está desactivado en este servidor');
    return fetchSafeMedia(mediaUrl);
  }

  // Envía mensaje o documento con comportamiento discreto (sin presenceSubscribe masivo)
  async send(options: SendMessageOptions): Promise<{ externalId?: string }> {
    const { messageId, tenantId, recipient, type, payload } = options;
    const session = this.sessions.get(tenantId);

    if (!session || session.status !== 'CONNECTED') {
      throw new Error('SESSION_NOT_CONNECTED');
    }

    const cleanNumber = recipient.replace(/\D/g, '');
    const jid = recipient.includes('@') ? recipient : `${cleanNumber}@s.whatsapp.net`;
    const shouldHumanize = payload.humanize ?? env.humanizeMessages;

    if (type === 'TEXT') {
      const finalText = formatMessageContent(payload.text, shouldHumanize, messageId);
      if (shouldHumanize) {
        const baseTypingMs = Math.min(
          Math.max(finalText.length * 50, env.fastTypingMinMs),
          env.fastTypingMaxMs
        );
        const typingMs = baseTypingMs + randomInt(200, 1100);
        await session.socket.sendPresenceUpdate('composing', jid).catch(() => {});
        await new Promise((r) => setTimeout(r, typingMs));
        await session.socket.sendPresenceUpdate('paused', jid).catch(() => {});
      }

      const sent = await session.socket.sendMessage(jid, { text: finalText });
      return { externalId: sent?.key.id || undefined };
    }

    // Para archivos (PDF/Imagen): pausa corta de adjuntado sin suscribirse a presencia de desconocidos
    await new Promise((r) => setTimeout(r, randomInt(800, 1800)));
    const finalCaption =
      payload.caption || payload.text
        ? formatMessageContent(payload.caption || payload.text, shouldHumanize, messageId)
        : undefined;

    if (type === 'DOCUMENT') {
      const buffer = payload.mediaBase64
        ? Buffer.from(payload.mediaBase64, 'base64')
        : await this.downloadMedia(payload.mediaUrl);

      const sent = await session.socket.sendMessage(jid, {
        document: buffer,
        mimetype: payload.mimeType || 'application/pdf',
        fileName: payload.fileName || 'documento.pdf',
        caption: finalCaption
      });
      return { externalId: sent?.key.id || undefined };
    }

    if (type === 'IMAGE') {
      const buffer = payload.mediaBase64
        ? Buffer.from(payload.mediaBase64, 'base64')
        : await this.downloadMedia(payload.mediaUrl);

      const sent = await session.socket.sendMessage(jid, {
        image: buffer,
        caption: finalCaption
      });
      return { externalId: sent?.key.id || undefined };
    }

    throw new Error(`Tipo de mensaje no soportado: ${type}`);
  }
}

export const whatsappAdapter = new WhatsAppAdapter();
