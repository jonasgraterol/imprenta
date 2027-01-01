// Interfaz común por plataforma. La cola solo conoce esto: sumar otro adaptador (p. ej. un intermediario)
// no toca la cola, el freno ni el registro.
import type { Payload, Platform } from '../types.ts';

export interface PublishContext {
  projectId: string;
  pieceId: string;
}

export interface PublishResult {
  platformId: string;
  platformUrl?: string;
  /** Algo que el registro debe guardar aunque la pieza salió (p. ej. procesamiento todavía en curso). */
  note?: string;
}

export interface PlatformAdapter {
  readonly platform: Platform;
  publish(payload: Payload, ctx: PublishContext): Promise<PublishResult>;
}

/** El token ya no sirve. La cola frena el proyecto y avisa; no reintenta. */
export class TokenError extends Error {
  override name = 'TokenError';
}

/** La plataforma rechazó la pieza (contenido, formato, procesamiento). Queda `fallida`. */
export class RejectedError extends Error {
  override name = 'RejectedError';
}

/** Tope de publicaciones alcanzado: la pieza vuelve a la cola y se intenta en otra pasada. */
export class QuotaError extends Error {
  override name = 'QuotaError';
}

export type Fetch = typeof fetch;
export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));
