import { GUIDE } from "./content";

/** A folio index, not a percentage read: one leaf per chapter, in tab order. */
export function ChapterPlate({ chapter, zh }: { chapter: string; zh: boolean }) {
  const current = GUIDE.findIndex(section => section.id === chapter);
  if (current < 0) return null;
  const number = (n: number) => String(n).padStart(2, "0");
  return (
    <figure className="w-[clamp(164px,15vw,245px)] shrink-0 self-start text-tm-muted">
      <svg viewBox="0 0 220 184" fill="none" aria-hidden="true" className="w-full">
        <path d="M8 14h12m-6-6v12m186-6h12m-6-6v12M8 170h12m-6-6v12m186-6h12m-6-6v12" stroke="var(--tm-rule-2)" />
        <path d="M25 50v68m85-105v158m85-121v68M16 85h188" stroke="var(--tm-rule-2)" strokeDasharray="2 5" />
        {GUIDE.map((section, i) => (
          <path key={section.id} transform={`translate(0 ${23 + i * 12})`} stroke="currentColor" strokeWidth=".8"
            d="M25 37 110 0l85 37-85 37z" fill="var(--tm-bg)" fillOpacity=".72" />
        )).reverse()}
        {/* The active leaf stays on top, including at the bottom of the stack. */}
        <g stroke="var(--tm-accent)" className="motion-safe:transition-[transform] motion-safe:duration-[var(--tm-motion-travel)] motion-safe:ease-[var(--tm-motion-ease)]"
          style={{ transform: `translateY(${23 + current * 12}px)` }}>
          <path d="M25 37 110 0l85 37-85 37z" strokeWidth="1.6" fill="var(--tm-accent)" fillOpacity=".15" />
          <path d="M43 37 110 8l67 29-67 29zM110 8v58M43 37h134" strokeWidth=".9" />
        </g>
      </svg>
      <figcaption className="flex justify-between border-t border-tm-rule pt-2 font-tm-mono text-xs">
        <span>{zh ? "当前章节" : "Chapter"}</span>
        <span><b className="font-medium text-tm-accent">{number(current + 1)}</b> / {number(GUIDE.length)}</span>
      </figcaption>
    </figure>
  );
}
