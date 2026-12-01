export function buildSyntheticSmokePdfBytes(tag?: string): Uint8Array;
export function validateSmokeTargetUrl(rawUrl: string, productionOrigin?: string): string;
export function runSyntheticStagingSmokeTest(options: {
  url: string;
  cookie?: string | undefined;
  productionOrigin?: string | undefined;
  tag?: string | undefined;
  fetchFn?: typeof fetch | undefined;
}): Promise<{
  origin: string;
  authenticatedFlowExecuted: boolean;
  batchId?: string;
  documentId?: string;
  summary: string;
}>;
