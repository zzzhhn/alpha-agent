import { useState } from "react";
import { hydrateRoot } from "react-dom/client";
import { SegmentedTabs } from "../../src/components/ui/SegmentedTabs";
import { TmToggleGroup } from "../../src/components/tm/TmToggleGroup";
import "../../src/app/globals.css";

const items = [
  { key: "one", label: "A" },
  { key: "two", label: "Medium" },
  { key: "three", label: "Long account history", badge: <span>18</span> },
];

export function Fixture() {
  const [tab, setTab] = useState("three");
  const [radio, setRadio] = useState("one");
  return (
    <>
      <SegmentedTabs active={tab} items={items} onChange={setTab} ariaLabel="Accounts" idBase="accounts" />
      <TmToggleGroup value={radio} onChange={setRadio} orientation="vertical" ariaLabel="Filter"
        options={items.map(({ key, label }) => ({ value: key, label, disabled: key === "two" }))} />
    </>
  );
}

export function hydrateFixture() {
  hydrateRoot(document.getElementById("root")!, <Fixture />);
}
