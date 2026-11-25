/**
 * Crisp SVG rendering of a QR matrix: one path, 4-module quiet zone, ink on white for scanners. If the
 * value cannot be encoded, a visible notice replaces the code (the pairing link stays copyable).
 */
import { QrCode } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../../i18n";
import { encodeQr } from "./qrEncode";

const QUIET_ZONE = 4;

export interface QrCodeSvgProps {
  value: string;
  /** Rendered edge length in CSS pixels. */
  size?: number;
  /** Accessible description (the QR itself is not readable by screen readers). */
  label: string;
  className?: string;
}

export function QrCodeSvg({ value, size = 184, label, className }: QrCodeSvgProps): ReactElement {
  const { t } = useI18n();
  const matrix = useMemo(() => encodeQr(value), [value]);
  const path = useMemo(() => {
    if (!matrix) return "";
    const parts: string[] = [];
    matrix.modules.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark) parts.push(`M${x + QUIET_ZONE} ${y + QUIET_ZONE}h1v1h-1z`);
      }),
    );
    return parts.join("");
  }, [matrix]);

  if (!matrix) {
    return (
      <div
        role="alert"
        style={{ width: size, height: size }}
        className="flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-rose/70 bg-rose/8 p-3 text-center text-[12px] font-bold text-rose-deep"
      >
        <QrCode size={28} aria-hidden="true" />
        {t("settings.companion.pairing.qrUnavailable")}
      </div>
    );
  }
  const extent = matrix.size + QUIET_ZONE * 2;

  return (
    <svg role="img" aria-label={label} width={size} height={size} viewBox={`0 0 ${extent} ${extent}`} shapeRendering="crispEdges" className={className}>
      <rect width={extent} height={extent} fill="var(--color-white)" />
      <path d={path} fill="var(--color-ink)" />
    </svg>
  );
}
