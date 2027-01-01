// Tipos de la tubería de publicación. Todo lleva `projectId`: la cuenta es un parámetro.

export type Platform = 'instagram' | 'youtube';

/** Lo fija el director por proyecto. Un proyecto nuevo arranca en `con_aprobacion`. */
export type PublishMode = 'con_aprobacion' | 'automatico';

export type PieceStatus = 'pendiente' | 'aprobada' | 'publicando' | 'publicada' | 'fallida';

export interface Project {
  id: string;
  name: string;
  mode: PublishMode;
  /** Freno de emergencia: con el freno puesto la cola no envía nada de este proyecto. */
  braked: boolean;
  brakeReason: string | null;
}

export interface MediaRef {
  /** Ruta local del archivo. El adaptador decide si lo sube directo o por URL pública. */
  path: string;
  kind: 'image' | 'video';
  mimeType: string;
}

export interface InstagramPayload {
  format: 'image' | 'carousel' | 'reel' | 'story';
  caption?: string;
  media: MediaRef[];
}

export interface YouTubePayload {
  title: string;
  description: string;
  tags?: string[];
  categoryId?: string;
  media: MediaRef;
  /** Se fijan siempre de forma explícita: no hay defaults seguros. */
  privacyStatus: 'public' | 'unlisted' | 'private';
  selfDeclaredMadeForKids: boolean;
  containsSyntheticMedia: boolean;
  hasPaidProductPlacement: boolean;
}

export type Payload =
  | { platform: 'instagram'; data: InstagramPayload }
  | { platform: 'youtube'; data: YouTubePayload };

export interface Piece {
  id: string;
  projectId: string;
  platform: Platform;
  payload: Payload;
  status: PieceStatus;
  platformId: string | null;
  platformUrl: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
}

export interface Notifier {
  notify(event: { projectId: string; pieceId?: string; kind: 'fallida' | 'token' | 'interrumpida' | 'freno'; message: string }): Promise<void>;
}
