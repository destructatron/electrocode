import type { ElectronApi } from "@shared/api.js";

declare global {
  interface Window {
    electrocode: ElectronApi;
  }
}

export type { ElectronApi };
export const api: ElectronApi = window.electrocode;
