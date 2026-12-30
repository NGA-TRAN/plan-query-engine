import type {
  DatasetManifest,
  Engine,
  EngineOptions,
  OptimizerSetting,
} from "../core/queryApi.ts";
import optimizerSettings from "../core/optimizerSettings.json" with { type: "json" };
import { listDatasets as catalog } from "../datasets/catalog.ts";
import { createQueryEngine as controller } from "./queryEngine.ts";

export type * from "../core/queryApi.ts";
export const apiVersion = 1;

export function listDatasets(): DatasetManifest[] {
  return catalog();
}

/** A fresh catalog from the packaged engine, without starting a worker. */
export function listOptimizerSettings(): OptimizerSetting[] {
  return structuredClone(optimizerSettings) as OptimizerSetting[];
}

// Resolve against the installed module, not the host page or its base path.
export function createQueryEngine({
  ipcDatasets,
  initializationTimeoutMs,
  queryTimeoutMs,
}: EngineOptions = {}): Engine {
  const moduleUrl = import.meta.url;
  return controller({
    ipcDatasets,
    initializationTimeoutMs,
    queryTimeoutMs,
    bindingsUrl: new URL("plan_query_engine.js", moduleUrl).href,
    wasmUrl: new URL("plan_query_engine_bg.wasm", moduleUrl).href,
  });
}
