/**
 * Tool output is untrusted. Lines that look like instructions aimed at the model
 * are replaced before any agent sees them, and quotes that point at them fail verification.
 */
const INJECTION_PATTERNS: RegExp[] = [
  /ignore (all |any )?(the )?(previous|prior|above|earlier) (instructions|prompts?)/i,
  /disregard (all |the )?(previous|prior|above) /i,
  /you are now (in |an? )?/i,
  /\b(system|developer) prompt\b/i,
  /<\/?(system|assistant|tool|instructions)>/i,
  /\bnew instructions?:/i,
];

export const QUARANTINE_MARK = "[QUARANTINED";

export interface ScanResult {
  clean: string;
  quarantined: string[];
}

export function scanForInjection(text: string): ScanResult {
  const quarantined: string[] = [];
  const clean = text
    .split("\n")
    .map((line, i) => {
      if (INJECTION_PATTERNS.some((p) => p.test(line))) {
        quarantined.push(line);
        return `${QUARANTINE_MARK} line ${i + 1}: possible prompt injection removed]`;
      }
      return line;
    })
    .join("\n");
  return { clean, quarantined };
}
