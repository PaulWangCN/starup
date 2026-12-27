// 基于 location.hash 的轻量路由
import { useEffect, useState } from 'react';

export type RouteName =
  | 'chat'
  | 'board'
  | 'inbox'
  | 'tasks'
  | 'night'
  | 'schedules'
  | 'capabilities'
  | 'agents'
  | 'models'
  | 'codegraph'
  | 'skills'
  | 'mcp'
  | 'memory'
  | 'usage'
  | 'reliability'
  | 'evals'
  | 'iteration'
  | 'hooks'
  | 'settings';

export interface Route {
  name: RouteName;
  id: string | null;
  raw: string;
}

const ROUTE_NAMES: RouteName[] = ['chat', 'board', 'inbox', 'tasks', 'night', 'schedules', 'capabilities', 'agents', 'models', 'codegraph', 'skills', 'mcp', 'memory', 'usage', 'reliability', 'evals', 'iteration', 'hooks', 'settings'];

function parseHash(): Route {
  const raw = window.location.hash.replace(/^#\/?/, '');
  const [first, ...rest] = raw.split('/');
  const name = first as RouteName;
  if (!ROUTE_NAMES.includes(name)) return { name: 'chat', id: null, raw };
  const idPart = rest.join('/');
  let id: string | null = null;
  if (idPart) {
    try {
      id = decodeURIComponent(idPart);
    } catch {
      id = idPart;
    }
  }
  return { name, id, raw };
}

export function navigate(path: string): void {
  const target = path.startsWith('#') ? path : `#${path.startsWith('/') ? '' : '/'}${path}`;
  if (window.location.hash === target) return;
  window.location.hash = target;
}

export function useHashRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseHash());
  useEffect(() => {
    const onChange = () => setRoute(parseHash());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}
