// preload：contextBridge 固定动作集。通道白名单集中于 api.ts，禁止透传 invoke。

import { contextBridge, ipcRenderer } from 'electron';
import { createMoChannelApi } from './api.ts';

const api = createMoChannelApi(ipcRenderer);
contextBridge.exposeInMainWorld('mochannel', api);

export type { MoChannelApi } from './api.ts';
