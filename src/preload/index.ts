import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import { ipc } from "@shared/ipc.js";
import type { ElectronApi } from "@shared/api.js";
import type { ChatViewState, EntryPage, LoginEvent, NotificationRequest } from "@shared/ipc.js";

export type { ElectronApi };

function subscribe<T>(channel: string): (cb: (value: T) => void) => () => void {
  return (cb) => {
    const listener = (_event: IpcRendererEvent, value: T): void => cb(value);
    ipcRenderer.on(channel, listener);
    return () => {
      ipcRenderer.removeListener(channel, listener);
    };
  };
}

const api: ElectronApi = {
  sessions: {
    list: () => ipcRenderer.invoke(ipc.sessionsList),
    create: (options) => ipcRenderer.invoke(ipc.sessionsCreate, options),
    delete: (id) => ipcRenderer.invoke(ipc.sessionsDelete, id)
  },
  chat: {
    open: (id) => ipcRenderer.invoke(ipc.chatOpen, id),
    close: () => ipcRenderer.invoke(ipc.chatClose),
    entries: (id, cursor) => ipcRenderer.invoke(ipc.chatEntries, id, cursor),
    send: (id, text, whenBusy) => ipcRenderer.invoke(ipc.chatSend, id, text, whenBusy),
    stop: (id) => ipcRenderer.invoke(ipc.chatStop, id),
    reset: (id, handoff) => ipcRenderer.invoke(ipc.chatReset, id, handoff),
    configure: (id, change) => ipcRenderer.invoke(ipc.chatConfigure, id, change),
    onWatch: subscribe<ChatViewState>(ipc.chatWatchEvent)
  },
  providers: {
    list: () => ipcRenderer.invoke(ipc.providersList),
    refresh: () => ipcRenderer.invoke(ipc.providersRefresh),
    setKey: (id, key) => ipcRenderer.invoke(ipc.providersSetKey, id, key),
    logout: (id) => ipcRenderer.invoke(ipc.providersLogout, id),
    loginStart: (id, type) => ipcRenderer.invoke(ipc.providersLoginStart, id, type),
    loginAnswer: (promptId, value) => ipcRenderer.send(ipc.providersLoginAnswer, promptId, value),
    loginCancel: () => ipcRenderer.send(ipc.providersLoginCancel),
    onLoginEvent: subscribe<LoginEvent>(ipc.providersLoginEvent),
    customAdd: (input) => ipcRenderer.invoke(ipc.providersCustomAdd, input),
    customRemove: (id) => ipcRenderer.invoke(ipc.providersCustomRemove, id),
    customPatch: (id, patch) => ipcRenderer.invoke(ipc.providersCustomPatch, id, patch)
  },
  notifications: {
    show: (request: NotificationRequest) => ipcRenderer.invoke(ipc.notificationsShow, request)
  },
  dialog: {
    pickDir: () => ipcRenderer.invoke(ipc.dialogPickDir)
  },
  shell: {
    openExternal: (url) => ipcRenderer.invoke(ipc.shellOpenExternal, url)
  },
  settings: {
    get: () => ipcRenderer.invoke(ipc.settingsGet),
    set: (patch) => ipcRenderer.invoke(ipc.settingsSet, patch)
  },
  agentsMd: {
    status: (cwd) => ipcRenderer.invoke(ipc.agentsMdStatus, cwd)
  },
  skills: {
    status: (cwd) => ipcRenderer.invoke(ipc.skillsStatus, cwd)
  }
};

contextBridge.exposeInMainWorld("electrocode", api);
