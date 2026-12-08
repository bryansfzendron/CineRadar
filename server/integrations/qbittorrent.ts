// qBittorrent (opcional): usado só quando o Radarr/Sonarr recusam o push de um release de fora.
// O CineRadar adiciona o torrent numa categoria própria e, ao terminar, pede a importação manual ao *arr.

import { HttpError, requestText } from './http.ts';

export interface QbTorrent {
  hash: string;
  name: string;
  progress: number;
  state: string;
  content_path: string;
  save_path: string;
  category: string;
  /** Separadas por vírgula. */
  tags: string;
}

/** Tag que liga o torrent ao item, para achá-lo mesmo quando o release não traz o hash (link .torrent). */
export const itemTag = (itemId: number) => `cineradar-${itemId}`;

export function hasTag(t: Pick<QbTorrent, 'tags'>, tag: string): boolean {
  return (t.tags ?? '').split(',').some((x) => x.trim() === tag);
}

export class QBittorrent {
  private cookie: string | null = null;

  constructor(
    private readonly url: string,
    private readonly user: string,
    private readonly password: string,
    readonly category: string,
  ) {}

  get configured(): boolean {
    return Boolean(this.url);
  }

  private async login(): Promise<void> {
    const { text, headers } = await requestText(`${this.url}/api/v2/auth/login`, {
      service: 'qBittorrent',
      method: 'POST',
      headers: { Referer: this.url, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: this.user, password: this.password }).toString(),
    });
    if (text.trim() !== 'Ok.') throw new HttpError('qBittorrent: usuário ou senha recusados', 403);
    this.cookie = headers.get('set-cookie')?.split(';')[0] ?? null;
  }

  private async call(path: string, form?: Record<string, string>, retry = true): Promise<string> {
    if (!this.cookie && this.user) await this.login();
    try {
      const { text } = await requestText(`${this.url}/api/v2${path}`, {
        service: 'qBittorrent',
        method: form ? 'POST' : 'GET',
        headers: {
          Referer: this.url,
          ...(this.cookie ? { Cookie: this.cookie } : {}),
          ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        },
        body: form ? new URLSearchParams(form).toString() : undefined,
      });
      return text;
    } catch (err) {
      if (retry && err instanceof HttpError && err.status === 403 && this.user) {
        this.cookie = null;
        return this.call(path, form, false);
      }
      throw err;
    }
  }

  async version(): Promise<string> {
    return (await this.call('/app/version')).trim();
  }

  async add(urlOrMagnet: string, tag?: string): Promise<void> {
    await this.call('/torrents/createCategory', { category: this.category, savePath: '' }).catch(() => undefined);
    const res = await this.call('/torrents/add', { urls: urlOrMagnet, category: this.category, ...(tag ? { tags: tag } : {}) });
    if (res.trim() !== 'Ok.') throw new Error(`qBittorrent recusou o torrent: ${res.trim()}`);
  }

  /** Tira a tag de todos os torrents que a têm (a cópia antiga continua semeando, só deixa de ser acompanhada). */
  async untag(tag: string): Promise<void> {
    const list = JSON.parse(await this.call(`/torrents/info?tag=${encodeURIComponent(tag)}`)) as QbTorrent[];
    if (list.length === 0) return;
    await this.call('/torrents/removeTags', { hashes: list.map((t) => t.hash).join('|'), tags: tag });
  }

  /** Hash do torrent mais novo com a tag. O qBittorrent baixa o .torrent em segundo plano: espera um pouco. */
  async hashByTag(tag: string, tries = 10, waitMs = 1000): Promise<string | null> {
    for (let i = 0; i < tries; i++) {
      const list = JSON.parse(await this.call(`/torrents/info?tag=${encodeURIComponent(tag)}&sort=added_on&reverse=true`)) as QbTorrent[];
      if (list[0]) return list[0].hash.toLowerCase();
      await new Promise((r) => setTimeout(r, waitMs));
    }
    return null;
  }

  async torrents(): Promise<QbTorrent[]> {
    return JSON.parse(await this.call(`/torrents/info?category=${encodeURIComponent(this.category)}`)) as QbTorrent[];
  }
}

/** Hash (btih) de um magnet em hexadecimal minúsculo, como o qBittorrent mostra. Aceita o formato base32. */
export function magnetHash(magnet: string | null | undefined): string | null {
  const m = /xt=urn:btih:([a-z0-9]{32,40})(?![a-z0-9])/i.exec(magnet ?? '');
  if (!m) return null;
  const raw = m[1]!;
  if (raw.length === 40 && /^[0-9a-f]+$/i.test(raw)) return raw.toLowerCase();
  return raw.length === 32 ? base32ToHex(raw) : null;
}

function base32ToHex(text: string): string | null {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of text.toUpperCase()) {
    const v = alphabet.indexOf(ch);
    if (v < 0) return null;
    bits += v.toString(2).padStart(5, '0');
  }
  let hex = '';
  for (let i = 0; i + 4 <= bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}
