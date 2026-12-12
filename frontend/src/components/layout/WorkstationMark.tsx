/** The masthead uses the same 24-unit grid as the workstation icons. */
export function WorkstationMark({ className = "size-6" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={`shrink-0 text-tm-accent ${className}`} fill="currentColor" aria-hidden="true">
      <path d="M1 21 11.5 2h3.8L4.8 21zM8 21l8.9-16 2 3.5L12 21zM15.3 21l4.9-8.9 2 3.6-2.9 5.3z" />
    </svg>
  );
}
