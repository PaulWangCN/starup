// 内置模型目录的按需加载入口。
//
// 目录数据（src/web/modelCatalogData.ts，随包 442 KB 源码）几乎是整份 ModelsPage chunk 的体积来源，
// 但页面首屏渲染并不需要它（只有模型卡片的「上下文窗口 / 参考价格」提示用得到）。
// 这里用动态 import 把它拆成独立异步 chunk：页面骨架与供应商卡片先出，目录就绪后再补算提示；
// 模块级缓存保证全局只拉一次，Providers/模型页第二次打开时同步命中（首帧即非 null）。
import { useEffect, useState } from 'react';

/** 目录模块的类型（只取类型，不会把数据打进入口 chunk）。 */
export type ModelCatalog = typeof import('../../../src/web/modelCatalog');

let loadedCatalog: ModelCatalog | null = null;
let pendingCatalog: Promise<ModelCatalog> | null = null;

/** 已加载则同步返回，用于避免二次打开时的空帧。 */
export function getLoadedModelCatalog(): ModelCatalog | null {
  return loadedCatalog;
}

export function loadModelCatalog(): Promise<ModelCatalog> {
  if (loadedCatalog) return Promise.resolve(loadedCatalog);
  if (!pendingCatalog) {
    pendingCatalog = import('../../../src/web/modelCatalog').then((mod) => {
      loadedCatalog = mod;
      return mod;
    });
  }
  return pendingCatalog;
}

export interface ModelCatalogState {
  /** 目录模块；尚未加载完成时为 null */
  catalog: ModelCatalog | null;
  /** 异步 chunk 加载失败（例如产物缺失）：调用方应提示重试，而不是一直转圈 */
  failed: boolean;
}

export function useModelCatalog(): ModelCatalogState {
  const [catalog, setCatalog] = useState<ModelCatalog | null>(() => getLoadedModelCatalog());
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (catalog) return;
    let alive = true;
    loadModelCatalog().then(
      (mod) => {
        if (alive) setCatalog(mod);
      },
      () => {
        if (alive) setFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [catalog]);

  return { catalog, failed };
}
