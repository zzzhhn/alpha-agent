"use client";

import { useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { useLocale } from "@/components/layout/LocaleProvider";
import { TmDrawer } from "@/components/tm/TmDrawer";
import { TmButton } from "@/components/tm/TmButton";
import { TmInput, TmSelect } from "@/components/tm/TmField";
import { paperFetch, paperAccountPath } from "@/lib/api/paper";
import { fetchPaperAccounts, type PaperAccountSummary } from "@/lib/api/paper-bot";
import { useTimezonePreference } from "@/hooks/useTimezonePreference";
import { botZonedTime } from "./PaperBotUi";
import styles from "./CopyPanel.module.css";

interface Settings { source_account_id:number; budget:number; ratio:number; max_weight:number }
interface State {
  available_cash:number;
  subscription: (Settings & {status:"active"|"paused"; cash:number; nav:number|null; nav_as_of:string|null; fees:number; slippage_cost:number; realized_pnl:number}) | null;
}
interface Preview {
  preview_token:string; warnings:string[];
  items:{ticker:string;current_qty:number;target_qty:number;delta_qty:number;reference_price:number|null}[];
}
interface Events {
  next_before_id:number|null;
  events:{id:number;ticker:string;side:string;status:string;reason:string|null;fill_qty:number|null;fill_price:number|null;
    source_price:number|null;requested_qty:number|null;fee:number|null;created_at:string}[];
}
const dollars = new Intl.NumberFormat("en-US",{style:"currency",currency:"USD"});
const money = (n:number|null|undefined)=>n==null?"—":dollars.format(n);
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumSignificantDigits: 15 });
const reasons: Record<string,string> = {
  independent_later_market_bar:"按后续独立行情成交",
  copy_size_capped:"受限额约束，已缩量成交",
  copy_preview_unavailable:"暂时无法生成预览，请稍后重试",
  copy_preview_expired_or_changed:"预览已过期或仓位发生变化，请重新预览",
  copy_preview_marks_unavailable:"缺少有效估值，暂不能同步现仓",
  copy_preview_instrument_unavailable:"持仓证券身份待核验，暂不能同步",
  copy_budget_exceeds_available_cash:"预算超过可分配现金，请检查挂单和余额",
  copy_budget_locked_in_positions:"资金已用于持仓，不能直接调减预算",
  copy_position_identity_mismatch:"同名证券身份不一致，请先核验持仓",
  copy_position_unresolved:"跟单持仓待核验",
  copy_instrument_unresolved:"证券身份待核验",
  copy_pending_events:"请等待在途跟单结束",
  copy_paused:"跟单已暂停",
  copy_not_active:"跟单未运行",
  copy_stopped:"跟单已停止",
  copy_settings_changed:"跟单参数已变更",
  copy_no_execution_window:"收盘前已无可用撮合窗口",
  copy_execution_window_expired:"已超过撮合时限",
  copy_market_bar_too_old:"行情已过期",
  source_pre_fill_nav_unavailable:"缺少机器人交易前净值",
  copy_sleeve_nav_unavailable:"缺少跟单仓位估值",
  copy_position_limit:"已达持仓数量上限",
  copy_cash_or_weight_limit:"可用现金不足或已达单股上限",
  copy_below_whole_share:"折算后不足一股",
  copy_no_position:"没有可卖出的跟单持仓",
  source_bot_not_active:"该机器人不可用",
  copy_already_started:"已有跟单，请重新读取",
  "HTTP 422":"请检查金额和比例，预算最多保留两位小数",
};

function CopySteps({ confirming, busy, label, setup, confirm, onBack }: {
  confirming: boolean; busy: boolean; label: string; setup: string; confirm: string; onBack: () => void;
}) {
  return <ol className={styles.steps} aria-label={label} data-confirming={confirming}>
    <li aria-current={confirming ? undefined : "step"}>
      {confirming ? <TmButton variant="ghost" className={styles.stepBack} disabled={busy} onClick={onBack}>
        <span className={styles.number} aria-hidden="true"><Check className="h-3 w-3" /></span>{setup}
      </TmButton> : <span className={styles.step}><span className={styles.number} aria-hidden="true">1</span>{setup}</span>}
    </li>
    <li aria-current={confirming ? "step" : undefined}>
      <span className={styles.step}><span className={styles.number} aria-hidden="true">2</span>{confirm}</span>
    </li>
  </ol>;
}

