import { DisconnectReason } from '@whiskeysockets/baileys';

// Qué hacer cuando WhatsApp cierra la conexión de una sesión.
// - cerrar-sesion: el teléfono quitó el dispositivo (401). Las credenciales ya no sirven y se borran.
// - detener: número restringido (403) o sesión abierta en otro lugar (440). No se reintenta en bucle.
// - reiniciar: WhatsApp pide reiniciar tras emparejar (515).
// - reconectar: cualquier otro corte, incluidos 500 (badSession) y 411. Se reintenta con las
//   credenciales guardadas, como recomienda Baileys: borrarlas obligaría a escanear un QR nuevo
//   por un error que suele ser pasajero.
export type DisconnectAction = 'cerrar-sesion' | 'detener' | 'reiniciar' | 'reconectar';

export const MAX_BACKOFF_MS = 300_000; // 5 minutos
export const ALERT_AFTER_RECONNECT_ATTEMPTS = 12;
export const VERSION_OUTDATED_CODE = 405;

export function disconnectAction(statusCode: number | undefined): DisconnectAction {
  if (statusCode === DisconnectReason.loggedOut) return 'cerrar-sesion';
  if (statusCode === DisconnectReason.forbidden || statusCode === DisconnectReason.connectionReplaced) {
    return 'detener';
  }
  if (statusCode === DisconnectReason.restartRequired) return 'reiniciar';
  return 'reconectar';
}

/**
 * Espera antes del siguiente intento de reconexión:
 * 4s, 8s, 16s, 32s, 64s, 128s, 256s y luego 5 min constantes (sin rendirse para siempre
 * ante caídas temporales de red o del servidor mientras las credenciales sigan vigentes).
 */
export function reconnectDelayMs(attempt: number): number {
  const safeAttempt = Math.max(1, Math.trunc(attempt));
  const exp = Math.min(safeAttempt - 1, 10);
  return Math.min(4_000 * Math.pow(2, exp), MAX_BACKOFF_MS);
}

const REASON_NAMES: Record<number, string> = {
  [DisconnectReason.loggedOut]: 'sesión cerrada desde el teléfono',
  [DisconnectReason.badSession]: 'sesión dañada',
  [DisconnectReason.multideviceMismatch]: 'desajuste multidispositivo',
  [DisconnectReason.forbidden]: 'número restringido',
  [DisconnectReason.connectionReplaced]: 'sesión abierta en otro lugar',
  [DisconnectReason.restartRequired]: 'reinicio requerido',
  [DisconnectReason.connectionClosed]: 'conexión cerrada',
  [DisconnectReason.connectionLost]: 'conexión perdida o tiempo agotado',
  [DisconnectReason.unavailableService]: 'servicio no disponible',
  [VERSION_OUTDATED_CODE]: 'versión de WhatsApp Web desactualizada',
  426: 'actualización requerida por WhatsApp Web'
};

export function disconnectReasonName(statusCode: number | undefined): string {
  if (statusCode === undefined) return 'sin código';
  return REASON_NAMES[statusCode] ?? 'desconocido';
}
