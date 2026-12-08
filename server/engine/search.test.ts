import { describe, expect, it } from 'vitest';
import type { ArrRelease } from '../integrations/arr.ts';
import { DEFAULT_AUTO_RULE } from './score.ts';
import { fromArr, rank } from './search.ts';

const item = {
  kind: 'movie' as const,
  title: 'Jogos Vorazes: Amanhecer na Colheita',
  originalTitle: 'The Hunger Games: Sunrise on the Reaping',
  year: 2026,
  altTitles: [],
};
const rel = (title: string, rejections: string[] = []): ArrRelease => ({
  guid: title,
  indexerId: 1,
  indexer: 'Torrent dos Filmes (BR) (Prowlarr)',
  title,
  size: 2e9,
  seeders: 50,
  protocol: 'torrent',
  rejections,
});

describe('resultados do Radarr', () => {
  it('o que o Radarr não reconheceu passa pela conferência de título', () => {
    const raw = [
      rel('As Cronicas de Narnia (2005) 720p Dublado pt-BR', ['Unable to parse release']),
      rel('Jogos Vorazes Amanhecer na Colheita 2026 1080p WEB-DL DUAL', ['Unable to parse release']),
      rel('The.Hunger.Games.Sunrise.on.the.Reaping.2026.1080p.WEB-DL.DUAL'),
    ].map((r) => fromArr(r, 'radarr'));
    const titles = rank(item, raw, DEFAULT_AUTO_RULE).map((r) => r.title);
    expect(titles).not.toContain('As Cronicas de Narnia (2005) 720p Dublado pt-BR');
    expect(titles).toHaveLength(2);
  });
});
