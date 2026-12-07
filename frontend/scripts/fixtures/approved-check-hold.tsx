import { useState } from "react";
import { createRoot } from "react-dom/client";
import { TmCheckbox } from "../../src/components/tm/TmField";
import { ZooCatalog } from "../../src/components/zoo/ZooCatalog";
import { listZoo, removeFromZoo, type ZooEntry } from "../../src/lib/factor-zoo";
import "../../src/app/globals.css";

const key = "alphacore.factor.zoo.v1";
const samples: ZooEntry[] = [
  { id: "draft", name: "Research draft", expression: "rank(close)", hypothesis: "", savedAt: "2026-12-07" },
  { id: "other", name: "Keep this factor", expression: "rank(open)", hypothesis: "", savedAt: "2026-12-06" },
];

function Fixture({ locale }: { locale: "en" | "zh" }) {
  const [checked, setChecked] = useState(false);
  const [entries, setEntries] = useState(listZoo);
  const [attempts, setAttempts] = useState(0);
  const noop = () => {};
  return (
    <main className="min-w-0 overflow-x-clip">
      <form id="checkbox-fixture">
        <TmCheckbox checked={checked} onChange={setChecked} label="Schedule" name="schedule" value="daily" required />
        <fieldset disabled>
          <TmCheckbox checked onChange={() => { throw new Error("Disabled checkbox changed"); }} label="Disabled slot" name="slot" />
        </fieldset>
      </form>
      <output id="delete-attempts">{attempts}</output>
      <ZooCatalog entries={entries} staleIds={new Set()} locale={locale}
        onLoadBacktest={noop} onLoadReport={noop} onLoadScreener={noop}
        onDelete={(id) => {
          setAttempts(count => count + 1);
          removeFromZoo(id);
          const next = listZoo();
          if (next.some(entry => entry.id === id)) return false;
          setEntries(next);
          return true;
        }}
      />
    </main>
  );
}

export function mountFixture(locale: "en" | "zh") {
  window.localStorage.setItem(key, JSON.stringify(samples));
  createRoot(document.getElementById("root")!).render(<Fixture locale={locale} />);
}
