/**
 * 公开入口：客户拿到的 CLI。
 *
 * 私有命令不在这个构建里——它们由内部构建在启动时注册，
 * 公开包永远不 import 它，所以命令表里不会出现、代码也不会被带进技能包。
 */
import { runCli } from './main';

void runCli();
