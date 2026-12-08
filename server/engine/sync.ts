// Mantém o status dos itens em dia com o mundo lá fora: fila do Radarr/Sonarr, qBittorrent e bibliotecas
// do Plex/Jellyfin.

import type { ItemStatus } from '../../shared/types.ts';
import type { ArrQueueRecord } from '../integrations/arr.ts';
import { errorMessage } from '../integrations/http.ts';
import type { JellyfinEntry } from '../integrations/jellyfin.ts';
import type { PlexEntry } from '../integrations/plex.ts';
import { hasTag, itemTag, type QbTorrent } from '../integrations/qbittorrent.ts';
import { isCamFile } from './ptbr.ts';
import type { Services } from '../services.ts';
import type { StoredItem } from '../store.ts';

const ACTIVE: ItemStatus[] = ['sent', 'downloading'];

function queueDetail(r: ArrQueueRecord): string {
  if (r.errorMessage) return r.errorMessage;
  const state = r.trackedDownloadState ?? r.status;
  const map: Record<string, string> = {
    downloading: 'Baixando',
    importPending: 'Aguardando importação',
    importing: 'Importando',
    importBlocked: 'Importação bloqueada (ver Radarr/Sonarr)',
    failedPending: 'Falhou, aguardando',
    queued: 'Na fila',
    paused: 'Pausado',
    completed: 'Concluído',
    stalled: 'Parado (sem seeders)',
  };
  const text = map[state] ?? state;
  return r.timeleft && state === 'downloading' ? `${text} · falta ${r.timeleft}` : text;
}

/** Fila do Radarr/Sonarr e torrents do qBittorrent → progresso dos itens enviados. */
export async function syncDownloads(svc: Services): Promise<void> {
  const items = svc.store.listItems().filter((i) => ACTIVE.includes(i.status));
  if (items.length === 0) return;

  const queues: Record<'movie' | 'series', ArrQueueRecord[] | null> = { movie: null, series: null };
  if (items.some((i) => i.kind === 'movie') && svc.radarr.configured) queues.movie = await svc.radarr.queue().catch(() => null);
  if (items.some((i) => i.kind === 'series') && svc.sonarr.configured) queues.series = await svc.sonarr.queue().catch(() => null);
  const torrents = svc.qbit.configured ? await svc.qbit.torrents().catch(() => []) : [];

  for (const item of items) {
    // Baixado direto pelo qBittorrent (o *arr recusou o push).
    const t = itemTorrent(torrents, item);
    if (t) {
      if (t.progress >= 1 && !(item.statusDetail ?? '').startsWith('Importando')) {
        const arr = item.kind === 'movie' ? svc.radarr : svc.sonarr;
        try {
          const n = await arr.manualImport(t.content_path, item.arrId!);
          svc.store.update(item.id, { status: 'downloading', progress: 1, statusDetail: `Importando ${n} arquivo(s) no ${arr.service}` });
          svc.store.event(item.id, 'download', `Download concluído; ${arr.service} importando ${n} arquivo(s)`);
        } catch (err) {
          svc.store.update(item.id, { statusDetail: `Importação falhou: ${errorMessage(err)}` });
        }
      } else if (t.progress < 1) {
        svc.store.update(item.id, { status: 'downloading', progress: t.progress, statusDetail: `Baixando no qBittorrent (${t.state})` });
      }
      continue;
    }
    const queue = item.kind === 'movie' ? queues.movie : queues.series;
    if (!queue || !item.arrId) continue;
    const records = queue.filter((r) => (item.kind === 'movie' ? r.movieId : r.seriesId) === item.arrId);
    if (records.length === 0) {
      // Troca de cópia pelo Radarr/Sonarr: saiu da fila depois de baixar = importou (a disponibilidade não
      // serve de sinal, a cópia antiga já estava no Plex).
      if (isReplacement(item) && item.status === 'downloading') {
        svc.store.update(item.id, { status: 'available', progress: null, statusDetail: 'Versão nova importada' });
        svc.store.event(item.id, 'available', `Versão nova importada no ${item.kind === 'movie' ? 'Radarr' : 'Sonarr'}`);
        void refreshLibraries(svc);
      }
      continue;
    }
    const size = records.reduce((s, r) => s + r.size, 0);
    const left = records.reduce((s, r) => s + r.sizeleft, 0);
    const progress = size > 0 ? Math.max(0, Math.min(1, 1 - left / size)) : 0;
    if (item.status !== 'downloading') svc.store.event(item.id, 'download', 'Download começou');
    svc.store.update(item.id, { status: 'downloading', progress, statusDetail: queueDetail(records[0]!) });
  }
}

/**
 * O torrent do item no qBittorrent: pelo hash gravado ou pela tag do item. Se houver mais de um (o pedido
 * foi reenviado), vale o mais adiantado, para um reenvio não esconder o que já estava quase pronto.
 */
export function itemTorrent<T extends Pick<QbTorrent, 'hash' | 'tags' | 'progress'>>(torrents: T[], item: Pick<StoredItem, 'id' | 'downloadHash'>): T | null {
  // O hash gravado no envio é o torrent da vez: um anterior com a mesma tag não pode passar na frente.
  const exact = item.downloadHash ? torrents.find((t) => t.hash.toLowerCase() === item.downloadHash) : undefined;
  if (exact) return exact;
  const tag = itemTag(item.id);
  const mine = torrents.filter((t) => hasTag(t, tag));
  return mine.sort((a, b) => b.progress - a.progress)[0] ?? null;
}

