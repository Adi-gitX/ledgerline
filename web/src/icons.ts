import {
  ArrowDownToLine,
  Ban,
  Check,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  CircleCheck,
  CircleX,
  CodeXml,
  Copy,
  createElement,
  Download,
  FlaskConical,
  History,
  Hourglass,
  Link,
  Lock,
  Play,
  Receipt,
  RotateCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Square,
  TriangleAlert,
  UserCheck,
  Wrench,
  X,
  type IconNode,
} from "lucide";

/** The interface's whole icon set: one library (Lucide), one stroke weight, sized to the text it sits beside. */
const ICONS = {
  play: Play,
  stop: Square,
  history: History,
  source: CodeXml,
  chevron: ChevronRight,
  collapse: ChevronsDownUp,
  expand: ChevronsUpDown,
  search: Search,
  copy: Copy,
  check: Check,
  close: X,
  pass: CircleCheck,
  fail: CircleX,
  warn: TriangleAlert,
  policy: ShieldCheck,
  gate: ShieldAlert,
  lock: Lock,
  blocked: Ban,
  wait: Hourglass,
  approved: UserCheck,
  download: Download,
  link: Link,
  sim: FlaskConical,
  tool: Wrench,
  receipt: Receipt,
  retry: RotateCw,
  follow: ArrowDownToLine,
} satisfies Record<string, IconNode>;

export type IconName = keyof typeof ICONS;

export function icon(name: IconName, size = 14): SVGElement {
  const el = createElement(ICONS[name], { width: size, height: size, "stroke-width": 1.75, "aria-hidden": "true", focusable: "false", class: "icon" });
  return el as unknown as SVGElement;
}
