'use client';

import * as React from 'react';
import {
  Calendar,
  CreditCard,
  Globe,
  Image as ImageIcon,
  Layers,
  Megaphone,
  PenTool,
  Sparkles,
  Tag as TagIcon,
} from 'lucide-react';
import { TOOL_LABELS, type ToolKind } from '../../lib/starters';

// Our own small icons for the tools a starter or a linked tool row names.
// They are lucide icons from F64's scaffold, never another product's icons.
const TOOL_ICONS: Record<ToolKind, React.ComponentType<React.SVGProps<SVGSVGElement> & { size?: number }>> = {
  convert_and_flow: Layers,
  ad_accounts: Megaphone,
  google_tag_manager: TagIcon,
  media_tools: ImageIcon,
  calendar_links: Calendar,
  payment_links: CreditCard,
  figma: PenTool,
  model: Sparkles,
  browser: Globe,
};

export function ToolIcon({ kind, size = 14 }: { kind: ToolKind; size?: number }) {
  const Icon = TOOL_ICONS[kind] ?? Sparkles;
  return <Icon size={size} aria-hidden="true" />;
}

export function ToolIcons({
  kinds,
  labelled = false,
}: {
  kinds: readonly ToolKind[];
  labelled?: boolean;
}) {
  if (kinds.length === 0) return null;
  const names = kinds.map((kind) => TOOL_LABELS[kind]).join(', ');
  return (
    <span
      className="fs-tool-icons"
      aria-label={labelled ? names : undefined}
      aria-hidden={labelled ? undefined : true}
    >
      {kinds.map((kind) => (
        <span className="fs-tool-icon" key={kind}>
          <ToolIcon kind={kind} />
        </span>
      ))}
    </span>
  );
}