/** Plex/Jellyfin (e arquivos no Radarr/Sonarr) → "Disponível", com os links. */
export async function syncAvailability(svc: Services): Promise<void> {
  const items = svc.store.listItems();
  if (items.length === 0) return;

  let plex: Map<string, PlexEntry> | null = null;
  let jelly: Map<string, JellyfinEntry> | null = null;
  if (svc.plex.configured) plex = await svc.plex.library().catch((err) => (svc.log.warn(`Plex: ${errorMessage(err)}`), null));
  if (svc.jellyfin.configured) jelly = await svc.jellyfin.library().catch((err) => (svc.log.warn(`Jellyfin: ${errorMessage(err)}`), null));

  // Filmes com arquivo no Radarr contam como disponíveis mesmo antes do Plex/Jellyfin terminarem de varrer.
  const radarrFiles = new Set<number>();
  // Cópia gravada no cinema não conta como "tem": o título continua sendo procurado até achar uma boa.
  const radarrCam = new Set<number>();
  if (svc.radarr.configured && items.some((i) => i.kind === 'movie')) {
    for (const m of await svc.radarr.movies().catch(() => [])) {
      if (!m.hasFile) continue;
      radarrFiles.add(m.tmdbId);
      const q = m.movieFile?.quality?.quality?.name ?? '';
      if (CAM_QUALITIES.has(q.toUpperCase()) || (m.movieFile?.relativePath && isCamFile(m.movieFile.relativePath))) radarrCam.add(m.tmdbId);
    }
  }
  const sonarrDone = new Map<number, number>();
  if (svc.sonarr.configured && items.some((i) => i.kind === 'series')) {
    for (const s of await svc.sonarr.seriesList().catch(() => [])) {
      if (s.statistics) sonarrDone.set(s.id, s.statistics.episodeFileCount);
    }
  }

  for (const item of items) {
    const key = `${item.kind}:${item.tmdbId}`;
    const p = plex?.get(key) ?? null;
    const j = jelly?.get(key) ?? null;
    const patch: Parameters<Services['store']['update']>[1] = {};
    if (plex && (p?.ratingKey ?? null) !== item.plexKey) patch.plexKey = p?.ratingKey ?? null;
    if (jelly && (j?.id ?? null) !== item.jellyfinId) patch.jellyfinId = j?.id ?? null;

    const inServer = Boolean(p || j);
    const hasFiles = item.kind === 'movie' ? radarrFiles.has(item.tmdbId) : (item.arrId ? (sonarrDone.get(item.arrId) ?? 0) > 0 : false);
    // Só cópia de cinema (todos os arquivos conhecidos são CAM/TS): volta a procurar.
    const verdicts = item.kind === 'movie' ? [...(p?.files ?? []).map(isCamFile), ...(hasFiles ? [radarrCam.has(item.tmdbId)] : [])] : [];
    const camOnly = verdicts.length > 0 && verdicts.every(Boolean);
    if (replacementPending(item)) {
      // a cópia antiga já está lá; quem fecha a troca é o acompanhamento do download
    } else if (camOnly) {
      if (item.status === 'available') {
        patch.status = 'wanted';
        patch.statusDetail = CAM_DETAIL;
        patch.nextSearchAt = new Date().toISOString();
        svc.store.event(item.id, 'info', 'No Plex só tem cópia gravada no cinema (CAM); procurando uma versão boa em português');
      }
    } else if ((inServer || hasFiles) && item.status !== 'available') {
      patch.status = 'available';
      patch.progress = null;
      const where = [p && 'Plex', j && 'Jellyfin'].filter(Boolean).join(' e ');
      patch.statusDetail = where ? `No ${where}` : `Arquivo no ${item.kind === 'movie' ? 'Radarr' : 'Sonarr'}`;
      svc.store.event(item.id, 'available', where ? `Disponível no ${where}` : 'Arquivo importado; aguardando o Plex/Jellyfin');
    } else if (item.status === 'available' && inServer) {
      const where = [p && 'Plex', j && 'Jellyfin'].filter(Boolean).join(' e ');
      if (item.statusDetail !== `No ${where}`) patch.statusDetail = `No ${where}`;
    }
    if (Object.keys(patch).length) svc.store.update(item.id, patch);
  }
}

/** Depois de um import: pede para o Plex e o Jellyfin varrerem as bibliotecas. */
export async function refreshLibraries(svc: Services): Promise<void> {
  const tasks: Promise<unknown>[] = [];
  if (svc.plex.configured) tasks.push(svc.plex.refreshAll().catch((err) => svc.log.warn(`Plex refresh: ${errorMessage(err)}`)));
  if (svc.jellyfin.configured) tasks.push(svc.jellyfin.refresh().catch((err) => svc.log.warn(`Jellyfin refresh: ${errorMessage(err)}`)));
  await Promise.all(tasks);
}

const CAM_QUALITIES = new Set(['CAM', 'TELESYNC', 'TELECINE', 'WORKPRINT']);
export const CAM_DETAIL = 'Só tem cópia CAM (do cinema) · procurando versão boa';

/** Já tem uma cópia no Plex/Jellyfin: o envio é uma troca, não o primeiro download. */
export function isReplacement(item: Pick<StoredItem, 'plexKey' | 'jellyfinId'>): boolean {
  return Boolean(item.plexKey || item.jellyfinId);
}

/**
 * Troca de cópia ainda em andamento: enviado/baixando um título que já estava no Plex/Jellyfin, sem a
 * importação começada. Enquanto isso, estar no Plex não quer dizer que a versão nova chegou.
 */
export function replacementPending(item: Pick<StoredItem, 'status' | 'statusDetail' | 'plexKey' | 'jellyfinId'>): boolean {
  return ACTIVE.includes(item.status) && isReplacement(item) && !(item.statusDetail ?? '').startsWith('Importando');
}

export function isActive(item: StoredItem): boolean {
  return ACTIVE.includes(item.status);
}
