import { QUARANTINE_MARK } from "./guards";
import { sha256Hex } from "./hash";
import type { CompactReceipt, Receipt, ToolArgs, ToolName } from "./types";

export const MIN_QUOTE_CHARS = 12;

export const normalize = (s: string): string => s.replace(/\s+/g, " ").trim();

export function stableArgs(args: ToolArgs): string {
  return JSON.stringify(Object.keys(args).sort().map((k) => [k, args[k]]));
}

export interface QuoteCheck {
  ok: boolean;
  reason?: string;
  tool?: ToolName;
}

/**
 * Append-only ledger of tool outputs. Receipt ids are content hashes, so the same
 * tool call against the same data always yields the same id.
 */
export class ReceiptLedger {
  private readonly byId = new Map<string, Receipt>();
  private readonly order: string[] = [];

  async add(input: Omit<Receipt, "id">): Promise<Receipt> {
    const hash = await sha256Hex(`${input.tool}\n${stableArgs(input.args)}\n${input.output}`);
    const id = `r_${hash.slice(0, 10)}`;
    const existing = this.byId.get(id);
    if (existing) return existing;
    const receipt: Receipt = { ...input, id };
    this.byId.set(id, receipt);
    this.order.push(id);
    return receipt;
  }

  get(id: string): Receipt | undefined {
    return this.byId.get(id);
  }

  all(): Receipt[] {
    return this.order.map((id) => this.byId.get(id) as Receipt);
  }

  get size(): number {
    return this.order.length;
  }

  verifyQuote(receiptId: string, quote: string): QuoteCheck {
    const receipt = this.byId.get(receiptId);
    if (!receipt) return { ok: false, reason: "receipt does not exist (fabricated or mistyped id)" };
    const q = normalize(quote);
    const tool = receipt.tool;
    if (q.length < MIN_QUOTE_CHARS) return { ok: false, tool, reason: `quote is shorter than ${MIN_QUOTE_CHARS} characters` };
    if (q.includes(QUARANTINE_MARK)) return { ok: false, tool, reason: "quote points at quarantined content" };
    if (!normalize(receipt.output).includes(q)) return { ok: false, tool, reason: `quote not found verbatim in ${tool} output` };
    return { ok: true, tool };
  }
}

/** Context budgeting: what the reasoner sees is capped per receipt and in total. */
export function compactReceipts(receipts: Receipt[], perReceipt = 6000, total = 40000): CompactReceipt[] {
  let used = 0;
  return receipts.map((r) => {
    const budget = Math.max(400, Math.min(perReceipt, total - used));
    const truncated = r.output.length > budget;
    const output = truncated ? r.output.slice(0, budget) + "\n...[truncated]" : r.output;
    used += output.length;
    return { id: r.id, tool: r.tool, args: r.args, output, truncated };
  });
}

/** Commits to the exact set and order of evidence a run collected. Approvals are chained from this root. */
export function ledgerRoot(receiptIds: readonly string[]): Promise<string> {
  return sha256Hex(`ledgerline/ledger/v1\n${receiptIds.join("\n")}`);
}
