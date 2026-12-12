/** Size limits for pasted incidents. Zod-free so the web bundle can share them without pulling in Zod. */
export const INCIDENT_LIMITS = {
  bodyBytes: 64 * 1024,
  titleMin: 3,
  titleMax: 200,
  reportMin: 20,
  reportMax: 4000,
  serviceMax: 80,
  logsBytes: 48 * 1024,
  logLines: 2000,
  lineChars: 2000,
  metricsBytes: 16 * 1024,
  deployNotesBytes: 8 * 1024,
  runbookBytes: 8 * 1024,
} as const;

export const utf8Bytes = (s: string): number => new TextEncoder().encode(s).byteLength;
