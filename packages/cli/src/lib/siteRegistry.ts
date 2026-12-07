/**
 * 站点命令的扩展注册口。
 *
 * 公开构建永远不会调用 `registerSiteCommand`，`site export` 就是“这一版没有”；
 * 内部构建在入口里注册它，命令才存在；公开构建永远不注册。
 */
import type { CmdCtx, Out } from './siteCmd';

export type SiteCommand = (ctx: CmdCtx) => Promise<Out>;

const extra = new Map<string, SiteCommand>();

export function registerSiteCommand(name: string, handler: SiteCommand): void {
  extra.set(name, handler);
}

export function getSiteCommand(name: string): SiteCommand | undefined {
  return extra.get(name);
}
