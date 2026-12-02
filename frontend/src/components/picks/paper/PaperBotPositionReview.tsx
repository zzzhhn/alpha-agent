"use client";

import { useEffect, useState } from "react";
import { useLocale } from "@/components/layout/LocaleProvider";
import { useTimezonePreference } from "@/hooks/useTimezonePreference";
import { TmDrawer } from "@/components/tm/TmDrawer";
import { TmButton } from "@/components/tm/TmButton";
import { fetchPaperBotPositionReviews, type HoldingReview, type PaperBotPositionReview as Review } from "@/lib/api/paper-bot";
import { holdingReviewLabel } from "./holdingReviewLabel";
import { t } from "@/lib/i18n";
import { PaperBotState, botZonedTime } from "./PaperBotUi";

/** Only read existing model notes on demand; opening this drawer never wakes a bot. */
export default function PaperBotPositionReview({userId,accountId,ticker,receipt,runAt,onClose,onRun}: {
  readonly receipt?:HoldingReview; readonly runAt?:string;
  readonly userId:string;
  readonly accountId:number; readonly ticker:string; readonly onClose:()=>void; readonly onRun:(id:string)=>void;
}) {
  const {locale}=useLocale();
  const { timeZone } = useTimezonePreference();
  const [review,setReview]=useState<Review | null>(null);
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState<unknown>(null);
  const [revision,setRevision]=useState(0);
  useEffect(()=>{
    let cancelled=false;
    setLoading(true);setError(null);setReview(null);
    void fetchPaperBotPositionReviews(userId,accountId).then(data=>{
      if(!cancelled)setReview(data.positions.find(row=>row.ticker===ticker) ?? null);
    }).catch(reason=>{if(!cancelled)setError(reason);}).finally(()=>{if(!cancelled)setLoading(false);});
    return ()=>{cancelled=true;};
  },[userId,accountId,ticker,revision]);
  return <TmDrawer open onClose={onClose} closeLabel={t(locale,"sim.bot.close")} title={`${ticker} · ${t(locale,"sim.bot.holding_review")}`} width="lg">
    <section className="mb-4 border-b border-tm-rule pb-4">
      <p className="font-semibold">{holdingReviewLabel(locale,receipt)}</p>
      {runAt && <p className="text-xs text-tm-muted">{botZonedTime(runAt,locale,timeZone)}</p>}
      {receipt && <p className="mt-2 text-sm">{receipt.in_snapshot ? (locale==="zh"?"在本轮正式研究快照中":"In this run’s ranked research") : (locale==="zh"?"不在本轮正式研究快照中":"Outside this run’s ranked research")}</p>}
      {receipt?.evidence.map(e=><p key={e.id} className="text-sm text-tm-muted">{e.source==="holding_factor"?(locale==="zh"?"持仓补查":"Holding supplement"):(locale==="zh"?"正式快照":"Ranked snapshot")} · {e.date} · {e.detail}{e.id===receipt.citation?(locale==="zh"?" · 已引用":" · cited"):""}</p>)}
      {receipt?.status==="insufficient" && <p className="text-sm text-tm-muted">{locale==="zh"?"本轮输入没有可用的当期个股研究。报价、未交易或旧笔记都不代表已复核。":"No usable current research for this holding in the run input. Quotes, inactivity and prior notes are not reviews."}</p>}
    </section>
    {loading || error ? <PaperBotState loading={loading} error={error} onRetry={()=>setRevision(value=>value+1)} /> : review?.run_id ? <div className="space-y-5 text-sm leading-6">
      <p className="text-xs text-tm-muted">{locale==="zh"?"最近一次模型笔记（可能来自更早一轮）":"Latest model note (may be from an earlier run)"}</p>
      <p className="whitespace-pre-wrap break-words text-tm-fg">{review.note || "—"}</p>
      <dl className="space-y-4">{(["thesis","invalidation","review_after"] as const).map(key=><div key={key}><dt className="text-xs text-tm-muted">{t(locale,`sim.bot.position_${key}`)}</dt><dd className="mt-1 whitespace-pre-wrap break-words text-tm-fg">{review[key] || "—"}</dd></div>)}</dl>
      <p className="font-tm-mono text-xs text-tm-muted">{t(locale,"sim.bot.reviewed_at")} · {review.updated_at ? `${botZonedTime(review.updated_at,locale,timeZone)}` : "—"}</p>
      <TmButton variant="secondary" onClick={()=>onRun(review.run_id!)}>{t(locale,"sim.bot.source_run")}</TmButton>
    </div> : <p className="text-sm leading-6 text-tm-muted">{locale==="zh"?"暂无单独的模型笔记。":"No separate model note recorded."}</p>}
  </TmDrawer>;
}