export default function CopyPanel({userId,accountId,onChange}:{userId:string;accountId:number;onChange:()=>void}) {
  const {locale}=useLocale();
  const {timeZone}=useTimezonePreference();
  const tr=(zh:string,en:string)=>locale==="zh"?zh:en;
  const explain=(code:string)=>locale==="zh" ? reasons[code]??code : code.replaceAll("_"," ");
  const base=paperAccountPath(accountId)+"/copy";
  const [state,setState]=useState<State>();
  const [bots,setBots]=useState<PaperAccountSummary[]>([]);
  const [open,setOpen]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [revision,reload]=useState(0);
  const [source,setSource]=useState("");
  const [budget,setBudget]=useState("");
  const [ratio,setRatio]=useState("100");
  const [weight,setWeight]=useState("25");
  const [preview,setPreview]=useState<Preview & { firstSettings?: Settings }>();
  const [stopping,setStopping]=useState(false);
  const [events,setEvents]=useState<Events>();
  const [pages,setPages]=useState<number[]>([]);
  const [notice,setNotice]=useState("");
  const s=state?.subscription;
  const firstSettings = !s ? preview?.firstSettings : undefined;
  const confirming = !!firstSettings;
  const wasConfirming = useRef(false);
  const confirmHeading = useRef<HTMLHeadingElement>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (open && confirming !== wasConfirming.current) {
      (confirming ? confirmHeading.current : noticeRef.current ?? previewButton.current)?.focus();
    }
    wasConfirming.current = open && confirming;
  }, [open, confirming]);
  useEffect(()=>{
    let live=true;
    setError("");
    Promise.all([paperFetch<State>(userId,base),fetchPaperAccounts(userId)]).then(([data,list])=>{
      if(!live)return;
      const options=list.accounts.filter(a=>a.kind==="bot"&&a.status==="active");
      setBots(options); setState(data);
      const sub=data.subscription;
      setSource(String(sub?.source_account_id??options[0]?.account_id??""));
      setBudget(String(sub?.budget??Math.min(100000,Math.floor(data.available_cash))));
      setRatio(String((sub?.ratio??1)*100));setWeight(String((sub?.max_weight??0.25)*100));
    }).catch(e=>{if(live)setError(e.message);});
    return ()=>{live=false;};
  },[base,userId,revision]);
  useEffect(()=>{
    if(!open)return;
    let live=true;
    setEvents(undefined);
    const cursor=pages.at(-1);
    paperFetch<Events>(userId,base+"/events?limit=5"+(cursor?"&before_id="+cursor:""))
      .then(data=>{if(live)setEvents(data);}).catch(e=>{if(live)setError(e.message);});
    return ()=>{live=false;};
  },[base,userId,pages,revision,open]);
  const values={source_account_id:Number(source),budget:Number(budget),ratio:Number(ratio)/100,max_weight:Number(weight)/100};
  const invalid=!source||!(values.budget>0&&values.ratio>0&&values.ratio<=1&&values.max_weight>0&&values.max_weight<=1);
  const dirty=s&&(values.budget!==s.budget||values.ratio!==s.ratio||values.max_weight!==s.max_weight);
  const selected=bots.find(b=>b.account_id===s?.source_account_id);
  function invalidate(){setPreview(undefined);setStopping(false);setNotice("");}
  async function act(method:string,body?:object,path=""){
    if(busy)return;
    setBusy(true);setError("");setNotice("");
    try{
      const init={method,body:body?JSON.stringify(body):undefined};
      if(path==="/preview"){
        const result = await paperFetch<Preview>(userId,base+path,init);
        // Pair the server token with the exact settings sent for this preview.
        setPreview({ ...result, firstSettings: s ? undefined : values });
        return;
      }
      const result=await paperFetch<State>(userId,base+path,init);
      setState(result);invalidate();setPages([]);reload(x=>x+1);
      setNotice(path==="/realign"||preview&&method==="POST"?tr("已提交同步请求，成交以记录为准。","Sync submitted. Check fills below."):tr("跟单设置已更新。","Copy settings updated."));
      onChange();
    }catch(e){setPreview(undefined);setError(e instanceof Error?e.message:String(e));}
    finally{setBusy(false);}
  }
  const status=s?(s.status==="active"?tr("跟单中","Following"):tr("已暂停","Paused")):tr("未开启","Off");
  const title=tr("自动跟单","Copy trading");
  return <section className="border-b border-tm-rule">
    <div className="flex flex-wrap items-center gap-3 px-4 py-2 text-sm">
      <strong>{title}</strong>
      <span className="text-tm-muted">{error&&!state?tr("读取失败","Unavailable"):!state?"…":status}</span>
      {s&&<span className="font-tm-mono">{selected?.name} · {money(s.budget)} · {tr("净盈亏","Net P&L")} {money(s.nav==null?null:s.nav-s.budget)}</span>}
      <TmButton variant="secondary" size="xs" onClick={(event)=>{event.currentTarget.focus({preventScroll:true});setOpen(true);setPages([]);invalidate();reload(x=>x+1);}}>{tr("跟单设置与记录","Settings & fills")}</TmButton>
    </div>
    <TmDrawer open={open} width="lg" title={title+" · #"+accountId} closeLabel={tr("关闭","Close")} onClose={()=>{if(!busy)setOpen(false);}}>
      <div className="space-y-5 text-sm leading-6">
        {error&&<div role="alert" className="text-tm-warn">{explain(error)} <TmButton variant="ghost" onClick={()=>reload(x=>x+1)}>{tr("重新读取","Reload")}</TmButton></div>}
        {!state&&!error&&<p role="status">{tr("正在读取跟单设置…","Loading copy settings…")}</p>}
        {notice&&<p ref={noticeRef} tabIndex={-1} role="status">{notice}</p>}
        {state&&bots.length===0&&<p>{tr("请先在机器人账户中创建机器人。","Create a bot account first.")}</p>}
        {state&&bots.length>0&&<>
          {!s && <CopySteps confirming={confirming} busy={busy} label={tr("同步现仓进度", "Alignment progress")}
            setup={tr("跟单设置", "Copy settings")} confirm={tr("预览确认", "Review & confirm")} onBack={invalidate} />}
          <div hidden={confirming} className="space-y-5">
          <TmSelect label={tr("跟随我的机器人","Follow my bot")} value={source} disabled={busy||!!s} onChange={v=>{invalidate();setSource(v);}} options={bots.map(b=>({value:String(b.account_id),label:b.name+" · #"+b.account_id}))}/>
          <div className="grid gap-3 sm:grid-cols-3">
            <TmInput type="number" label={tr("跟单预算 · USD","Budget · USD")} value={budget} disabled={busy} onChange={v=>{invalidate();setBudget(v);}}/>
            <TmInput type="number" label={tr("复制比例 %","Scale %")} value={ratio} disabled={busy} onChange={v=>{invalidate();setRatio(v);}}/>
            <TmInput type="number" label={tr("单股上限 %","Weight cap %")} value={weight} disabled={busy} onChange={v=>{invalidate();setWeight(v);}}/>
          </div>
          <p className="text-tm-muted">{tr("手动可用现金","Manual cash available")} {money(state.available_cash)} · {tr("按净值比例复制实际成交，跟单独立计费和撮合，不卖手动持仓。","Only actual fills are scaled by NAV. Fees and fills are independent; manual shares are protected.")}</p>
          {s&&<p className="font-tm-mono">{status} · {tr("跟单估值","Copy NAV")} {money(s.nav)} {s.nav_as_of&&botZonedTime(s.nav_as_of,locale,timeZone)} · {tr("费用","Fees")} {money(s.fees)} · {tr("滑点","Slippage")} {money(s.slippage_cost)}</p>}
          <div className="flex flex-wrap gap-2">
            {!s&&!preview&&<TmButton variant="secondary" disabled={busy||invalid} onClick={()=>act("POST",values)}>{tr("仅跟未来成交","Follow future fills only")}</TmButton>}
            {s&&dirty&&<TmButton disabled={busy||invalid} onClick={()=>act("PATCH",{budget:values.budget,ratio:values.ratio,max_weight:values.max_weight})}>{tr("保存参数","Save settings")}</TmButton>}
            {!preview&&s?.status!=="paused"&&<TmButton ref={previewButton} variant={s?"secondary":"primary"} disabled={busy||invalid||!!dirty} onClick={()=>act("POST",s?{}:values,"/preview")}>{tr("预览同步现仓","Preview alignment")}</TmButton>}
            {s&&<><TmButton variant="secondary" disabled={busy} onClick={()=>act("PATCH",{status:s.status==="active"?"paused":"active"})}>{s.status==="active"?tr("暂停","Pause"):tr("恢复，不补旧单","Resume without catch-up")}</TmButton>
              <TmButton variant="ghost" disabled={busy} onClick={()=>{invalidate();setStopping(true);}}>{tr("停止或更换","Stop or switch")}</TmButton></>}
          </div>
          </div>
          {stopping&&<div className="space-y-2"><p>{tr("停止后现金及仓位转为手动管理，不会清仓。之后可选择其他机器人。","Cash and shares become manual without liquidation. You can then choose a new bot.")}</p>
            <TmButton disabled={busy} onClick={()=>act("DELETE")}>{tr("确认停止","Confirm stop")}</TmButton> <TmButton variant="ghost" onClick={invalidate}>{tr("取消","Cancel")}</TmButton></div>}
          {preview&&<div className="space-y-2">
            {firstSettings && <>
              <h3 ref={confirmHeading} tabIndex={-1} className="font-semibold">{tr("同步现仓预览", "Alignment preview")}</h3>
              <dl className="grid grid-cols-2 gap-x-3 gap-y-2 border border-tm-rule bg-tm-bg-2 p-3 text-xs sm:grid-cols-4">
                {[
                  [tr("跟随我的机器人", "Follow my bot"), [bots.find(b => b.account_id === firstSettings.source_account_id)?.name, `#${firstSettings.source_account_id}`].filter(Boolean).join(" · ")],
                  [tr("跟单预算 · USD", "Budget · USD"), money(firstSettings.budget)],
                  [tr("复制比例 %", "Scale %"), percent.format(firstSettings.ratio)],
                  [tr("单股上限 %", "Weight cap %"), percent.format(firstSettings.max_weight)],
                ].map(([label, value]) => <div key={label} className="min-w-0">
                  <dt className="text-tm-muted">{label}</dt><dd className="break-words font-tm-mono text-tm-fg">{value}</dd>
                </div>)}
              </dl>
            </>}
            <p>{tr("按当前参考价估算，成交价可能不同。","Indicative prices; actual fills may differ.")}</p>
            {preview.warnings.map((w,i)=><p key={i} className="text-tm-warn">{explain(w)}</p>)}
            {!preview.warnings.length&&!preview.items.some(i=>i.delta_qty!==0)&&<p>{tr("暂无需要同步的仓位。","No position changes needed.")}</p>}
            {preview.items.map(i=><div key={i.ticker} className="flex justify-between border-b border-tm-rule py-1 font-tm-mono"><strong>{i.ticker}</strong><span>{i.current_qty} → {i.target_qty}</span><span>{money(i.reference_price)}</span></div>)}
            <div className={confirming ? "flex flex-wrap gap-2" : undefined}>
              {confirming && <TmButton variant="secondary" disabled={busy} onClick={invalidate}>{tr("上一步", "Back")}</TmButton>}
              <TmButton disabled={busy||!preview.preview_token||!preview.items.some(i=>i.delta_qty!==0)} onClick={()=>act("POST",{...(s?{}:firstSettings??values),preview_token:preview.preview_token},s?"/realign":"")}>{tr("确认同步模拟仓","Confirm paper sync")}</TmButton>{!confirming && <> <TmButton variant="ghost" onClick={invalidate}>{tr("取消","Cancel")}</TmButton></>}
            </div>
          </div>}
        </>}
        <section className="border-t border-tm-rule pt-3">
          <strong>{tr("跟单记录","Copy activity")}</strong>
          {events?.events.length===0&&<p className="text-tm-muted">{tr("暂无跟单事件","No copy events")}</p>}
          {events?.events.map(e=><div key={e.id} className="border-b border-tm-rule py-2">
            <p>{botZonedTime(e.created_at,locale,timeZone)} · <strong>{e.ticker}</strong> · {e.side==="buy"?tr("买入","Buy"):tr("卖出","Sell")} · {locale==="zh"?({pending:"待撮合",filled:"已成交",expired:"已过期",skipped:"已跳过",cancelled:"已取消"} as Record<string,string>)[e.status]??e.status:e.status}</p>
            <p className="text-tm-muted">{explain(e.reason||"")} {tr("源价","Source")} {money(e.source_price)} · {tr("跟单成交","Copied")} {e.fill_qty??"—"} × {money(e.fill_price)} · {tr("费用","Fees")} {money(e.fee)}</p>
          </div>)}
          <div className="mt-2 flex items-center gap-3"><TmButton variant="secondary" disabled={!pages.length||!events} onClick={()=>setPages(p=>p.slice(0,-1))}>{tr("上一页","Previous")}</TmButton>{pages.length+1}<TmButton variant="secondary" disabled={!events?.next_before_id} onClick={()=>setPages(p=>[...p,events!.next_before_id!])}>{tr("下一页","Next")}</TmButton></div>
        </section>
      </div>
    </TmDrawer>
  </section>;
}
