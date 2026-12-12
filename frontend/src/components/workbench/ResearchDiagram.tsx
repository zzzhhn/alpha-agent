/** Illustrations of the validation process. Neither diagram encodes a result. */
export function ResearchDiagram({ kind }: { kind: "expression" | "validation" | "screen" }) {
  return (
    <svg viewBox="0 0 212 124" aria-hidden="true" fill="none" stroke="currentColor" className="w-full text-tm-muted">
      <path d="M4 12h16m-8-8v16m180-8h16m-8-8v16M4 112h16m-8-8v16m180-8h16m-8-8v16" stroke="var(--tm-rule-2)" />
      {kind === "expression" ? (
        <>
          <path d="M14 62h184M106 8v108" strokeDasharray="2 5" stroke="var(--tm-rule-2)" />
          {Array.from({ length: 13 }, (_, i) => (
            <ellipse key={i} cx="106" cy="62" rx="63" ry="24" transform={`rotate(${(i - 6) * 9} 106 62)`}
              opacity={i === 6 ? 1 : 0.45} stroke={i === 6 ? "var(--tm-accent)" : undefined} strokeWidth={i === 6 ? 1.8 : 0.85} />
          ))}
          <circle cx="106" cy="62" r="3" fill="var(--tm-accent)" stroke="none" />
        </>
      ) : kind === "screen" ? (
        <>
          <path d="M76 14v96M136 14v96" stroke="var(--tm-rule-2)" strokeDasharray="3 4" />
          {Array.from({ length: 11 }, (_, i) => {
            const y = 22 + i * 8;
            const focus = i % 5 === 0;
            const end = 62 + (y - 62) * 0.5;
            return <g key={i} stroke={focus ? "var(--tm-accent)" : undefined} opacity={focus ? 1 : .55}>
              <circle cx="26" cy={y} r="2" />
              <path d={`M31 ${y}C85 ${y} 84 ${end} 134 ${end}`} />
              {focus && <><path d={`M134 ${end}h41`} strokeWidth="1.5" /><rect x="175" y={end - 3} width="6" height="6" fill="var(--tm-accent)" /></>}
            </g>;
          })}
        </>
      ) : (
        <>
          {[0, 1, 2].map(i => (
            <g key={i} transform={`translate(${24 + i * 28} ${23 + i * 28})`}>
              <rect width="77" height="21" stroke="var(--tm-rule-2)" />
              {Array.from({length: 10}, (_, stripe) => <path key={stripe} d={`M${stripe * 7 + 2} 20l10-19`} opacity=".55" />)}
              <rect x="82" width="28" height="21" stroke="var(--tm-accent)" fill="var(--tm-accent)" fillOpacity=".14" />
            </g>
          ))}
          <path d="M106 44v7m28 21v7" strokeDasharray="2 2" />
        </>
      )}
    </svg>
  );
}
