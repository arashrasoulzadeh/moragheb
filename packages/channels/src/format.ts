import type { Severity } from "@moragheb/plugin-sdk";

export function severityEmoji(severity: Severity): string {
  switch (severity) {
    case "critical":
      return "🔴";
    case "warning":
      return "🟠";
    case "info":
      return "🔵";
    case "ok":
      return "🟢";
  }
}

export function severityColorHex(severity: Severity): number {
  switch (severity) {
    case "critical":
      return 0xdc2626;
    case "warning":
      return 0xd97706;
    case "info":
      return 0x2563eb;
    case "ok":
      return 0x16a34a;
  }
}

export function escapeHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function truncateText(input: string, maxLen: number): string {
  if (input.length <= maxLen) return input;
  return `${input.slice(0, Math.max(0, maxLen - 3))}...`;
}

export function getHeaderIgnoreCase(
  headers: Record<string, string | undefined>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}
