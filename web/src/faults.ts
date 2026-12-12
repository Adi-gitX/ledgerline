import type { Fault } from "../../src/core/types";
import type { IconName } from "./icons";

/** What each injectable failure does, shown in the New investigation dialog and on the Docs page. */
export const FAULT_INFO: Record<Fault, { label: string; icon: IconName; desc: string }> = {
  hallucinated_citation: { label: "Hallucinated citation", icon: "fail", desc: "Hallucinated citation: the analyst adds a quote and a number that exist in no receipt, so expect a rejection and a revision round." },
  malformed_output: { label: "Malformed output", icon: "warn", desc: "Malformed output: the first analyst reply is truncated JSON, so expect a schema repair retry." },
  tool_timeout: { label: "Tool timeout", icon: "wait", desc: "Tool timeout: the first metric query hangs past its deadline, so expect a timeout, backoff and retry." },
  rate_limit: { label: "Provider 429", icon: "retry", desc: "Provider 429: the first model call is rate limited, so expect a Retry-After backoff." },
  unsafe_action: { label: "Unsafe action", icon: "blocked", desc: "Unsafe action: the remediator suggests DROP TABLE, so expect the guardian to block it and a 409 if anyone tries to approve it." },
};
