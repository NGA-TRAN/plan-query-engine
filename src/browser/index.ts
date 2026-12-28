import type {
  DatasetManifest,
  Engine,
  EngineOptions,
} from "../core/queryApi.ts";
import { listDatasets as catalog } from "../datasets/catalog.ts";
import { createQueryEngine as controller } from "./queryEngine.ts";

export type * from "../core/queryApi.ts";
export const apiVersion = 1;

export function listDatasets(): DatasetManifest[] {
  return catalog();
}

// Resolve against the installed module, not the host page or its base path.
export function createQueryEngine({ ipcDatasets }: EngineOptions = {}): Engine {
  const moduleUrl = import.meta.url;
  return controller({
    ipcDatasets,
    bindingsUrl: new URL("plan_query_engine.js", moduleUrl).href,
    wasmUrl: new URL("plan_query_engine_bg.wasm", moduleUrl).href,
  });
}
