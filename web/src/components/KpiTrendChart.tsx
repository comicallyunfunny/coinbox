import React from 'react';

interface Point {
  label: string;
  value: number | null;
  target: number;
}

interface KpiTrendChartProps {
  title: string;
  points: Point[];
  activeTarget: number;
  baselineTarget: number;
  unit: string;
  operator: '>' | '<';
}

export function KpiTrendChart({
  title,
  points,
  activeTarget,
  baselineTarget,
  unit,
  operator,
}: KpiTrendChartProps) {
  const valid = points.filter(
    (p): p is { label: string; value: number; target: number } =>
      p.value !== null && p.value !== undefined
  );
  const unitSuffix = unit === '%' ? '%' : ` ${unit}`;

  if (valid.length === 0) {
    return (
      <div className="crt-card rounded-xl p-5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-display text-sm font-semibold text-white">{title}</h3>
          <span className="font-mono text-[11px] text-[#8E99AF]">
            Target {operator} {activeTarget}{unitSuffix}
          </span>
        </div>
        <div className="mt-6 text-xs text-[#6B768C]">No run data yet.</div>
      </div>
    );
  }

  const w = 440;
  const h = 160;
  const padL = 28;
  const padR = 24;
  const padT = 18;
  const padB = 26;
  const ratcheted = baselineTarget !== activeTarget;
  const vals = valid.map((p) => Number(p.value));
  for (const p of valid) vals.push(Number(p.target));
  vals.push(Number(activeTarget));
  if (ratcheted) vals.push(Number(baselineTarget));

  const rawMin = Math.min(...vals);
  const rawMax = Math.max(...vals);
  const minV = rawMin >= 0 ? Math.max(0, rawMin * 0.9) : rawMin * 1.1;
  const maxV = rawMax * 1.1 || 1;
  const range = Math.max(0.01, maxV - minV);
  const xAt = (i: number) =>
    valid.length === 1 ? w / 2 : padL + (i / (valid.length - 1)) * (w - padL - padR);
  const yAt = (v: number) => h - padB - ((Number(v) - minV) / range) * (h - padT - padB);

  const linePts = valid.map((p, i) => `${xAt(i)},${yAt(p.value)}`).join(' ');
  const segs: string[] = [];
  const stepDots: Array<{ x: number; y: number; label: string; tVal: number }> = [];
  if (valid.length > 1) {
    for (let i = 0; i < valid.length; i++) {
      const tx = xAt(i);
      const tVal = Number.isFinite(Number(valid[i].target))
        ? Number(valid[i].target)
        : Number(activeTarget);
      const ty = yAt(tVal);
      if (i === 0) segs.push(`M ${tx},${ty}`);
      else {
        segs.push(`H ${tx}`);
        const prevVal = Number.isFinite(Number(valid[i - 1].target))
          ? Number(valid[i - 1].target)
          : Number(activeTarget);
        if (tVal !== prevVal) {
          segs.push(`V ${ty}`);
          stepDots.push({ x: tx, y: ty, label: valid[i].label, tVal });
        }
      }
    }
  }

  return (
    <div className="crt-card rounded-xl p-5">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-display text-sm font-semibold text-white">{title}</h3>
        <div className="flex flex-wrap items-center gap-3 font-mono text-[10px] text-[#8E99AF]">
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-3 border-t-2 border-[#F5B700]" /> Actual
          </span>
          <span className="inline-flex items-center gap-1.5 text-[#4ADE80]">
            <span className="inline-block w-3 border-t-2 border-dashed border-[#22C55E]" />
            {operator} {activeTarget}{unitSuffix}
          </span>
          {ratcheted && (
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block w-3 border-t-2 border-dotted border-[#6B768C]" />
              Base {baselineTarget}{unitSuffix}
            </span>
          )}
        </div>
      </div>

      <svg
        viewBox={`0 0 ${w} ${h}`}
        className="h-[160px] w-full"
        style={{ fontFamily: 'JetBrains Mono, ui-monospace, monospace' }}
      >
        {[0, 0.5, 1].map((f) => (
          <line
            key={f}
            x1={padL}
            y1={padT + f * (h - padT - padB)}
            x2={w - padR}
            y2={padT + f * (h - padT - padB)}
            stroke="#1E2534"
            strokeWidth="1"
          />
        ))}
        {ratcheted && (
          <line
            x1={padL}
            y1={yAt(baselineTarget)}
            x2={w - padR}
            y2={yAt(baselineTarget)}
            stroke="#6B768C"
            strokeDasharray="2 4"
            strokeWidth="1.2"
          />
        )}
        {valid.length === 1 ? (
          <line
            x1={padL}
            y1={yAt(activeTarget)}
            x2={w - padR}
            y2={yAt(activeTarget)}
            stroke="#22C55E"
            strokeDasharray="4 4"
            strokeWidth="1.5"
          />
        ) : (
          <path
            d={segs.join(' ')}
            fill="none"
            stroke="#22C55E"
            strokeDasharray="4 4"
            strokeWidth="1.5"
          />
        )}
        {valid.length > 1 && (
          <polyline fill="none" stroke="#F5B700" strokeWidth="2.5" strokeLinejoin="round" points={linePts} />
        )}
        {stepDots.map((d, idx) => (
          <circle key={idx} cx={d.x} cy={d.y} r="3.2" fill="#22C55E">
            <title>{`${d.label}: target → ${operator} ${d.tVal}${unitSuffix}`}</title>
          </circle>
        ))}
        {valid.map((p, i) => (
          <g key={i}>
            <circle cx={xAt(i)} cy={yAt(p.value)} r="4" fill="#F5B700" stroke="#12161F" strokeWidth="1.5">
              <title>{`${p.label}: ${p.value}${unitSuffix}`}</title>
            </circle>
            <text x={xAt(i)} y={h - 6} textAnchor="middle" fill="#8E99AF" fontSize="9.5">
              {p.label}
            </text>
          </g>
        ))}
      </svg>
    </div>
  );
}
