import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from './db/index.ts';
import { itemTorrent, replacementPending } from './engine/sync.ts';
import { Scheduler } from './scheduler.ts';
import type { Services } from './services.ts';
import { SettingsStore } from './settings.ts';
import { Store } from './store.ts';

const search = vi.hoisted(() => ({ searchItem: vi.fn(), autoDispatch: vi.fn() }));
vi.mock('./engine/search.ts', () => ({ searchItem: search.searchItem }));
vi.mock('./engine/dispatch.ts', () => ({ autoDispatch: search.autoDispatch }));

const ptRelease = { source: 'prowlarr', sourceName: 'Prowlarr', indexer: 'x', indexerId: 1, guid: 'g1', title: 'Filme 2020 DUAL', size: 1, seeders: 5, leechers: 0, publishDate: null, infoUrl: null, downloadUrl: null, magnetUrl: null, infoHash: null, season: null, language: 'dual', resolution: 1080, quality: null, codec: null, score: 90, notes: [], autoEligible: true };

function setup() {
  const db = openDb(':memory:');
  const store = new Store(db);
  const svc = { db, store, settings: new SettingsStore(db), log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as unknown as Services;
  const item = store.addItem({ kind: 'movie', tmdbId: 1, imdbId: null, tvdbId: null, title: 'Filme', originalTitle: 'Filme', altTitles: [], year: 2020, overview: '', posterPath: null, backdropPath: null, genres: [], runtime: null, rating: null, seasons: [], cast: [] });
  return { svc, store, item, scheduler: new Scheduler(svc) };
}

beforeEach(() => {
  search.searchItem.mockReset().mockResolvedValue({ releases: [ptRelease], errors: [], sources: ['Prowlarr'] });
  search.autoDispatch.mockReset().mockResolvedValue(1);
});

describe('Scheduler.search', () => {
  it('item tirado da lista enquanto esperava na fila: a busca não roda nem quebra', async () => {
    const { store, item, scheduler } = setup();
    store.deleteItem(item.id);
    await expect(scheduler.search(item)).resolves.toBeUndefined();
    expect(search.searchItem).not.toHaveBeenCalled();
    expect(scheduler.isSearching(item.id)).toBe(false);
  });

  it('item tirado da lista no meio da busca: não quebra', async () => {
    const { store, item, scheduler } = setup();
    search.searchItem.mockImplementation(async () => (store.deleteItem(item.id), { releases: [ptRelease], errors: [], sources: ['Prowlarr'] }));
    await expect(scheduler.search(item)).resolves.toBeUndefined();
    expect(store.getItem(item.id)).toBeNull();
  });

  it('enviado à mão enquanto esperava: continua enviado e não manda outra cópia', async () => {
    const { store, item, scheduler } = setup();
    let release!: () => void;
    search.searchItem.mockImplementationOnce(() => new Promise((r) => (release = () => r({ releases: [], errors: [], sources: ['Prowlarr'] }))));
    const other = store.addItem({ ...store.getItem(item.id)!, tmdbId: 2, cast: [] } as never);
    const first = scheduler.search(other);
    const queued = scheduler.search(store.getItem(item.id)!);
    expect(store.getItem(item.id)!.status).toBe('searching');
    await vi.waitFor(() => expect(search.searchItem).toHaveBeenCalledTimes(1));
    store.update(item.id, { status: 'sent', statusDetail: 'Enviado ao qBittorrent' });
    release();
    await Promise.all([first, queued]);
    expect(store.getItem(item.id)!.status).toBe('sent');
    expect(search.autoDispatch).toHaveBeenCalledTimes(0);
    expect(store.releases(item.id)).toHaveLength(1);
  });

  it('reinício no meio da busca: o item volta para a fila', () => {
    const { store, item, scheduler } = setup();
    store.update(item.id, { status: 'searching', statusDetail: 'Procurando nas fontes…' });
    scheduler.start();
    scheduler.stop();
    expect(store.getItem(item.id)!.status).toBe('wanted');
    expect(store.dueForSearch(5).map((i) => i.id)).toEqual([item.id]);
  });
});

describe('itemTorrent', () => {
  const t = (hash: string, progress: number, tags = '') => ({ hash, progress, tags });
  it('acha pelo hash ou pela tag, e prefere o mais adiantado', () => {
    const list = [t('AAA', 0.8), t('bbb', 0, 'cineradar-13'), t('ccc', 1, 'cineradar-130')];
    expect(itemTorrent(list, { id: 13, downloadHash: 'bbb' })?.hash).toBe('bbb');
    expect(itemTorrent(list, { id: 13, downloadHash: 'aaa' })?.hash).toBe('AAA');
    expect(itemTorrent(list, { id: 99, downloadHash: null })).toBeNull();
    expect(itemTorrent([t('x', 1, 'foo, cineradar-10')], { id: 10, downloadHash: null })?.hash).toBe('x');
  });
  it('troca de cópia: o hash novo vence o torrent antigo da mesma tag, mesmo pronto', () => {
    const list = [t('old', 1, 'cineradar-9'), t('new', 0.1, 'cineradar-9')];
    expect(itemTorrent(list, { id: 9, downloadHash: 'new' })?.hash).toBe('new');
  });
});

describe('replacementPending', () => {
  const base = { status: 'downloading' as const, statusDetail: 'Baixando no qBittorrent', plexKey: '123', jellyfinId: null };
  it('segura o "disponível" enquanto a versão nova não foi importada', () => {
    expect(replacementPending(base)).toBe(true);
    expect(replacementPending({ ...base, status: 'sent' })).toBe(true);
    expect(replacementPending({ ...base, statusDetail: 'Importando 1 arquivo(s) no Radarr' })).toBe(false);
    expect(replacementPending({ ...base, status: 'available' })).toBe(false);
    // Primeiro download (ainda não estava no Plex/Jellyfin): segue o caminho de sempre.
    expect(replacementPending({ ...base, plexKey: null })).toBe(false);
  });
});
