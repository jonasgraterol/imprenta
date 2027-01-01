// Persistencia en SQLite (node:sqlite, sin dependencias). La tabla `pieces` es la cola y el registro;
// `events` guarda cada transición para auditar qué pasó y cuándo.
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { Payload, Piece, PieceStatus, Platform, Project, PublishMode } from './types.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'con_aprobacion' CHECK (mode IN ('con_aprobacion','automatico')),
  braked INTEGER NOT NULL DEFAULT 0,
  brake_reason TEXT
);
CREATE TABLE IF NOT EXISTS pieces (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  platform TEXT NOT NULL CHECK (platform IN ('instagram','youtube')),
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pendiente','aprobada','publicando','publicada','fallida')),
  platform_id TEXT,
  platform_url TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  published_at TEXT
);
CREATE INDEX IF NOT EXISTS pieces_queue ON pieces(project_id, status, created_at);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  piece_id TEXT,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT
);
CREATE TABLE IF NOT EXISTS credentials (
  project_id TEXT NOT NULL REFERENCES projects(id),
  platform TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, platform)
);
`;

type Row = Record<string, unknown>;

function toProject(r: Row): Project {
  return {
    id: String(r.id),
    name: String(r.name),
    mode: r.mode as PublishMode,
    braked: Number(r.braked) === 1,
    brakeReason: (r.brake_reason as string | null) ?? null,
  };
}

function toPiece(r: Row): Piece {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    platform: r.platform as Platform,
    payload: JSON.parse(String(r.payload)) as Payload,
    status: r.status as PieceStatus,
    platformId: (r.platform_id as string | null) ?? null,
    platformUrl: (r.platform_url as string | null) ?? null,
    error: (r.error as string | null) ?? null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    publishedAt: (r.published_at as string | null) ?? null,
  };
}

export class Store {
  readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(path: string, now: () => Date = () => new Date()) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.now = now;
  }

  private ts(): string {
    return this.now().toISOString();
  }

  log(projectId: string, pieceId: string | null, kind: string, detail?: string): void {
    this.db
      .prepare('INSERT INTO events (project_id, piece_id, at, kind, detail) VALUES (?, ?, ?, ?, ?)')
      .run(projectId, pieceId, this.ts(), kind, detail ?? null);
  }

  events(projectId: string): Array<{ pieceId: string | null; at: string; kind: string; detail: string | null }> {
    return this.db
      .prepare('SELECT piece_id, at, kind, detail FROM events WHERE project_id = ? ORDER BY id')
      .all(projectId)
      .map((r) => ({ pieceId: (r.piece_id as string | null) ?? null, at: String(r.at), kind: String(r.kind), detail: (r.detail as string | null) ?? null }));
  }

  // ---- proyectos ----

  addProject(id: string, name: string): Project {
    this.db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run(id, name);
    this.log(id, null, 'proyecto_creado', name);
    return this.getProject(id);
  }

  getProject(id: string): Project {
    const r = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    if (!r) throw new Error(`proyecto inexistente: ${id}`);
    return toProject(r);
  }

  listProjects(): Project[] {
    return this.db.prepare('SELECT * FROM projects ORDER BY id').all().map(toProject);
  }

  setMode(id: string, mode: PublishMode): void {
    this.getProject(id);
    this.db.prepare('UPDATE projects SET mode = ? WHERE id = ?').run(mode, id);
    this.log(id, null, 'modo', mode);
  }

  setBrake(id: string, braked: boolean, reason?: string): void {
    this.getProject(id);
    this.db.prepare('UPDATE projects SET braked = ?, brake_reason = ? WHERE id = ?').run(braked ? 1 : 0, braked ? reason ?? 'manual' : null, id);
    this.log(id, null, braked ? 'freno_puesto' : 'freno_soltado', reason);
  }

  // ---- piezas ----

  enqueue(projectId: string, payload: Payload): Piece {
    this.getProject(projectId);
    const id = randomUUID();
    const at = this.ts();
    this.db
      .prepare('INSERT INTO pieces (id, project_id, platform, payload, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, projectId, payload.platform, JSON.stringify(payload), 'pendiente', at, at);
    this.log(projectId, id, 'encolada', payload.platform);
    return this.getPiece(id);
  }

  getPiece(id: string): Piece {
    const r = this.db.prepare('SELECT * FROM pieces WHERE id = ?').get(id);
    if (!r) throw new Error(`pieza inexistente: ${id}`);
    return toPiece(r);
  }

  listPieces(projectId: string, status?: PieceStatus): Piece[] {
    const rows = status
      ? this.db.prepare('SELECT * FROM pieces WHERE project_id = ? AND status = ? ORDER BY created_at, rowid').all(projectId, status)
      : this.db.prepare('SELECT * FROM pieces WHERE project_id = ? ORDER BY created_at, rowid').all(projectId);
    return rows.map(toPiece);
  }

  /**
   * Transición atómica: solo cambia si la pieza está en `from`. Devuelve false si otro proceso ya la movió,
   * así dos workers nunca publican la misma pieza.
   */
  transition(id: string, from: PieceStatus, to: PieceStatus, fields: { platformId?: string; platformUrl?: string; error?: string | null } = {}): boolean {
    const at = this.ts();
    const res = this.db
      .prepare(
        `UPDATE pieces SET status = ?, updated_at = ?,
           platform_id = COALESCE(?, platform_id),
           platform_url = COALESCE(?, platform_url),
           error = ?,
           published_at = CASE WHEN ? = 'publicada' THEN ? ELSE published_at END
         WHERE id = ? AND status = ?`,
      )
      .run(to, at, fields.platformId ?? null, fields.platformUrl ?? null, fields.error ?? null, to, at, id, from);
    if (Number(res.changes) !== 1) return false;
    const p = this.getPiece(id);
    this.log(p.projectId, id, to, fields.error ?? fields.platformId ?? undefined);
    return true;
  }

  // ---- credenciales (secretos: viven en la base local, nunca en el repo) ----

  getCredentials<T>(projectId: string, platform: Platform): T | null {
    const r = this.db.prepare('SELECT data FROM credentials WHERE project_id = ? AND platform = ?').get(projectId, platform);
    return r ? (JSON.parse(String(r.data)) as T) : null;
  }

  setCredentials(projectId: string, platform: Platform, data: unknown): void {
    this.db
      .prepare(
        `INSERT INTO credentials (project_id, platform, data, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(project_id, platform) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run(projectId, platform, JSON.stringify(data), this.ts());
    this.log(projectId, null, 'credenciales', platform);
  }
}
