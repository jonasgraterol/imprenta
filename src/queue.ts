// La cola de publicación. Estados: pendiente → aprobada → publicando → publicada | fallida.
// - `con_aprobacion`: la pieza espera a que el director la apruebe.
// - `automatico`: la cola la aprueba sola (queda registrado como aprobación automática).
// - Freno: se consulta antes de CADA envío, no una vez por pasada.
import type { Store } from './store.ts';
import type { Notifier, Piece, Platform } from './types.ts';
import { QuotaError, RejectedError, TokenError, type PlatformAdapter } from './adapters/adapter.ts';
import { brakeForToken, safeNotify } from './tokens.ts';

export interface TickReport {
  published: string[];
  failed: string[];
  deferred: string[];
  braked: string[];
}

export class PublishQueue {
  private readonly store: Store;
  private readonly notifier: Notifier;
  private readonly adapters: Map<Platform, PlatformAdapter>;

  constructor(store: Store, notifier: Notifier, adapters: PlatformAdapter[]) {
    this.store = store;
    this.notifier = notifier;
    this.adapters = new Map(adapters.map((a) => [a.platform, a]));
  }

  /** Aprobación del director (modo con_aprobacion). */
  approve(pieceId: string): void {
    if (!this.store.transition(pieceId, 'pendiente', 'aprobada')) {
      throw new Error(`la pieza ${pieceId} no está pendiente (está ${this.store.getPiece(pieceId).status})`);
    }
  }

  /** El director vuelve a poner en cola una pieza fallida. */
  retry(pieceId: string): void {
    if (!this.store.transition(pieceId, 'fallida', 'aprobada')) throw new Error(`la pieza ${pieceId} no está fallida`);
  }

  /**
   * Al arrancar: una pieza que quedó en `publicando` (el proceso murió a mitad) NO se reenvía, porque pudo
   * haber salido y reenviarla duplicaría la publicación. Queda fallida y se avisa para revisarla a mano.
   */
  async recoverInterrupted(): Promise<string[]> {
    const ids: string[] = [];
    for (const project of this.store.listProjects()) {
      for (const p of this.store.listPieces(project.id, 'publicando')) {
        if (this.store.transition(p.id, 'publicando', 'fallida', { error: 'interrumpida a mitad de envío: revisar en la plataforma si salió antes de reintentar' })) {
          ids.push(p.id);
          await safeNotify(this.store, this.notifier, { projectId: p.projectId, pieceId: p.id, kind: 'interrumpida', message: `la pieza ${p.id} (${p.platform}) se cortó a mitad de envío; revisar si salió` });
        }
      }
    }
    return ids;
  }

  /** Una pasada por todos los proyectos. */
  async tick(): Promise<TickReport> {
    const report: TickReport = { published: [], failed: [], deferred: [], braked: [] };
    for (const project of this.store.listProjects()) {
      await this.runProject(project.id, report);
    }
    return report;
  }

  private async runProject(projectId: string, report: TickReport): Promise<void> {
    const project = this.store.getProject(projectId);
    if (project.braked) {
      report.braked.push(projectId);
      return;
    }
    if (project.mode === 'automatico') {
      for (const p of this.store.listPieces(projectId, 'pendiente')) this.store.transition(p.id, 'pendiente', 'aprobada');
    }

    const saturated = new Set<Platform>();
    for (const piece of this.store.listPieces(projectId, 'aprobada')) {
      if (saturated.has(piece.platform)) continue;
      // El freno se relee antes de cada envío: si el director lo pone a mitad de pasada, no sale nada más.
      if (this.store.getProject(projectId).braked) {
        report.braked.push(projectId);
        return;
      }
      const outcome = await this.send(piece);
      if (outcome === 'publicada') report.published.push(piece.id);
      else if (outcome === 'fallida') report.failed.push(piece.id);
      else if (outcome === 'cupo') {
        saturated.add(piece.platform);
        report.deferred.push(piece.id);
      } else {
        report.braked.push(projectId);
        return;
      }
    }
  }

  private async send(piece: Piece): Promise<'publicada' | 'fallida' | 'cupo' | 'token'> {
    const adapter = this.adapters.get(piece.platform);
    if (!this.store.transition(piece.id, 'aprobada', 'publicando')) return 'cupo'; // otro worker la tomó
    if (!adapter) return this.fail(piece, `no hay adaptador configurado para ${piece.platform}`);

    try {
      const res = await adapter.publish(piece.payload, { projectId: piece.projectId, pieceId: piece.id });
      this.store.transition(piece.id, 'publicando', 'publicada', { platformId: res.platformId, platformUrl: res.platformUrl });
      if (res.note) this.store.log(piece.projectId, piece.id, 'nota', res.note);
      return 'publicada';
    } catch (e) {
      const err = e as Error;
      if (err instanceof TokenError) {
        // No salió: vuelve a aprobada y sale sola cuando el director reconecte la cuenta y suelte el freno.
        this.store.transition(piece.id, 'publicando', 'aprobada', { error: err.message });
        await brakeForToken(this.store, this.notifier, piece.projectId, `${piece.platform}: ${err.message}`);
        return 'token';
      }
      if (err instanceof QuotaError) {
        this.store.transition(piece.id, 'publicando', 'aprobada', { error: err.message });
        this.store.log(piece.projectId, piece.id, 'cupo', err.message);
        return 'cupo';
      }
      return this.fail(piece, err instanceof RejectedError ? err.message : `error inesperado: ${err.message}`);
    }
  }

  private async fail(piece: Piece, message: string): Promise<'fallida'> {
    this.store.transition(piece.id, 'publicando', 'fallida', { error: message });
    // En automático nadie está mirando: toda fallida genera aviso.
    await safeNotify(this.store, this.notifier, { projectId: piece.projectId, pieceId: piece.id, kind: 'fallida', message: `${piece.platform}: ${message}` });
    return 'fallida';
  }
}
