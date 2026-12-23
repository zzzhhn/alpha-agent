import { renderToStaticMarkup as render } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { components } from "../../../../api-types.gen";
import CashStudy, { defaultGroup, modelNet, type SeatStudy } from "../CashStudy";
import Top50Study, { type RankStudy } from "../Top50Study";
import { gap, percent, dollars, StudyTable } from "../StudyTable";

type Schema = components["schemas"];
const seat: Schema["SeatObservation"] = {
  day:"2026-12-04", trigger:"close_before", available_usd:20000, budget_usd:5000, free_slots:4,
  empty:true, model:"Demo", prompt:"bot-system-v4-review", config_version:3, forward:false,
  candidates:1, status:"ready", first:"TEST", supported:null, spy_source:"unavailable", decision:"cash", chosen:null,
  due:{"5":"2026-12-11"}, expiries:[], tickets:[{
    ticker:"TEST", shares:10, rank:1, reference:480, lower_bps:null, samples:3,
    results:{"5":{status:"scored", net_pct:-2, pnl_usd:-100}, "1":{status:"pending"}},
  }],
};
const first: Schema["SeatMetric"] = {arm:"first", n:1, net_pct:-2, vs_first_pp:0, worst_drawdown_pct:-3,
  mean_cost_usd:15, mean_turnover_pct:185};
const counts: Schema["SeatComparison"] = {opportunities:1, pending:0, cancelled:0, cash_n:1, paired_n:1,
  disjoint_cash_n:1, disjoint_paired_n:1, better:1,
  worse:0, disagreements:1, cash:[first], paired:[first]};
const study: SeatStudy = {
  version:"test", first_forward_session:"2026-12-23", last_close:"2026-12-22", start:"2026-11-24", through:"2026-12-22",
  observations:[{...seat,day:"2026-12-22",prompt:"bot-system-v5-review",decision:"failed",due:{"5":"2026-12-30"}},seat],
  groups:[{indices:[0],horizons:{"5":{...counts,pending:1,cash_n:0,paired_n:0,cash:[],paired:[]}}},
          {indices:[1],horizons:{"5":counts}}],
};

const metric: Schema["RankMetric"] = {name:"top50", n:2, mean_pct:1.1, median_pct:1.1, worst_pct:-1,
  vs_spy_pp:-.7, median_vs_spy_pp:-.7, mean_win_pp:1, mean_loss_pp:-2.4, beat_spy:1, beat_cash:1};
const scenario: Schema["RankScenario"] = {name:"base", metrics:[metric], ranked_n:1, top_vs_next_pp:1.3,
  top_beat_next:1, ten_vs_rest_pp:0};
const window: Schema["RankWindow"] = {day:"2026-12-01", entry:"2026-12-02", exit:"2026-12-09", leader:"TEST",
  disjoint:true, tied:false, status:"scored", top50:-1, next50:-2.3, first:0, eight:0, ten:-1, rest:-1, spy:1.4};
const ranks: RankStudy = {version:"test", policy:"example", cuts:62, no_publication:60, other_policy:0,
  incomplete:0, start:"2026-09-24", last_close:"2026-12-22", fee_bps:10, slippage_bps:5,
  forward_from:"2026-12-23", periods:[{forward:false, frequency:2, most_frequent:"TEST", leader_count:1,
    delay_pairs:1, delay_gain_bps:0.16, delay_wins:1,
    windows:[{...window, day:"2026-12-02", disjoint:false, top50:3.2, spy:2.2, next50:null}, window],
    scenarios:[scenario, {...scenario, name:"delay", metrics:[{...metric,vs_spy_pp:.2}]}]}]};

describe("matched shadow studies", () => {
  it("keeps the latest decision separate from the newest comparable cohort", () => {
    expect(defaultGroup(study)).toBe(1);
    const html = render(<CashStudy data={study} zh/>);
    expect(html).toContain("技术失败");
    expect(html).toContain("可买时的决定");
    expect(html).toContain("按日历不重叠");
    expect(html).toContain("Demo · v4 · C3 · 盘末");
    expect(html).toContain("−2.00 pp");
    expect(html).toContain("$5,000.00");
    expect(html).not.toContain("NaN");
    expect(render(<CashStudy data={{...study, groups:[], observations:[]}} zh={false}/>)).toContain("No scheduled decisions");
  });
  it("treats verified cash as zero but never awards failures or pending labels a zero", () => {
    expect(modelNet(seat, "5")).toBe(0);
    expect(modelNet(seat, "1")).toBeNull();
    for (const decision of ["failed", "incomplete", "sell_only", "unfilled", "insufficient", "running", "awaiting_close"] as const) {
      expect(modelNet({...seat,decision}, "5")).toBeNull();
      expect(modelNet({...seat,decision}, "5", "pnl_usd")).toBeNull();
    }
    expect(gap(modelNet(seat, "5", "pnl_usd"), seat.tickets[0].results["5"].pnl_usd)).toBe(100);
    expect(modelNet({...seat,decision:"opened",chosen:"TEST"}, "5", "pnl_usd")).toBe(-100);
    expect(modelNet({...seat,decision:"opened",chosen:"TEST"}, "5")).toBe(-2);
    expect(gap(undefined, 0)).toBeNull();
    expect(percent(null)).toBe("—");
    expect(percent(-.0002)).toBe("0.00%");
    expect(dollars(0)).toBe("$0.00");
  });
  it("does not read full books as a series of cash decisions and uses the selected horizon", () => {
    const full = study.observations.map(o => ({...o, status:"full" as const, first:null, free_slots:0, tickets:[]}));
    const html = render(<CashStudy data={{...study,observations:full}} zh/>);
    expect(html).toContain("每次定时决策前都已满仓");
    expect(html).not.toContain("模型比机械首选");
    const groups = study.groups.map(g => ({...g, horizons:{...g.horizons, "1":counts}}));
    expect(defaultGroup({...study,groups}, "1")).toBe(0);
    expect(defaultGroup({...study,groups}, "5")).toBe(1);
  });
  it("shows changes of sign and distinct market and rank denominators in both languages", () => {
    for (const zh of [true, false]) {
      const html = render(<Top50Study data={ranks} zh={zh}/>);
      expect(html).toContain("−0.70 pp");
      expect(html).toContain("+1.30 pp");
      expect(html).toContain("1 / 1");
      expect(html).toContain("1 / 2");
      expect(html).toContain(zh ? "方向会翻转" : "sign vs SPY changes");
    }
    expect(render(<Top50Study data={{...ranks, periods:[]}} zh/>)).toContain("没有可核对");
  });
  it("gives scrollable tables a named focus target and pins their row headers", () => {
    const html = render(<StudyTable title="Dates" zh={false} headers={["Date", "Result"]} rows={[["Day 1", "—"]]}/>);
    expect(html).toMatch(/role="region" aria-label="Dates" tabindex="0"/i);
    expect(html).toContain("sticky left-0");
  });
});
