// Título que já está no Plex/Jellyfin: "Buscar versões" põe na lista (se ainda não estiver), busca de novo
// e abre o detalhe, onde dá para escolher uma versão melhor em português.

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import type { Kind } from '../../../shared/types.ts';
import { api, ApiError } from '../api.ts';

export function SearchVersions({ kind, tmdbId }: { kind: Kind; tmdbId: number }) {
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const run = useMutation({
    mutationFn: () => api.addItem(kind, tmdbId, true),
    onSuccess: (item) => {
      void qc.invalidateQueries({ queryKey: ['items'] });
      void qc.invalidateQueries({ queryKey: ['library'] });
      void qc.invalidateQueries({ queryKey: ['discover'] });
      void qc.invalidateQueries({ queryKey: ['discover-list'] });
      params.set('item', String(item.id));
      setParams(params);
    },
  });
  return (
    <button
      type="button"
      className="want want-again"
      onClick={() => run.mutate()}
      disabled={run.isPending}
      title={run.error instanceof ApiError ? run.error.message : 'Procura versões novas em português; você escolhe qual baixar'}
    >
      <RefreshCw size={14} aria-hidden className={run.isPending ? 'spin' : undefined} />
      {run.isPending ? 'Buscando…' : run.error ? 'Tentar de novo' : 'Buscar versões'}
    </button>
  );
}
